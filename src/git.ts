// Git, and the paths it prints.
import { constants, copyFileSync, existsSync, renameSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, normalize, relative, resolve, sep } from "node:path";

import { errorMessage, run } from "./exec.ts";
import type { RunOptions } from "./exec.ts";

/** The real path of `path`. A part that does not exist yet keeps its name. */
export function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : resolve(realPath(parent), basename(path));
  }
}

/** Whether `child` is `parent` or below it. */
export const isInside = (parent: string, child: string): boolean => {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};

/** The path with forward slashes, as git and the glob matcher write it. */
export const toPosix = (path: string): string => path.replaceAll("\\", "/");

const APPLY_ARGS = ["-v", "--whitespace=nowarn", "--recount", "--unidiff-zero"];
const DIFF_ARGS = [
  "--binary",
  "--unified=0",
  "--no-color",
  "--no-ext-diff",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--patch",
  "--submodule=short",
];

type Exec = (args: Array<string>, options?: RunOptions) => Promise<string>;

export interface IndexSnapshot {
  restore: () => void;
}

/** Staged paths: all of them, and those that also have unstaged changes or deletions. */
export interface StagedFiles {
  changed: Array<string>;
  deleted: Array<string>;
  working: Array<string>;
}

export interface Git {
  add: (paths: Array<string>) => Promise<void>;
  apply: (patch: string, options?: { threeWay?: boolean }) => Promise<void>;
  checkout: (paths: Array<string>) => Promise<void>;
  checkoutTracked: () => Promise<void>;
  diff: (output: string, files?: Array<string>) => Promise<void>;
  diffFiles: (refs: Array<string>) => Promise<Array<string>>;
  getGitPaths: () => Promise<{ gitDir: string; root: string } | undefined>;
  hooksInfo: () => Promise<{ dir: string; external: boolean }>;
  removeIntentToAdd: () => Promise<void>;
  snapshotIndex: (path: string) => Promise<IndexSnapshot>;
  stagedFiles: () => Promise<StagedFiles>;
  toplevel: () => Promise<string>;
  unstagedFiles: () => Promise<Array<string>>;
  wouldChange: (paths: Array<string>) => Promise<boolean>;
}

/** Thrown when a command needs a git repository and the directory is not inside one. */
export class NotGitRepositoryError extends Error {
  override name = "NotGitRepositoryError";
}

async function readStatus(exec: Exec) {
  const raw = await exec(["status", "-z", "-u"], { env: { GIT_OPTIONAL_LOCKS: "0" } });
  const fields = raw.split("\0");
  const entries: Array<{ path: string; x: string; y: string }> = [];

  for (let i = 0; i < fields.length; i++) {
    const field = fields[i] ?? "";
    if (field.length < 4) {
      continue;
    }

    const x = field.charAt(0);
    const y = field.charAt(1);
    // A rename or a copy is followed by the path it came from.
    if ("RC".includes(x) || "RC".includes(y)) {
      i++;
    }
    entries.push({ path: field.slice(3), x, y });
  }

  return entries.filter((entry) => !entry.path.endsWith("/"));
}

async function readStagedFiles(exec: Exec): Promise<StagedFiles> {
  const working = new Set<string>();
  const changed: Array<string> = [];
  const deleted: Array<string> = [];

  for (const { path, x, y } of await readStatus(exec)) {
    if (!"AMRC".includes(x) || working.has(path)) {
      continue;
    }

    working.add(path);
    if ("ACMR".includes(y)) {
      changed.push(path);
    } else if (y === "D") {
      deleted.push(path);
    }
  }

  return { changed, deleted, working: [...working] };
}

/** Files with changes that are not staged, including untracked ones. */
async function readUnstagedFiles(exec: Exec): Promise<Array<string>> {
  const entries = await readStatus(exec);
  return [...new Set(entries.filter(({ y }) => y !== " " && y !== "D").map(({ path }) => path))];
}

/** Files that `git diff <refs>` reports as added, copied, modified or renamed. */
async function readDiffFiles(exec: Exec, refs: Array<string>): Promise<Array<string>> {
  const out = await exec([
    "diff",
    "--name-only",
    "--no-ext-diff",
    "--no-relative",
    "--diff-filter=ACMR",
    "-z",
    "--end-of-options",
    ...refs,
    "--",
  ]);
  return out.split("\0").filter(Boolean);
}

async function readHooksInfo(cwd: string, exec: Exec) {
  try {
    const out = await exec(["rev-parse", "--git-path", "hooks", "--git-common-dir"]);
    const [hooks = "", common = ""] = out.split(/\r?\n/u);
    const dir = resolve(cwd, hooks);
    return { dir, external: !isInside(realPath(resolve(cwd, common)), realPath(dir)) };
  } catch (error) {
    if (/not a git repository/iu.test(errorMessage(error))) {
      throw new NotGitRepositoryError(`Not a git repository: ${cwd}`, { cause: error });
    }
    throw error;
  }
}

async function readGitPaths(exec: Exec) {
  delete process.env.GIT_DIR;
  delete process.env.GIT_WORK_TREE;

  try {
    const out = await exec(["rev-parse", "--show-toplevel", "--absolute-git-dir"]);
    const [root, gitDir] = out.split(/\r?\n/u);
    return root && gitDir ? { gitDir: normalize(gitDir), root: normalize(root) } : undefined;
  } catch {
    return;
  }
}

async function readIndexPath(cwd: string, exec: Exec): Promise<string> {
  const path = await exec(["rev-parse", "--git-path", "index"]);
  return realPath(resolve(cwd, path.replace(/\r?\n$/u, "")));
}

/** Replace the index through Git's lock file, leaving any other writer's lock alone. */
function restoreIndex(snapshot: string, index: string): void {
  const lock = `${index}.lock`;
  copyFileSync(snapshot, lock, constants.COPYFILE_EXCL);
  try {
    renameSync(lock, index);
  } catch (error) {
    rmSync(lock, { force: true });
    throw error;
  }
}

/**
 * Copy the index to `path`, which must not exist, and make the copy independent of any shared
 * index file that Git may expire. A failure leaves no file at `path` that this call made.
 * The result puts the copy back over the index it came from.
 */
async function snapshotIndex(cwd: string, exec: Exec, path: string): Promise<IndexSnapshot> {
  const index = await readIndexPath(cwd, exec);
  copyFileSync(index, path, constants.COPYFILE_EXCL);
  try {
    const env = { GIT_INDEX_FILE: path };
    const shared = await exec(["rev-parse", "--shared-index-path"], { env });
    if (shared.trim()) {
      await exec(["update-index", "--no-split-index"], { env });
    }
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  }
  return { restore: () => restoreIndex(path, index) };
}

async function checkWouldChange(index: string, exec: Exec, paths: Array<string>): Promise<boolean> {
  const copy = `${index}.tinyhooks-check`;
  const env = { GIT_INDEX_FILE: copy };
  try {
    if (existsSync(index)) {
      copyFileSync(index, copy);
    }
    if (paths.length > 0) {
      await exec(["add", "-A", "--", ...paths], { env });
    }
    const changed = await exec(["diff", "--cached", "--name-only"], { env });
    return changed.trim() !== "";
  } finally {
    rmSync(copy, { force: true });
  }
}

/** Bind the git helpers to a directory. */
export function createGit(cwd: string = process.cwd()): Git {
  const exec: Exec = (args, options = {}) => run("git", args, { cwd, ...options });
  const checkout = async (paths: Array<string>) => {
    if (paths.length > 0) {
      await exec(["checkout", "-q", "--force", "--", ...paths]);
    }
  };

  return {
    async add(paths) {
      if (paths.length > 0) {
        await exec(["add", "-A", "--", ...paths]);
      }
    },
    async apply(patch, { threeWay = false } = {}) {
      await exec(["apply", ...APPLY_ARGS, ...(threeWay ? ["-3"] : []), patch]);
    },
    checkout,
    async checkoutTracked() {
      // `git checkout -- .` fails when the index holds no file at all.
      const tracked = await exec(["ls-files", "-z", "--", "."]);
      if (tracked) {
        await checkout(["."]);
      }
    },
    async diff(output, files = []) {
      const paths = files.length > 0 ? ["--", ...files] : [];
      await exec(["diff", ...DIFF_ARGS, "--output", output, ...paths]);
    },
    diffFiles: (refs) => readDiffFiles(exec, refs),
    getGitPaths: () => readGitPaths(exec),
    hooksInfo: () => readHooksInfo(cwd, exec),
    async removeIntentToAdd() {
      // `git diff` against the index lists nothing as added except `git add -N` files.
      const out = await exec(["diff", "--name-only", "--no-relative", "--diff-filter=A", "-z"]);
      for (const path of out.split("\0").filter(Boolean)) {
        rmSync(resolve(cwd, path), { force: true });
      }
    },
    snapshotIndex: (path) => snapshotIndex(cwd, exec, path),
    stagedFiles: () => readStagedFiles(exec),
    async toplevel() {
      const out = await exec(["rev-parse", "--show-toplevel"]);
      return out.trim();
    },
    unstagedFiles: () => readUnstagedFiles(exec),
    async wouldChange(paths) {
      return checkWouldChange(await readIndexPath(cwd, exec), exec, paths);
    },
  };
}
