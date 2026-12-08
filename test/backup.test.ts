import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { runWithBackup } from "../src/backup.ts";
import type { BackupOptions } from "../src/backup.ts";
import { openRepository, stagedFiles } from "../src/git.ts";
import type { Progress } from "../src/staged.ts";
import { FMT, tinyWith, testRepo } from "./helpers.ts";
import type { Repo } from "./helpers.ts";

const repo = (files: Record<string, string>) => testRepo({ "fmt.js": FMT, ...files });

function patchPaths(r: Repo) {
  // Git reports the full path even when the Windows temp folder uses an 8.3 name.
  const gitDir = realpathSync.native(join(r.dir, ".git"));
  return {
    original: join(gitDir, "tinyhooks.patch"),
    unstaged: join(gitDir, "tinyhooks_partial.patch"),
    index: join(gitDir, "tinyhooks.index"),
  };
}

async function work(
  r: Repo,
  execute: () => Promise<void> | void,
  { gitDir, ...options }: Partial<BackupOptions> & { gitDir?: string } = {},
) {
  const discovered = await openRepository(r.dir);
  const repo = gitDir === undefined ? discovered : { ...discovered, gitDir };
  const { working, changed, deleted } = await stagedFiles(repo);
  const steps: Array<Progress> = [];
  const promise = runWithBackup({
    execute: async () => execute(),
    hidePaths: [...changed, ...deleted],
    onProgress: (step) => steps.push(step),
    restagePaths: working,
    repo,
    ...options,
  });
  return { promise, steps };
}

async function errorsOf(promise: Promise<void>): Promise<Array<Error>> {
  try {
    await promise;
  } catch (error) {
    const errors: Array<unknown> = error instanceof AggregateError ? error.errors : [error];
    return errors.filter((cause) => cause instanceof Error);
  }
  throw new Error("expected the workflow to reject");
}

function partiallyStage(r: Repo) {
  r.write("a.js", "uno\ntwo\nthree\n");
  r.git("add", "a.js");
  r.write("a.js", "uno\ntwo\ntres\n");
}

describe("runWithBackup", () => {
  it("stages task edits, restores unstaged changes and removes the patches", async () => {
    const r = repo({ "a.js": "one\ntwo\nthree\n", "b.js": "keep\n" });
    partiallyStage(r);
    r.write("b.js", "untouched change\n");

    const { promise, steps } = await work(r, () => r.write("a.js", "UNO\ntwo\nthree\n"));
    await promise;

    expect(r.git("show", ":a.js")).toBe("UNO\ntwo\nthree\n");
    expect(r.read("a.js")).toBe("UNO\ntwo\ntres\n");
    expect(r.read("b.js")).toBe("untouched change\n");
    expect(existsSync(patchPaths(r).original)).toBe(false);
    expect(existsSync(patchPaths(r).unstaged)).toBe(false);
    expect(existsSync(patchPaths(r).index)).toBe(false);
    expect(steps.map((step) => step.state)).toEqual(steps.map(() => "done"));
  });

  it("reports each step to the observer in order", async () => {
    const r = repo({ "a.js": "one\ntwo\nthree\n" });
    partiallyStage(r);

    const { promise, steps } = await work(r, async () => {});
    await promise;

    expect(steps.map(({ step }) => step)).toEqual([
      "Preparing tinyhooks",
      "Backing up unstaged changes for staged files",
      "Applying modifications from tasks",
      "Restoring unstaged changes for staged files",
      "Cleaning up recovery files",
    ]);
  });

  it("restores the original index and worktree when a task stages changes and fails", async () => {
    const r = repo({ "a.js": "one\ntwo\nthree\n", "b.js": "keep\n" });
    partiallyStage(r);
    r.write("b.js", "unrelated change\n");
    const before = {
      status: r.git("status", "--porcelain"),
      index: r.git("ls-files", "--stage"),
      a: r.read("a.js"),
    };

    const { promise } = await work(r, () => {
      r.write("a.js", "garbage\n");
      r.git("add", "a.js", "b.js");
      throw new Error("task failed");
    });
    const errors = await errorsOf(promise);

    expect(errors.map((error) => error.message)).toEqual(["task failed"]);
    expect(r.git("status", "--porcelain")).toBe(before.status);
    expect(r.git("ls-files", "--stage")).toBe(before.index);
    expect(r.read("a.js")).toBe(before.a);
    expect(r.read("b.js")).toBe("unrelated change\n");
    expect(existsSync(patchPaths(r).original)).toBe(false);
    expect(existsSync(patchPaths(r).unstaged)).toBe(false);
    expect(existsSync(patchPaths(r).index)).toBe(false);
  });

  it("backs up a split index without relying on its shared index file", async () => {
    const r = repo({ "a.js": "one\ntwo\nthree\n" });
    r.git("config", "core.splitIndex", "true");
    r.git("update-index", "--split-index");
    partiallyStage(r);
    const original = r.git("ls-files", "--stage");
    const shared = resolve(r.dir, r.git("rev-parse", "--shared-index-path").trim());
    expect(existsSync(shared)).toBe(true);

    const { promise } = await work(r, () => {
      r.write("a.js", "task change\n");
      r.git("add", "a.js");
      rmSync(shared);
      throw new Error("task failed");
    });

    expect((await errorsOf(promise)).map((error) => error.message)).toEqual(["task failed"]);
    expect(r.git("ls-files", "--stage")).toBe(original);
    expect(r.read("a.js")).toBe("uno\ntwo\ntres\n");
  });

  it("restores the active alternate index", () => {
    const r = repo({
      "a.js": "one\ntwo\nthree\n",
      ".tinyhooks.json": JSON.stringify({
        staged: { "a.js": "node fail.js" },
      }),
      "fail.js": `require("node:fs").writeFileSync("a.js", "task change\\n");
require("node:child_process").execFileSync("git", ["add", "a.js"]);
process.exit(1);`,
    });
    const env = { GIT_INDEX_FILE: join(r.dir, ".git", "alternate-index") };
    const git = (...args: Array<string>) =>
      execFileSync("git", args, { cwd: r.dir, env: { ...process.env, ...env }, encoding: "utf8" });
    git("read-tree", "HEAD");
    r.write("a.js", "uno\ntwo\nthree\n");
    git("add", "a.js");
    r.write("a.js", "uno\ntwo\ntres\n");

    const result = tinyWith(r, { env }, "staged");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Restoring to original state because of errors");
    expect(git("show", ":a.js")).toBe("uno\ntwo\nthree\n");
    expect(r.git("show", ":a.js")).toBe("one\ntwo\nthree\n");
    expect(r.read("a.js")).toBe("uno\ntwo\ntres\n");
  });

  it("refuses a directory in place of a partially staged regular file before running tasks", async () => {
    const r = repo({ "a.js": "one\n" });
    r.write("a.js", "staged\n");
    r.git("add", "a.js");
    rmSync(join(r.dir, "a.js"));
    r.write("a.js/keep.txt", "untracked work\n");
    const before = r.git("status", "--porcelain");
    const execute = () => r.write("marker", "ran\n");

    const { promise } = await work(r, execute);
    await expect(promise).rejects.toMatchObject({ code: "EDIRECTORYREPLACEMENT" });

    expect(existsSync(join(r.dir, "marker"))).toBe(false);
    expect(r.read("a.js/keep.txt")).toBe("untracked work\n");
    expect(r.git("status", "--porcelain")).toBe(before);
    expect(existsSync(patchPaths(r).index)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a directory replacing a staged symlink without losing its untracked contents",
    async () => {
      const r = repo({ "a.js": "one\n", "target.txt": "target\n" });
      rmSync(join(r.dir, "a.js"));
      symlinkSync("target.txt", join(r.dir, "a.js"));
      r.git("add", "a.js");
      rmSync(join(r.dir, "a.js"));
      r.write("a.js/keep.txt", "untracked work\n");
      expect(r.git("status", "--porcelain", "--", "a.js")).toContain("TD a.js");

      const { promise } = await work(r, () => r.write("marker", "ran\n"));
      await expect(promise).rejects.toMatchObject({ code: "EDIRECTORYREPLACEMENT" });

      expect(existsSync(join(r.dir, "marker"))).toBe(false);
      expect(r.read("a.js/keep.txt")).toBe("untracked work\n");
      expect(r.git("show", ":a.js")).toBe("target.txt");
    },
  );

  it("keeps recovery files when a directory would be overwritten during rollback", async () => {
    const r = repo({ "a.js": "one\n", "b.js": "two\n" });
    r.write("a.js", "staged\n");
    r.git("add", "a.js");

    const { promise } = await work(r, () => {
      rmSync(join(r.dir, "b.js"));
      r.write("b.js/keep.txt", "untracked work\n");
      throw new Error("task failed");
    });
    const errors = await errorsOf(promise);

    expect(errors[1]).toMatchObject({ code: "EDIRECTORYREPLACEMENT" });
    expect(errors[2]?.message).toContain(patchPaths(r).index);
    expect(r.read("b.js/keep.txt")).toBe("untracked work\n");
    expect(r.git("show", ":a.js")).toBe("staged\n");
    expect(existsSync(patchPaths(r).index)).toBe(true);
    expect(existsSync(patchPaths(r).original)).toBe(true);
  });

  it("keeps the patches and reports both errors when the rollback fails", async () => {
    const r = repo({ "a.js": "one\ntwo\nthree\n" });
    partiallyStage(r);

    const { promise } = await work(r, () => {
      writeFileSync(join(r.dir, ".git", "index.lock"), "other writer");
      throw new Error("task failed");
    });
    const messages = (await errorsOf(promise)).map((error) => error.message);
    expect(readFileSync(join(r.dir, ".git", "index.lock"), "utf8")).toBe("other writer");

    expect(messages[0]).toBe("task failed");
    expect(messages).toHaveLength(3);
    expect(messages[2]).toContain(patchPaths(r).original);
    expect(messages[2]).toContain(patchPaths(r).unstaged);
    expect(messages[2]).toContain(patchPaths(r).index);
    expect(existsSync(patchPaths(r).original)).toBe(true);
    expect(existsSync(patchPaths(r).unstaged)).toBe(true);
    expect(existsSync(patchPaths(r).index)).toBe(true);
  });

  it("keeps the patches when an overlap and rollback both fail", async () => {
    const r = repo({ "a.js": "one\ntwo\nthree\n" });
    r.write("a.js", "uno-x\ntwo\nthree\n");
    r.git("add", "a.js");
    r.write("a.js", "uno\ntwo\nthree\n");

    const reported: Array<string> = [];
    const { promise } = await work(r, () => r.write("a.js", "UNO-X\ntwo\nthree\n"), {
      onProgress: ({ step, state }) => {
        reported.push(step);
        if (step === "Restoring unstaged changes for staged files" && state === "fail") {
          writeFileSync(join(r.dir, ".git", "index.lock"), "other writer");
        }
      },
    });
    const errors = await errorsOf(promise);
    const messages = errors.map((error) => error.message);

    expect(errors[0]).toMatchObject({ code: "EUNSTAGEDRESTORE", cause: expect.any(Error) });
    expect(messages[0]).toContain("overlap with unstaged edits");
    expect(messages[1]).toContain("EEXIST");
    expect(messages[2]).toContain(patchPaths(r).unstaged);
    for (const path of Object.values(patchPaths(r))) {
      expect(existsSync(path)).toBe(true);
    }
    expect(reported).not.toContain("Cleaning up recovery files");
  });

  it("rolls back using raw content even when the repo configures textconv", async () => {
    const r = repo({
      ".gitattributes": "notes.txt diff=preview\n",
      "a.js": "one\n",
      "notes.txt": "title\noriginal\n",
      "preview.ts": `import { readFileSync } from "node:fs";
process.stdout.write(readFileSync(process.argv[2]!, "utf8").split("\\n")[0]!);
`,
    });
    r.git("config", "diff.preview.textconv", "node preview.ts");
    r.write("a.js", "staged\n");
    r.git("add", "a.js");
    r.write("notes.txt", "title\nunstaged\n");
    expect(r.git("diff", "--", "notes.txt")).toBe("");
    const before = r.git("diff", "--no-textconv");

    const { promise } = await work(r, () => {
      throw new Error("task failed");
    });
    expect((await errorsOf(promise)).map((error) => error.message)).toEqual(["task failed"]);

    expect(r.git("show", ":a.js")).toBe("staged\n");
    expect(r.git("diff", "--no-textconv")).toBe(before);
    expect(r.read("notes.txt")).toBe("title\nunstaged\n");
  });

  it("reports a cleanup failure next to the earlier errors", async () => {
    const r = repo({ "a.js": "one\ntwo\nthree\n" });
    partiallyStage(r);

    const { promise } = await work(r, () => {
      rmSync(patchPaths(r).unstaged);
      mkdirSync(join(patchPaths(r).unstaged, "x"), { recursive: true });
      throw new Error("task failed");
    });
    const messages = (await errorsOf(promise)).map((error) => error.message);

    expect(messages[0]).toBe("task failed");
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain("tinyhooks_partial.patch");
  });

  it("runs no task and keeps no patch when the first backup fails", async () => {
    const r = repo({ "a.js": "one\n" });
    r.write("a.js", "uno\n");
    r.git("add", "a.js");
    let ran = false;

    const { promise, steps } = await work(
      r,
      () => {
        ran = true;
      },
      { gitDir: join(r.dir, "missing") },
    );
    await errorsOf(promise);

    expect(ran).toBe(false);
    expect(steps.map(({ step }) => step)).toEqual(["Preparing tinyhooks"]);
    expect(r.git("diff", "--cached", "--name-only")).toBe("a.js\n");
    expect(existsSync(join(r.dir, ".git", "tinyhooks.patch"))).toBe(false);
  });

  it("stops before it changes anything when recovery patches already exist", async () => {
    const r = repo({ "a.js": "one\ntwo\nthree\n" });
    partiallyStage(r);
    writeFileSync(patchPaths(r).unstaged, "earlier run");
    const status = r.git("status", "--porcelain");
    const worktree = r.read("a.js");
    let ran = false;

    const { promise, steps } = await work(r, () => {
      ran = true;
    });
    const [error] = await errorsOf(promise);

    expect(error!.message).toContain(patchPaths(r).unstaged);
    expect(ran).toBe(false);
    expect(steps).toEqual([]);
    expect(r.git("status", "--porcelain")).toBe(status);
    expect(r.read("a.js")).toBe(worktree);
    expect(existsSync(patchPaths(r).unstaged)).toBe(true);
    expect(existsSync(patchPaths(r).original)).toBe(false);
  });

  it("prevents an empty commit unless allowEmpty", async () => {
    const r = repo({ "a.js": "x\n" });
    r.write("a.js", "y\n");
    r.git("add", "a.js");
    const reset = () => r.write("a.js", "x\n");

    const first = await work(r, reset);
    expect((await errorsOf(first.promise))[0]!.message).toContain("The commit would be empty");
    expect(r.git("show", ":a.js")).toBe("y\n");

    const second = await work(r, reset, { allowEmpty: true });
    await second.promise;
  });

  it("ignores unrelated unstaged changes when it checks for an empty commit", async () => {
    const r = repo({ "a.js": "x\n", "b.js": "keep\n" });
    r.write("a.js", "y\n");
    r.git("add", "a.js");
    r.write("b.js", "unrelated unstaged edit\n");
    const reset = () => r.write("a.js", "x\n");

    const { promise } = await work(r, reset);

    expect((await errorsOf(promise))[0]!.message).toContain("The commit would be empty");
    expect(r.git("show", ":a.js")).toBe("y\n");
    expect(r.read("b.js")).toBe("unrelated unstaged edit\n");
  });

  it("still sees the staged deletion of another file as a change", async () => {
    const r = repo({ "a.js": "x\n", "b.js": "keep\n" });
    r.write("a.js", "y\n");
    r.git("add", "a.js");
    r.git("rm", "-q", "b.js");
    const reset = () => r.write("a.js", "x\n");

    const { promise } = await work(r, reset);
    await promise;

    expect(r.git("diff", "--cached", "--name-status").trim()).toBe("D\tb.js");
  });
});

describe("rollback with intent-to-add files", () => {
  it.each([[[]], [["--unstaged"]]])("keeps their content with the flags %j", (flags) => {
    const r = repo({
      ".tinyhooks.json": JSON.stringify({ staged: { "*.js": "false" } }),
      "a.js": "one\n",
    });
    r.write("a.js", "staged\n");
    r.git("add", "a.js");
    r.write("new.js", "precious\n");
    r.git("add", "-N", "new.js");
    const status = r.git("status", "--porcelain");

    const result = tinyWith(r, {}, "staged", ...flags);

    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain("kept these recovery files");
    expect(r.read("new.js")).toBe("precious\n");
    expect(r.git("status", "--porcelain")).toBe(status);
  });
});

// Git trusts a file whose size and time match the index, unless the file is as new as the index.
// These tests give every write the same time, as a command in the same second as `git add` would.
describe("a same-size edit in the same second as staging", () => {
  const THEN = new Date("2020-01-01T00:00:00Z");

  function setup() {
    const r = repo({ "a.js": "x\n" });
    const put = (content: string) => {
      r.write("a.js", content);
      utimesSync(join(r.dir, "a.js"), THEN, THEN);
    };
    const stageThen = (content: string) => {
      put(content);
      r.git("add", "a.js");
      utimesSync(join(r.dir, ".git", "index"), THEN, THEN);
    };
    r.git("config", "core.trustctime", "false");
    stageThen("x\n");
    stageThen("y\n");
    return { put, r };
  }

  it("still counts for the empty commit check", async () => {
    const { put, r } = setup();

    const { promise } = await work(r, () => put("x\n"));

    expect((await errorsOf(promise))[0]!.message).toContain("The commit would be empty");
    expect(r.git("show", ":a.js")).toBe("y\n");
  });

  it("is rolled back after a failure", async () => {
    const { put, r } = setup();

    const { promise } = await work(r, () => {
      put("z\n");
      throw new Error("task failed");
    });
    await errorsOf(promise);

    expect(r.read("a.js")).toBe("y\n");
    expect(r.git("show", ":a.js")).toBe("y\n");
  });
});
