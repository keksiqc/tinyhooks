import { execFile } from "node:child_process";
import type { ExecFileOptions } from "node:child_process";
import { lstat, mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const root = resolve(import.meta.dirname, "..");

export interface Runner {
  args: Array<string>;
  /** Pack this checkout instead of installing from npm. */
  local?: boolean;
  name: string;
}

/** The runners to compare. `tinyhooks` is this checkout, the other two come from npm. */
export const RUNNERS: Array<Runner> = [
  { args: [], name: "lint-staged" },
  { args: [], name: "nano-staged" },
  { args: ["staged"], local: true, name: "tinyhooks" },
];

/** Run a command and return its stdout. Rejects with the stderr text if it fails. */
export async function exec(
  file: string,
  args: Array<string>,
  options: ExecFileOptions = {},
): Promise<string> {
  const { stdout } = await execFileAsync(file, args, {
    ...options,
    encoding: "utf8",
    maxBuffer: 1 << 26,
  });
  return stdout;
}

export const makeTempDir = (prefix: string): Promise<string> =>
  mkdtemp(join(tmpdir(), `${prefix}-`));

/** Pack this checkout the way `npm publish` would, so it has the published files only. */
async function packLocal(destination: string): Promise<string> {
  await exec("pnpm", ["pack", "--pack-destination", destination], { cwd: root });
  const files = await readdir(destination);
  const tarball = files.find((file) => file.endsWith(".tgz"));
  if (!tarball) {
    throw new Error("pnpm pack wrote no tarball");
  }
  return join(destination, tarball);
}

/** Resolve what to hand to `npm install` for a runner. */
export const installSpec = (runner: Runner, tarballDir: string): Promise<string> =>
  runner.local ? packLocal(tarballDir) : Promise.resolve(runner.name);

/** Install the packages into a project directory, without scripts, audit or funding noise. */
export const install = (cwd: string, specs: Array<string>): Promise<string> =>
  exec("npm", ["install", "--save-dev", "--ignore-scripts", "--no-audit", "--no-fund", ...specs], {
    cwd,
  });

/** Add up the size of every file under a directory. Symlinks count as themselves. */
export async function directorySize(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await directorySize(path);
    } else {
      const { size } = await lstat(path);
      total += size;
    }
  }
  return total;
}

export const median = (values: Array<number>): number => {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  return sorted.length % 2 ? upper : ((sorted[middle - 1] ?? 0) + upper) / 2;
};
