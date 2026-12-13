import { execFileSync, spawnSync } from 'node:child_process';
import type { SpawnSyncOptions, SpawnSyncReturns } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { onTestFinished } from 'vite-plus/test';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

export interface TempDir {
  cleanup: () => void;
  dir: string;
}

export interface Repo extends TempDir {
  git: (...args: Array<string>) => string;
  read: (path: string) => string;
  write: (path: string, content: string) => void;
}

type Files = Record<string, string>;
interface RepoOptions {
  dirName?: string;
  initialCommit?: boolean;
}

export const FMT: string = `const fs = require("node:fs");
for (const file of process.argv.slice(2)) {
  const [first, ...rest] = fs.readFileSync(file, "utf8").split("\\n");
  fs.writeFileSync(file, [first.toUpperCase(), ...rest].join("\\n"));
}
`;
export const FAIL: string = `process.exit(1);\n`;
export const RESET: string = `require("node:fs").writeFileSync("a.js", "x\\n");\n`;
export const MARK: string = `require("node:fs").writeFileSync("marker", "1");\n`;

/** Put a `tinyhooks` command in `<dir>/node_modules/.bin`, as a package manager would. */
export function linkCli(dir: string): void {
  const bin = join(dir, 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'tinyhooks'), `#!/bin/sh\nexec node '${CLI}' "$@"\n`);
  chmodSync(join(bin, 'tinyhooks'), 0o755);
}

/** Create an empty temp directory that is not a git repository. */
export function createTempDir(dirName = 'work'): TempDir {
  const root = mkdtempSync(join(tmpdir(), 'tinyhooks-'));
  const dir = join(root, dirName);
  mkdirSync(dir, { recursive: true });
  return { dir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/**
 * Create a temp git repo with an initial commit containing `files`.
 * `options.dirName` names the repo directory (to test unusual paths).
 */
function createRepo(files: Files = {}, options: RepoOptions = {}): Repo {
  const { dir, cleanup } = createTempDir(options.dirName);

  function git(...args: Array<string>) {
    return execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  function write(path: string, content: string) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }

  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(dir, '.git', 'info', 'exclude'), 'node_modules/\n');
  linkCli(dir);
  for (const [path, content] of Object.entries(files)) {
    write(path, content);
  }
  if (options.initialCommit ?? true) {
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'init');
  }

  return {
    dir,
    git,
    write,
    read: (path: string) => readFileSync(join(dir, path), 'utf8'),
    cleanup,
  };
}

/** Like `createRepo`, and the repository is removed when the test ends. Call it in a test. */
export function testRepo(files?: Files, options?: RepoOptions): Repo {
  const r = createRepo(files, options);
  onTestFinished(r.cleanup);
  return r;
}

/** Like `createTempDir`, and the directory is removed when the test ends. Call it in a test. */
export function testTempDir(dirName?: string): TempDir {
  const t = createTempDir(dirName);
  onTestFinished(t.cleanup);
  return t;
}

/** Run the tinyhooks CLI in the repository and return the `spawnSync` result. */
export const tiny = (r: TempDir, ...args: Array<string>): SpawnSyncReturns<string> =>
  tinyWith(r, {}, ...args);

/** Like `tiny`, with `spawnSync` options such as `cwd` or `env`. `env` adds to the environment. */
export function tinyWith(
  r: { dir: string },
  { env, ...options }: Omit<SpawnSyncOptions, 'encoding'>,
  ...args: Array<string>
): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: r.dir,
    encoding: 'utf8',
    ...options,
    env: { ...process.env, ...env },
  });
}
