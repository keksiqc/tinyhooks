import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { assert, describe, expect, it } from "vite-plus/test";

import { envWithBin } from "../src/exec.ts";
import {
  chunkFiles,
  createCommandGroups,
  isCommandError,
  runCommandGroups,
} from "../src/staged.ts";
import type { Progress, RunGroupsOptions } from "../src/staged.ts";
import { testTempDir } from "./helpers.ts";

describe("chunkFiles", () => {
  it("keeps all files in one chunk when they fit", () => {
    expect(chunkFiles(["a", "b", "c"], 10, 100)).toEqual([["a", "b", "c"]]);
  });

  it("starts a new chunk when the next file does not fit", () => {
    expect(chunkFiles(["aaaa", "bbbb", "cccc", "dddd", "eeee"], 10, 24)).toEqual([
      ["aaaa", "bbbb"],
      ["cccc", "dddd"],
      ["eeee"],
    ]);
  });

  it("puts a file that is too long on its own", () => {
    expect(chunkFiles(["a", "long-file-name", "b"], 5, 10)).toEqual([
      ["a"],
      ["long-file-name"],
      ["b"],
    ]);
  });

  it("returns no chunks without files", () => {
    expect(chunkFiles([], 5, 10)).toEqual([]);
  });
});

const read = (dir: string) => readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n");

function setup() {
  const { dir } = testTempDir();
  writeFileSync(
    join(dir, "count.js"),
    `require("node:fs").appendFileSync("calls.log", process.argv.length - 2 + "\\n");\n`,
  );
  return dir;
}

describe("createCommandGroups", () => {
  it("keeps only the patterns that match a file below cwd", () => {
    const dir = setup();

    const groups = createCommandGroups({
      config: { "*.css": "b", "*.js": ["a", "c"] },
      cwd: join(dir, "sub"),
      files: ["sub/in.js", "out.js", "out.css"],
      rootPath: dir,
    });

    expect(groups).toEqual([
      { commands: ["a", "c"], files: [join(dir, "sub", "in.js")], pattern: "*.js" },
    ]);
  });
});

/** Run one command on `files` in a fresh directory and give what it logged. */
async function calls(
  command: string,
  files: Array<string>,
  options: Partial<RunGroupsOptions> = {},
) {
  const dir = setup();
  const groups = createCommandGroups({
    config: { "*.js": command },
    cwd: dir,
    files,
    rootPath: dir,
  });
  await runCommandGroups(groups, { cwd: dir, ...options });
  return read(dir);
}

describe("running a command", () => {
  it("runs it once per chunk of files", async () => {
    const dir = setup();
    const files = ["a.js", "b.js", "c.js", "d.js", "e.js"];
    const groups = createCommandGroups({
      config: { "*.js": "node count.js" },
      cwd: dir,
      files,
      rootPath: dir,
    });

    await runCommandGroups(groups, {
      cwd: dir,
      maxArgLength: "node count.js".length + 2 * (dir.length + 6) + 8,
    });

    expect(read(dir)).toEqual(["2", "2", "1"]);
  });

  it("uses a shell and keeps a file name with spaces in one piece", async () => {
    expect(await calls("COUNT=1 node count.js", ["a b.js"])).toEqual(["1"]);
  });

  it("finds a tool in node_modules/.bin of a parent directory", async () => {
    const dir = setup();
    const bin = join(dir, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "mytool"), `#!/bin/sh\necho 1 >> calls.log\n`, { mode: 0o755 });
    const sub = join(dir, "sub");
    mkdirSync(sub);
    const groups = createCommandGroups({
      config: { "*.js": "mytool" },
      cwd: sub,
      files: ["sub/a.js"],
      rootPath: dir,
    });

    await runCommandGroups(groups, { cwd: dir, env: envWithBin(sub) });

    expect(read(dir)).toEqual(["1"]);
  });
});

const group = (pattern: string, ...commands: Array<string>) => ({
  commands,
  files: ["x"],
  pattern,
});

/** Two groups that each log their start and end. */
async function order(options: Partial<RunGroupsOptions>) {
  const dir = setup();
  writeFileSync(
    join(dir, "slow.js"),
    `const fs = require("node:fs");
const log = (text) => fs.appendFileSync("calls.log", text + " " + process.argv[2] + "\\n");
log("start");
setTimeout(() => log("end"), 300);
`,
  );
  await runCommandGroups([group("a", "node slow.js a"), group("b", "node slow.js b")], {
    cwd: dir,
    ...options,
  });
  return read(dir).map((line) => line.split(" ")[0]);
}

describe("runCommandGroups", () => {
  it("runs the groups side by side by default", async () => {
    expect(await order({})).toEqual(["start", "start", "end", "end"]);
  });

  it("runs the groups one after the other with parallel: false", async () => {
    expect(await order({ parallel: false })).toEqual(["start", "end", "start", "end"]);
  });
});

/** Run a failing list and a passing list and collect what they report. */
async function outcomes(options: Partial<RunGroupsOptions>) {
  const events: Array<Progress> = [];
  let error: unknown;
  try {
    await runCommandGroups(
      [group("*.js", "true", "echo broke >&2; false", "true"), group("*.css", "true")],
      { cwd: testTempDir().dir, onProgress: (event) => events.push(event), ...options },
    );
  } catch (error_) {
    error = error_;
  }
  assert(isCommandError(error));
  return { error, states: events.map(({ pattern, state }) => `${pattern} ${state}`) };
}

describe("outcomes", () => {
  it("skips the rest of a failed command list and runs the other groups", async () => {
    const { error, states } = await outcomes({ parallel: false });

    expect(states).toEqual(["*.js done", "*.js fail", "*.js skip", "*.css done"]);
    expect(error.failures).toEqual([
      { command: "echo broke >&2; false", message: "broke", pattern: "*.js" },
    ]);
    expect(error.message).toBe("*.js > echo broke >&2; false:\nbroke");
  });

  it("does not start the later groups after a failure with bail", async () => {
    const { states } = await outcomes({ bail: true, parallel: false });

    expect(states).toEqual(["*.js done", "*.js fail", "*.js skip"]);
  });

  it("returns after bail only when the stopped command's processes are gone", async () => {
    const events: Array<Progress> = [];
    const { dir } = testTempDir();

    await expect(
      runCommandGroups(
        [
          { commands: ["sleep 0.2; false"], files: ["x"], pattern: "fails" },
          // The subshell outlives the shell that bail kills, and writes later.
          { commands: ["(sleep 1; echo > late) & wait #"], files: ["x"], pattern: "slow" },
        ],
        { bail: true, cwd: dir, onProgress: (event) => events.push(event) },
      ),
    ).rejects.toMatchObject({ code: "ECOMMAND" });

    // Written before the return, so nothing writes while the caller restores files.
    expect(existsSync(join(dir, "late"))).toBe(true);
    expect(events.find(({ pattern }) => pattern === "slow")?.state).toBe("skip");
  });
});
