// Child processes, and the helpers for what they throw.
import { spawn } from 'node:child_process';
import { delimiter, dirname, join, resolve } from 'node:path';

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  stdoutOnly?: boolean;
}

/** A copy of `env` with every `node_modules/.bin` from `dir` up to the root first on PATH. */
export function envWithBin(dir: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const key = Object.keys(env).findLast((name) => name.toLowerCase() === 'path') ?? 'PATH';
  const bins: Array<string> = [];
  for (let current = resolve(dir); ; current = dirname(current)) {
    bins.push(join(current, 'node_modules', '.bin'));
    if (dirname(current) === current) {
      break;
    }
  }
  return { ...env, [key]: [...bins, env[key]].filter(Boolean).join(delimiter) };
}

/**
 * Run `command` and resolve with its combined output (or stdout only). A non-zero exit
 * rejects with diagnostics as the message. `env` replaces the inherited environment when supplied. `signal` kills
 * the command, and the promise still settles only after it has ended.
 */
export function run(
  command: string,
  args: Array<string> = [],
  { cwd = process.cwd(), env = process.env, signal, stdoutOnly = false }: RunOptions = {},
): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      signal,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let output = '';
    const collect = (data: string) => {
      output += data;
    };
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (data: string) => {
      if (stdoutOnly) {
        stdout += data;
      } else {
        collect(data);
      }
    });
    child.stderr.setEncoding('utf8').on('data', collect);

    child.on('error', (error) => {
      // An abort only sends the kill. Wait for `close`, which comes once the processes have let
      // go of the output pipes, so the caller can touch the files they were using.
      if (error.name !== 'AbortError') {
        reject(error);
      }
    });
    child.on('close', (code) => {
      if (code === 0) {
        resolvePromise(stdoutOnly ? stdout : output);
      } else {
        reject(new Error(output.trim() || stdout.trim() || `${command} exited with code ${code}`));
      }
    });
  });
}

/** What a caller can tell apart: a failed command, an emptied commit, missing Git or repository. */
export type ErrorCode =
  | 'ECOMMAND'
  | 'EDIRECTORYREPLACEMENT'
  | 'EEMPTYCOMMIT'
  | 'EGITNOTFOUND'
  | 'ENOTGIT'
  | 'EUNSTAGEDRESTORE';

export const codedError = (code: ErrorCode, message: string, cause?: unknown): Error =>
  Object.assign(new Error(message, { cause }), { code });

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The `code` of a system error such as `ENOENT`. */
export const errorCode = (error: unknown): string | undefined =>
  error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
