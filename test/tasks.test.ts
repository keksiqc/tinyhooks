import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

import { assert, describe, expect, it } from "vite-plus/test";

import { createRenderer } from "../src/lib/log.ts";
import type { Task } from "../src/lib/log.ts";
import {
  CommandError,
  chunkFiles,
  createCommandGroups,
  runCommandGroups,
} from "../src/lib/tasks.ts";
import type { CommandGroup, CommandTask } from "../src/lib/tasks.ts";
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

const calls = (dir: string) =>
  readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n").map(Number);

function setup() {
  const t = testTempDir();
  writeFileSync(
    join(t.dir, "count.js"),
    `require("node:fs").appendFileSync("calls.log", process.argv.length - 2 + "\\n");\n`,
  );
  return t.dir;
}

describe("createCommandGroups", () => {
  it("runs a command once per chunk of files", async () => {
    const dir = setup();
    const files = ["a.js", "b.js", "c.js", "d.js", "e.js"];
    const [group] = createCommandGroups({
      config: { "*.js": "node count.js" },
      files,
      cwd: dir,
      rootPath: dir,
      maxArgLength: "node count.js".length + 2 * (dir.length + 6) + 8,
    });

    await group!.tasks[0]!.run();

    expect(calls(dir)).toEqual([2, 2, 1]);
  });

  it("runs a command in a shell and keeps a file name with spaces in one piece", async () => {
    const dir = setup();
    const [group] = createCommandGroups({
      config: { "*.js": "COUNT=1 node count.js" },
      files: ["a b.js"],
      cwd: dir,
      rootPath: dir,
    });

    await group!.tasks[0]!.run();

    expect(calls(dir)).toEqual([1]);
  });

  it("finds a tool in node_modules/.bin of a parent directory", async () => {
    const dir = setup();
    const bin = join(dir, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "mytool"), `#!/bin/sh\necho 1 >> calls.log\n`, { mode: 0o755 });
    const sub = join(dir, "sub");
    mkdirSync(sub);
    const [group] = createCommandGroups({
      config: { "*.js": "mytool" },
      files: ["sub/a.js"],
      cwd: sub,
      rootPath: dir,
    });

    await group!.tasks[0]!.run();

    expect(calls(dir)).toEqual([1]);
  });
});

function groups(log: Array<string>): Array<CommandGroup> {
  return ["a", "b"].map((name) => {
    const task = {
      title: name,
      pattern: name,
      run: async () => {
        log.push(`start ${name}`);
        await sleep(20);
        log.push(`end ${name}`);
      },
    };
    return { title: name, fileCount: 1, tasks: [task] };
  });
}

describe("runCommandGroups", () => {
  it("runs the groups side by side by default", async () => {
    const log: Array<string> = [];

    await runCommandGroups(groups(log));

    expect(log).toEqual(["start a", "start b", "end a", "end b"]);
  });

  it("runs the groups one after the other with parallel: false", async () => {
    const log: Array<string> = [];

    await runCommandGroups(groups(log), { parallel: false });

    expect(log).toEqual(["start a", "end a", "start b", "end b"]);
  });

  it("skips the later groups after a failure with bail and parallel: false", async () => {
    const log: Array<string> = [];
    const [first, second] = groups(log);
    first!.tasks[0]!.run = () => Promise.reject(new Error("boom"));

    await expect(
      runCommandGroups([first!, second!], { parallel: false, bail: true }),
    ).rejects.toThrow(/boom/u);
    expect(log).toEqual([]);
    expect(second!.state).toBe("warn");
  });
});

function command(pattern: string, title: string, { fail = false } = {}): CommandTask {
  return {
    title,
    pattern,
    run: async () => {
      await sleep(10);
      if (fail) {
        throw new Error(`${title} broke\n`);
      }
    },
  };
}

const group = (title: string, fileCount: number, tasks: Array<CommandTask>): CommandGroup => ({
  title,
  detail: `${fileCount} files`,
  fileCount,
  tasks,
});

function scenario() {
  return [
    group("*.js", 2, [
      command("*.js", "format"),
      command("*.js", "lint", { fail: true }),
      command("*.js", "test"),
    ]),
    group("*.css", 1, [command("*.css", "stylelint"), command("*.css", "prettier")]),
    group("*.md", 0, []),
  ];
}

const outcomes = (tasks: Array<Task>): Array<Task> =>
  tasks.map((task) => {
    const node: Task = { title: task.title, state: task.state };
    if (task.tasks) {
      node.tasks = outcomes(task.tasks);
    }
    return node;
  });

async function execution(output: string, options: { bail?: boolean; parallel?: boolean }) {
  const tree = scenario();
  const stream = Object.assign(new Writable({ write: (_chunk, _encoding, done) => done() }), {
    columns: 80,
    isTTY: output === "terminal",
  });
  const renderer = createRenderer(stream, {
    isTTY: output === "terminal",
    quiet: output === "quiet",
  });
  renderer.start({ title: "Running tasks", state: "run", tasks: tree });

  let failures;
  try {
    await runCommandGroups(tree, options);
  } catch (error) {
    failures = error instanceof CommandError ? error.failures : error;
  } finally {
    renderer.stop();
  }
  return { tasks: outcomes(tree), failures };
}

describe("task outcomes", () => {
  it.each([
    ["parallel groups", { parallel: true }],
    ["sequential groups", { parallel: false }],
    ["parallel groups with bail", { parallel: true, bail: true }],
    ["sequential groups with bail", { parallel: false, bail: true }],
  ])("do not depend on how the progress is drawn: %s", async (_, options) => {
    const quiet = await execution("quiet", options);
    const terminal = await execution("terminal", options);
    const log = await execution("log", options);

    expect(terminal).toEqual(quiet);
    expect(log).toEqual(quiet);
    expect(quiet.failures).toEqual([{ pattern: "*.js", title: "lint", message: "lint broke" }]);
  });

  it("skips the rest of a failed command list and marks a group without files", async () => {
    const { tasks } = await execution("log", { parallel: false });

    expect(tasks.map(({ title, state }) => [title, state])).toEqual([
      ["*.js", "fail"],
      ["*.css", "done"],
      ["*.md", "warn"],
    ]);
    expect(tasks[0]!.tasks!.map((task) => task.state)).toEqual(["done", "fail", "warn"]);
  });

  it("cancels the later groups after a failure with bail", async () => {
    const { tasks } = await execution("log", { parallel: false, bail: true });

    expect(tasks[1]!.state).toBe("warn");
    expect(tasks[1]!.tasks!.map((task) => task.state)).toEqual([undefined, undefined]);
  });

  it("keeps titles and the error message free of terminal styling", async () => {
    const tree = scenario();
    const error = await runCommandGroups(tree).catch((error_: unknown) => error_);
    assert(error instanceof Error);

    expect(tree.flatMap((node) => [node, ...node.tasks]).map((task) => task.title)).toEqual([
      "*.js",
      "format",
      "lint",
      "test",
      "*.css",
      "stylelint",
      "prettier",
      "*.md",
    ]);
    // oxlint-disable-next-line no-control-regex
    expect(error.message).not.toMatch(/\u001B/u);
    expect(error.message).toBe("*.js > lint:\nlint broke");
  });
});
