import { existsSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { FAIL, FMT, testRepo, tiny } from "./helpers.ts";
import type { Repo } from "./helpers.ts";

const config = (command: string | Array<string> = "node fmt.js") =>
  JSON.stringify({ staged: { "*.js": command } });

const repo = (command?: string | Array<string>, files: Record<string, string> = {}) =>
  testRepo({
    ".tinyhooks.json": config(command),
    "a.js": "one\n",
    "b.js": "two\n",
    "fail.js": FAIL,
    "fmt.js": FMT,
    ...files,
  });

const commit = (r: Repo, path: string, content: string) => {
  r.write(path, content);
  r.git("add", path);
  r.git("commit", "-q", "-m", path);
};

describe("staged --unstaged", () => {
  it.each(["--unstaged", "-u"])("%s runs on modified and untracked files only", (flag) => {
    const r = repo();
    r.write("a.js", "staged\n");
    r.git("add", "a.js");
    r.write("b.js", "modified\n");
    r.write("new.js", "untracked\n");

    expect(tiny(r, "staged", flag).status).toBe(0);

    expect(r.read("a.js")).toBe("staged\n");
    expect(r.read("b.js")).toBe("MODIFIED\n");
    expect(r.read("new.js")).toBe("UNTRACKED\n");
    expect(r.git("diff", "--cached", "--name-only")).toBe("a.js\n");
    expect(r.git("show", ":b.js")).toBe("two\n");
  });

  it("restores the files and the index when a command fails", () => {
    const r = repo(["node fmt.js", "node fail.js"]);
    r.write("a.js", "staged\n");
    r.git("add", "a.js");
    r.write("a.js", "staged then modified\n");
    const status = r.git("status", "--porcelain");

    expect(tiny(r, "staged", "--unstaged").status).toBe(1);

    expect(r.read("a.js")).toBe("staged then modified\n");
    expect(r.git("show", ":a.js")).toBe("staged\n");
    expect(r.git("status", "--porcelain")).toBe(status);
    expect(existsSync(join(r.dir, ".git", "tinyhooks.index"))).toBe(false);
  });

  it("recovers in a repository without tracked files", () => {
    const r = testRepo();
    r.write(".tinyhooks.json", config("false"));
    r.write("new.js", "untracked\n");

    const result = tiny(r, "staged", "--unstaged");

    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain("kept these recovery files");
    expect(existsSync(join(r.dir, ".git", "tinyhooks.index"))).toBe(false);
  });

  it("says so when there are no unstaged files", () => {
    const result = tiny(repo(), "staged", "--unstaged");

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("- No unstaged files found.\n");
  });
});

describe("rollback with intent-to-add files", () => {
  it.each([[[]], [["--unstaged"]]])("keeps their content with the flags %j", (flags) => {
    const r = repo("node fail.js");
    r.write("a.js", "staged\n");
    r.git("add", "a.js");
    r.write("new.js", "precious\n");
    r.git("add", "-N", "new.js");
    const status = r.git("status", "--porcelain");

    const result = tiny(r, "staged", ...flags);

    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain("kept these recovery files");
    expect(r.read("new.js")).toBe("precious\n");
    expect(r.git("status", "--porcelain")).toBe(status);
  });
});

describe("staged --diff", () => {
  it("runs on the files that differ between two refs and stages nothing", () => {
    const r = repo();
    r.git("switch", "-q", "-c", "feature");
    commit(r, "a.js", "changed\n");

    expect(tiny(r, "staged", "--diff", "main", "feature").status).toBe(0);

    expect(r.read("a.js")).toBe("CHANGED\n");
    expect(r.read("b.js")).toBe("two\n");
    expect(r.git("diff", "--cached", "--name-only")).toBe("");
  });

  it("accepts one range", () => {
    const r = repo();
    r.git("switch", "-q", "-c", "feature");
    commit(r, "b.js", "changed\n");

    expect(tiny(r, "staged", "--diff", "main...HEAD").status).toBe(0);

    expect(r.read("a.js")).toBe("one\n");
    expect(r.read("b.js")).toBe("CHANGED\n");
  });

  it("compares the working tree with the index without a ref", () => {
    const r = repo();
    r.write("b.js", "modified\n");
    r.write("new.js", "untracked\n");

    expect(tiny(r, "staged", "--diff").status).toBe(0);

    expect(r.read("b.js")).toBe("MODIFIED\n");
    expect(r.read("new.js")).toBe("untracked\n");
  });

  it("leaves out files that the working tree no longer has", () => {
    const r = repo();
    commit(r, "gone.js", "here\n");
    r.git("rm", "-q", "gone.js");
    r.git("commit", "-q", "-m", "remove");

    const result = tiny(r, "staged", "--diff", "HEAD~2", "HEAD~1");

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("- No changed files found.\n");
  });

  it("fails for a ref that does not exist", () => {
    const result = tiny(repo(), "staged", "--diff", "nope");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("nope");
  });

  it.each([
    [["--diff", "a", "b", "c"], "Unused args: `c`"],
    [["--diff", "--unstaged"], "Choose either --diff or --unstaged"],
    [["main"], "Unused args: `main`"],
  ])("rejects %j", (args, message) => {
    const result = tiny(repo(), "staged", ...args);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });
});

describe("staged --quiet", () => {
  it("hides the progress and the notices", () => {
    const r = repo();

    expect(tiny(r, "staged", "--quiet").stderr).toBe("");

    r.write("a.js", "uno\n");
    r.git("add", "a.js");
    const result = tiny(r, "staged", "--quiet");
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  });

  it("still prints the failures", () => {
    const r = repo("node fail.js");
    r.write("a.js", "uno\n");
    r.git("add", "a.js");

    expect(tiny(r, "staged", "--quiet").stderr).toContain("node fail.js");
  });
});

const commitWithRc = (rc: string) => {
  const r = testRepo({
    ".tinyhooks.json": JSON.stringify({ hooks: { "pre-commit": 'echo "$FROM_RC" > seen' } }),
  });
  r.write("rc.sh", "FROM_RC=loaded\n");
  expect(tiny(r, "install").status).toBe(0);
  vi.stubEnv("TINYHOOKS_RC", join(r.dir, rc).replaceAll("\\", "/"));
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  r.git("commit", "-q", "--allow-empty", "-m", "x");
  return r.read("seen");
};

describe("TINYHOOKS_RC", () => {
  it("is sourced by an installed hook", () => {
    expect(commitWithRc("rc.sh")).toBe("loaded\n");
  });

  it("is ignored when the file does not exist", () => {
    expect(commitWithRc("missing.sh")).toBe("\n");
  });
});
