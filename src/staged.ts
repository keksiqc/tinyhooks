// Which files the staged step takes, which commands get them, and running those.
import { existsSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

import { toCommandList } from './config.ts';
import type { Commands } from './config.ts';
import { codedError, errorCode, errorMessage, run } from './exec.ts';
import { diffFiles, stagedFiles, toPosix, unstagedFiles } from './git.ts';
import type { GitRepository, StagedFiles } from './git.ts';
import { createMatcher } from './glob.ts';

/** Which files the commands get. Without `diff` or `unstaged` they are the staged files. */
export interface FileSelection {
  /** Run on the files of `git diff <refs>`, with zero to two refs. */
  diff?: Array<string>;
  /** Run on the files with changes that are not staged. */
  unstaged?: boolean;
}

type SelectionMode = { kind: 'staged' | 'unstaged' } | { kind: 'diff'; refs: Array<string> };

export function selectionMode({ diff, unstaged }: FileSelection): SelectionMode {
  if (diff !== undefined) {
    if (unstaged) {
      throw new Error('Choose either --diff or --unstaged, not both.');
    }
    return { kind: 'diff', refs: diff };
  }
  return { kind: unstaged ? 'unstaged' : 'staged' };
}

export interface Selected extends StagedFiles {
  label: 'changed' | 'staged' | 'unstaged';
}

export async function selectFiles(repo: GitRepository, mode: SelectionMode): Promise<Selected> {
  if (mode.kind === 'staged') {
    return { ...(await stagedFiles(repo)), label: 'staged' };
  }

  const files = mode.kind === 'diff' ? await diffFiles(repo, mode.refs) : await unstagedFiles(repo);
  // A diff between two commits can name files that the working tree no longer has.
  const working = files.filter((file) => existsSync(resolve(repo.root, file)));
  return {
    changed: [],
    deleted: [],
    label: mode.kind === 'diff' ? 'changed' : 'unstaged',
    working,
  };
}

const PLATFORM_ARG_LENGTHS: Partial<Record<NodeJS.Platform, number>> = {
  darwin: 262_144,
  win32: 8191,
};
const MAX_ARG_LENGTH = (PLATFORM_ARG_LENGTHS[process.platform] ?? 131_072) / 2;

/** The error of failed commands. The message is plain text. */
export interface CommandError extends Error {
  code: 'ECOMMAND';
  failures: Array<Failure>;
}

export const isCommandError = (error: unknown): error is CommandError =>
  errorCode(error) === 'ECOMMAND';

function commandError(failures: Array<Failure>): Error {
  const message = failures
    .map(({ command, message, pattern }) => `${pattern} > ${command}:\n${message}`)
    .join('\n\n');
  return Object.assign(codedError('ECOMMAND', message), { failures });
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

/** A finished step of the staged run, or a finished command of one pattern. */
export interface Progress {
  command?: string;
  files?: number;
  pattern?: string;
  state: 'done' | 'fail' | 'skip';
  step: string;
}

export type ProgressObserver =
  | ((progress: Progress) => void)
  | ((progress: Progress) => PromiseLike<void>);

/** Progress is observational: neither throws nor rejected promises interrupt the run. */
export function notifyProgress(observer: ProgressObserver | undefined, progress: Progress): void {
  if (observer) {
    try {
      void Promise.resolve(observer(progress)).catch(() => {});
    } catch {
      // An observer may also throw before returning.
    }
  }
}

/** One failed command: the glob pattern, the command and its output. */
export interface Failure {
  command: string;
  message: string;
  pattern: string;
}

export interface CommandGroup {
  commands: Array<string>;
  /** Absolute paths. */
  files: Array<string>;
  pattern: string;
}

/**
 * The commands and files of each glob pattern in `config` that matches. `files` are relative
 * to `rootPath`, the repository root, and only those below `cwd` match.
 */
export function createCommandGroups({
  config,
  cwd,
  files,
  rootPath,
}: {
  config: Record<string, Commands>;
  cwd: string;
  files: Array<string>;
  rootPath: string;
}): Array<CommandGroup> {
  const paths = files.map((file) => {
    const absolute = resolve(rootPath, file);
    const local = relative(cwd, absolute);
    const outside = local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local);
    return { absolute, local: toPosix(local), outside };
  });

  return Object.entries(config).flatMap(([pattern, commands]) => {
    const matches = createMatcher(pattern);
    const matched = paths
      .filter(({ local, outside }) => (pattern.startsWith('../') || !outside) && matches(local))
      .map(({ absolute }) => absolute);
    return matched.length > 0
      ? [{ commands: toCommandList(commands), files: matched, pattern }]
      : [];
  });
}

export interface RunGroupsOptions {
  /** The first failure aborts the rest. */
  bail?: boolean;
  /** Where the commands run. */
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** A command that exceeds it runs several times on parts of the files. */
  maxArgLength?: number;
  onProgress?: ProgressObserver;
  /** Run the groups side by side. */
  parallel?: boolean;
  /** The step that the progress of each command names. */
  step?: string;
}

async function runGroup(
  { commands, files, pattern }: CommandGroup,
  { cwd, env, maxArgLength, onProgress, step = 'Running tasks' }: RunGroupsOptions,
  signal?: AbortSignal,
): Promise<Failure | undefined> {
  let failure: Failure | undefined;
  for (const command of commands) {
    let state: Progress['state'] = 'skip';
    if (!failure && !signal?.aborted) {
      try {
        for (const chunk of chunkFiles(files, command.length, maxArgLength)) {
          await run('sh', ['-c', `${command} "$@"`, 'sh', ...chunk], { cwd, env, signal });
        }
        state = 'done';
      } catch (error) {
        // A command that `bail` stopped did not fail on its own.
        if (!signal?.aborted) {
          state = 'fail';
          failure = { command, message: errorMessage(error).trim(), pattern };
        }
      }
    }
    notifyProgress(onProgress, { command, files: files.length, pattern, state, step });
  }
  return failure;
}

/**
 * Run the commands of every group. Use `parallel: false` when patterns can match the same file
 * and a command changes files. Throws a `CommandError` if any command failed.
 */
export async function runCommandGroups(
  groups: Array<CommandGroup>,
  options: RunGroupsOptions,
): Promise<void> {
  const controller = options.bail ? new AbortController() : undefined;
  const failures: Array<Failure> = [];

  const start = async (group: CommandGroup) => {
    if (controller?.signal.aborted) {
      return;
    }
    const failure = await runGroup(group, options, controller?.signal);
    if (failure) {
      failures.push(failure);
      controller?.abort();
    }
  };

  if (options.parallel ?? true) {
    await Promise.all(groups.map((group) => start(group)));
  } else {
    for (const group of groups) {
      await start(group);
    }
  }

  if (failures.length > 0) {
    throw commandError(failures);
  }
}
