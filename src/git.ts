// Git, and the paths it prints.
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, normalize, relative, resolve, sep } from "node:path";

import { codedError, errorMessage, run } from "./exec.ts";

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
export const toPosix = (path: string): string => (sep === "\\" ? path.replaceAll(sep, "/") : path);

const APPLY_ARGS = ["-v", "--whitespace=nowarn", "--recount", "--unidiff-zero"];
const DIFF_ARGS = [
  "--binary",
  "--unified=0",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--patch",
  "--submodule=short",
];

export interface IndexSnapshot {
  restore: () => void;
}

/** Staged paths: all of them, and those that also have unstaged changes or deletions. */
export interface StagedFiles {
  changed: Array<string>;
  deleted: Array<string>;
  working: Array<string>;
}

/** Run git in `cwd` and give its output. */
const git = (cwd: string, args: Array<string>, env?: NodeJS.ProcessEnv): Promise<string> =>
  run("git", args, { cwd, env });

async function readStatus(cwd: string) {
  const raw = await git(cwd, ["status", "-z", "-u"], { GIT_OPTIONAL_LOCKS: "0" });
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

export async function stagedFiles(cwd: string): Promise<StagedFiles> {
  const working = new Set<string>();
  const changed: Array<string> = [];
  const deleted: Array<string> = [];

  for (const { path, x, y } of await readStatus(cwd)) {
    if (!"AMRCT".includes(x) || working.has(path)) {
      continue;
    }

    working.add(path);
    if ("ACMRT".includes(y)) {
      changed.push(path);
    } else if (y === "D") {
      deleted.push(path);
    }
  }

  return { changed, deleted, working: [...working] };
}

/** Files with changes that are not staged, including untracked ones. */
export async function unstagedFiles(cwd: string): Promise<Array<string>> {
  const entries = await readStatus(cwd);
  return [...new Set(entries.filter(({ y }) => y !== " " && y !== "D").map(({ path }) => path))];
}

/** Files that `git diff <refs>` reports as added, copied, modified or renamed. */
export async function diffFiles(cwd: string, refs: Array<string>): Promise<Array<string>> {
  const out = await git(cwd, [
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

/** The hooks directory, and whether `core.hooksPath` puts it outside the git directory. */
export async function hooksInfo(cwd: string): Promise<{ dir: string; external: boolean }> {
  try {
    const out = await git(cwd, ["rev-parse", "--git-path", "hooks", "--git-common-dir"]);
    const [hooks = "", common = ""] = out.split(/\r?\n/u);
    const dir = resolve(cwd, hooks);
    return { dir, external: !isInside(realPath(resolve(cwd, common)), realPath(dir)) };
  } catch (error) {
    if (/not a git repository/iu.test(errorMessage(error))) {
      throw codedError("ENOTGIT", `Not a git repository: ${cwd}`, error);
    }
    throw error;
  }
}

export async function repoPaths(
  cwd: string,
): Promise<{ gitDir: string; root: string } | undefined> {
  delete process.env.GIT_DIR;
  delete process.env.GIT_WORK_TREE;

  try {
    const out = await git(cwd, ["rev-parse", "--show-toplevel", "--absolute-git-dir"]);
    const [root, gitDir] = out.split(/\r?\n/u);
    return root && gitDir ? { gitDir: normalize(gitDir), root: normalize(root) } : undefined;
  } catch {
    return;
  }
}

export async function toplevel(cwd: string): Promise<string> {
  const out = await git(cwd, ["rev-parse", "--show-toplevel"]);
  return out.trim();
}

async function indexPath(cwd: string): Promise<string> {
  const path = await git(cwd, ["rev-parse", "--git-path", "index"]);
  return realPath(resolve(cwd, path.replace(/\r?\n$/u, "")));
}

/**
 * Copy an index file and keep its time. Git reads a file's content only when the file is not
 * older than the index, so a copy with a newer time would hide a same-size edit.
 */
function copyIndex(from: string, to: string, flags?: number): void {
  const { atime, mtimeMs } = statSync(from);
  copyFileSync(from, to, flags);
  try {
    utimesSync(to, atime, Math.floor(mtimeMs / 1000));
  } catch (error) {
    rmSync(to, { force: true });
    throw error;
  }
}

/** Replace the index through Git's lock file, leaving any other writer's lock alone. */
function restoreIndex(snapshot: string, index: string): void {
  const lock = `${index}.lock`;
  copyIndex(snapshot, lock, constants.COPYFILE_EXCL);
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
export async function snapshotIndex(cwd: string, path: string): Promise<IndexSnapshot> {
  const index = await indexPath(cwd);
  if (!existsSync(index)) {
    // A fresh repository has no index. The marker still locks the backup workflow.
    writeFileSync(path, "", { flag: "wx" });
    return {
      restore: () => {
        const lock = `${index}.lock`;
        writeFileSync(lock, "", { flag: "wx" });
        try {
          rmSync(index, { force: true });
        } finally {
          rmSync(lock, { force: true });
        }
      },
    };
  }

  copyIndex(index, path, constants.COPYFILE_EXCL);
  try {
    const env = { GIT_INDEX_FILE: path };
    const shared = await git(cwd, ["rev-parse", "--shared-index-path"], env);
    if (shared.trim()) {
      await git(cwd, ["update-index", "--no-split-index"], env);
    }
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  }
  return { restore: () => restoreIndex(path, index) };
}

export async function stage(cwd: string, paths: Array<string>): Promise<void> {
  if (paths.length > 0) {
    await git(cwd, ["--literal-pathspecs", "add", "-A", "--", ...paths]);
  }
}

/** Whether staging `paths` leaves anything to commit. The real index stays as it is. */
export async function wouldChange(cwd: string, paths: Array<string>): Promise<boolean> {
  const index = await indexPath(cwd);
  const copy = `${index}.tinyhooks-check`;
  const env = { GIT_INDEX_FILE: copy };
  try {
    if (existsSync(index)) {
      copyIndex(index, copy);
    }
    if (paths.length > 0) {
      await git(cwd, ["--literal-pathspecs", "add", "-A", "--", ...paths], env);
    }
    const changed = await git(cwd, ["diff", "--cached", "--name-only"], env);
    return changed.trim() !== "";
  } finally {
    rmSync(copy, { force: true });
  }
}

export async function writePatch(
  cwd: string,
  output: string,
  files: Array<string> = [],
): Promise<void> {
  const paths = files.length > 0 ? ["--", ...files] : [];
  await git(cwd, ["--literal-pathspecs", "diff", ...DIFF_ARGS, "--output", output, ...paths]);
}

export async function applyPatch(cwd: string, patch: string): Promise<void> {
  await git(cwd, ["apply", ...APPLY_ARGS, patch]);
}

/** List indexed paths that are files or symlinks, not submodule directories. */
async function indexedFiles(cwd: string, paths: Array<string>): Promise<Array<string>> {
  const out = await git(cwd, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...paths]);
  return filesFromIndex(out);
}

function filesFromIndex(out: string): Array<string> {
  return out
    .split("\0")
    .filter((entry) => entry && !entry.startsWith("160000 "))
    .map((entry) => entry.slice(entry.indexOf("\t") + 1));
}

const isDirectory = (cwd: string, file: string): boolean =>
  lstatSync(resolve(cwd, file), { throwIfNoEntry: false })?.isDirectory() ?? false;

function refuseDirectory(path: string): never {
  throw codedError(
    "EDIRECTORYREPLACEMENT",
    `Cannot check out ${JSON.stringify(path)}: an indexed file was replaced by a directory. Move the directory aside first.`,
  );
}

/** A forced checkout could delete untracked files in a directory replacing an indexed file. */
export async function assertCheckoutSafe(cwd: string, paths: Array<string>): Promise<void> {
  const directories = paths.filter((path) => isDirectory(cwd, path));
  if (directories.length === 0) {
    return;
  }
  const files = new Set(await indexedFiles(cwd, directories));
  for (const path of directories) {
    if (files.has(path)) {
      refuseDirectory(path);
    }
  }
}

export async function checkout(cwd: string, paths: Array<string>): Promise<void> {
  if (paths.length > 0) {
    await assertCheckoutSafe(cwd, paths);
    await git(cwd, ["--literal-pathspecs", "checkout", "-q", "--force", "--", ...paths]);
  }
}

export async function checkoutTracked(cwd: string): Promise<void> {
  const out = await git(cwd, ["ls-files", "--stage", "-z", "--", "."]);
  // `git checkout -- .` fails when the index holds no file at all.
  if (!out) {
    return;
  }
  for (const path of filesFromIndex(out)) {
    if (isDirectory(cwd, path)) {
      refuseDirectory(path);
    }
  }
  await git(cwd, ["checkout", "-q", "--force", "--", "."]);
}

export async function removeIntentToAdd(cwd: string): Promise<void> {
  // `git diff` against the index lists nothing as added except `git add -N` files.
  const out = await git(cwd, ["diff", "--name-only", "--no-relative", "--diff-filter=A", "-z"]);
  for (const path of out.split("\0").filter(Boolean)) {
    rmSync(resolve(cwd, path), { force: true });
  }
}
