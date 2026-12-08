// Which files the staged step takes, which commands get them, and running those.
import { existsSync } from "node:fs";
import { isAbsolute, normalize, relative, resolve } from "node:path";

import { toCommandList } from "./config.ts";
import type { Commands } from "./config.ts";
import { envWithBin, errorMessage, run } from "./exec.ts";
import { toPosix } from "./git.ts";
import type { Git, StagedFiles } from "./git.ts";
import { createMatcher } from "./glob.ts";
import type { Failure, Task } from "./progress.ts";

/** Which files the commands get. Without `diff` or `unstaged` they are the staged files. */
export interface FileSelection {
  /** Run on the files of `git diff <refs>`, with zero to two refs. */
  diff?: Array<string>;
  /** Run on the files with changes that are not staged. */
  unstaged?: boolean;
}

export interface Selected extends StagedFiles {
  label: "changed" | "staged" | "unstaged";
}

export async function selectFiles(
  git: Git,
  root: string,
  { diff, unstaged }: FileSelection,
): Promise<Selected> {
  if (diff && unstaged) {
    throw new Error('Choose either "diff" or "unstaged", not both.');
  }
  if (!diff && !unstaged) {
    return { ...(await git.stagedFiles()), label: "staged" };
  }

  const files = diff ? await git.diffFiles(diff) : await git.unstagedFiles();
  // A diff between two commits can name files that the working tree no longer has.
  const working = files.filter((file) => existsSync(resolve(root, file)));
  return { changed: [], deleted: [], label: diff ? "changed" : "unstaged", working };
}

const PLATFORM_ARG_LENGTHS: Partial<Record<NodeJS.Platform, number>> = {
  darwin: 262_144,
  win32: 8191,
};
const MAX_ARG_LENGTH = (PLATFORM_ARG_LENGTHS[process.platform] ?? 131_072) / 2;

export interface CommandTask extends Task {
  pattern: string;
  run: (signal?: AbortSignal) => Promise<void>;
}

export interface CommandGroup extends Task {
  fileCount: number;
  tasks: Array<CommandTask>;
}

/** Thrown when commands fail. `failures` lists them, and the message is plain text. */
export class CommandError extends Error {
  override name = "CommandError";
  readonly failures: Array<Failure>;

  constructor(failures: Array<Failure>) {
    super(
      failures
        .map(({ message, pattern, title }) => `${pattern} > ${title}:\n${message}`)
        .join("\n\n"),
    );
    this.failures = failures;
  }
}

/**
 * Split `files` into chunks so that each call stays below `maxLength` characters, counting
 * `usedLength` for the command. A chunk has at least one file.
 */
export function chunkFiles(
  files: Array<string>,
  usedLength: number,
  maxLength: number = MAX_ARG_LENGTH,
): Array<Array<string>> {
  const chunks: Array<Array<string>> = [];
  let chunk: Array<string> = [];
  let length = usedLength;

  for (const file of files) {
    if (chunk.length > 0 && length + file.length + 1 > maxLength) {
      chunks.push(chunk);
      chunk = [];
      length = usedLength;
    }
    chunk.push(file);
    length += file.length + 1;
  }
  if (chunk.length > 0) {
    chunks.push(chunk);
  }

  return chunks;
}

/**
 * Build a task group per glob pattern in `config`, with a task per command. `files` are
 * relative to `rootPath`, the repository root where commands run, and only those below `cwd`
 * match. A command that exceeds `maxArgLength` runs several times on parts of the files.
 */
export function createCommandGroups({
  config,
  cwd,
  files,
  maxArgLength = MAX_ARG_LENGTH,
  rootPath,
}: {
  config: Record<string, Commands>;
  cwd: string;
  files: Array<string>;
  maxArgLength?: number;
  rootPath: string;
}): Array<CommandGroup> {
  const relativeFiles = files.map((file) =>
    toPosix(normalize(relative(cwd, resolve(rootPath, file)))),
  );
  const env = envWithBin(cwd);

  return Object.entries(config).map(([pattern, commands]) => {
    const matches = createMatcher(pattern);
    const matched = relativeFiles
      .filter((file) => {
        const outside = file.startsWith("..") || isAbsolute(file);
        return (pattern.startsWith("../") || !outside) && matches(file);
      })
      .map((file) => resolve(cwd, file));

    const lines = matched.length > 0 ? toCommandList(commands) : [];
    const detail =
      matched.length > 0
        ? `${matched.length} ${matched.length > 1 ? "files" : "file"}`
        : "no files";

    return {
      detail,
      fileCount: matched.length,
      tasks: lines.map((line) => ({
        pattern,
        run: async (signal?: AbortSignal) => {
          for (const chunk of chunkFiles(matched, line.length, maxArgLength)) {
            await run("sh", ["-c", `${line} "$@"`, "sh", ...chunk], {
              cwd: rootPath,
              env,
              signal,
            });
          }
        },
        title: line,
      })),
      title: pattern,
    };
  });
}

async function runCommands(group: CommandGroup, signal?: AbortSignal) {
  const failures: Array<Failure> = [];
  let failed = false;

  for (const task of group.tasks) {
    if (failed || signal?.aborted) {
      task.state = "warn";
      continue;
    }

    task.state = "run";
    try {
      await task.run(signal);
      task.state = "done";
    } catch (error) {
      if (signal?.aborted) {
        task.state = "warn";
        continue;
      }
      failed = true;
      task.state = "fail";
      failures.push({
        message: errorMessage(error).trim(),
        pattern: task.pattern,
        title: task.title,
      });
    }
  }

  return failures;
}

/**
 * Run the groups side by side, or one by one with `parallel: false` (do that when patterns can
 * match the same file and a command changes files). With `bail`, the first failure aborts the
 * rest. Throws a `CommandError` if any command failed.
 */
export async function runCommandGroups(
  groups: Array<CommandGroup>,
  { bail = false, parallel = true }: { bail?: boolean; parallel?: boolean } = {},
): Promise<void> {
  const controller = bail ? new AbortController() : undefined;
  const failures: Array<Failure> = [];

  const runGroup = async (group: CommandGroup) => {
    if (!group.fileCount || controller?.signal.aborted) {
      group.state = "warn";
      return;
    }

    group.state = "run";
    const failed = await runCommands(group, controller?.signal);
    if (failed.length > 0) {
      group.state = "fail";
      failures.push(...failed);
      controller?.abort();
    } else {
      group.state = controller?.signal.aborted ? "warn" : "done";
    }
  };

  if (parallel) {
    await Promise.all(groups.map((group) => runGroup(group)));
  } else {
    for (const group of groups) {
      await runGroup(group);
    }
  }

  if (failures.length > 0) {
    throw new CommandError(failures);
  }
}
