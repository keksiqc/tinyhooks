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
} from 'node:fs';
import { basename, dirname, isAbsolute, normalize, relative, resolve, sep } from 'node:path';

import { codedError, errorCode, errorMessage, run } from './exec.ts';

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
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};

/** The path with forward slashes, as git and the glob matcher write it. */
export const toPosix = (path: string): string => (sep === '\\' ? path.replaceAll(sep, '/') : path);

const APPLY_ARGS = ['-v', '--whitespace=nowarn', '--recount', '--unidiff-zero'];
const DIFF_ARGS = [
  '--binary',
  '--unified=0',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--patch',
  '--submodule=short',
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

export interface GitRepository {
  env: NodeJS.ProcessEnv;
  gitDir: string;
  indexPath: string;
  root: string;
}

/** Keep diagnostics out of Git's machine-readable stdout. */
const git = (cwd: string, args: Array<string>, env = process.env): Promise<string> =>
  run('git', args, { cwd, env: { ...env, LC_ALL: 'C' }, stdoutOnly: true });

const gitIn = (
  repo: GitRepository,
  args: Array<string>,
  overrides?: NodeJS.ProcessEnv,
): Promise<string> => git(repo.root, args, { ...repo.env, ...overrides });

async function readStatus(repo: GitRepository) {
  const raw = await gitIn(repo, ['status', '--porcelain=v1', '-z', '-u'], {
    GIT_OPTIONAL_LOCKS: '0',
  });
  const fields = raw.split('\0');
  const entries: Array<{ path: string; x: string; y: string }> = [];

  for (let i = 0; i < fields.length; i++) {
    const field = fields[i] ?? '';
    if (field.length < 4) {
      continue;
    }

    const x = field.charAt(0);
    const y = field.charAt(1);
    // A rename or a copy is followed by the path it came from.
    if ('RC'.includes(x) || 'RC'.includes(y)) {
      i++;
    }
    entries.push({ path: field.slice(3), x, y });
  }

  return entries.filter((entry) => !entry.path.endsWith('/'));
}

export async function stagedFiles(repo: GitRepository): Promise<StagedFiles> {
  const working = new Set<string>();
  const changed: Array<string> = [];
  const deleted: Array<string> = [];

  for (const { path, x, y } of await readStatus(repo)) {
    if (!'AMRCT'.includes(x) || working.has(path)) {
      continue;
    }

    working.add(path);
    if ('ACMRT'.includes(y)) {
      changed.push(path);
    } else if (y === 'D') {
      deleted.push(path);
    }
  }

  return { changed, deleted, working: [...working] };
}

/** Files with changes that are not staged, including untracked ones. */
export async function unstagedFiles(repo: GitRepository): Promise<Array<string>> {
  const entries = await readStatus(repo);
  return [...new Set(entries.filter(({ y }) => y !== ' ' && y !== 'D').map(({ path }) => path))];
}

/** Files that `git diff <refs>` reports as added, copied, modified or renamed. */
export async function diffFiles(repo: GitRepository, refs: Array<string>): Promise<Array<string>> {
  const out = await gitIn(repo, [
    'diff',
    '--name-only',
    '--no-ext-diff',
    '--no-relative',
    '--diff-filter=ACMR',
    '-z',
    '--end-of-options',
    ...refs,
    '--',
  ]);
  return out.split('\0').filter(Boolean);
}

/** The hooks directory, and whether `core.hooksPath` puts it outside the git directory. */
export async function hooksInfo(cwd: string): Promise<{ dir: string; external: boolean }> {
  let out: string;
  try {
    out = await git(cwd, ['rev-parse', '--git-path', 'hooks', '--git-common-dir']);
  } catch (error) {
    // Node also reports ENOENT when the spawn cwd is missing.
    if (errorCode(error) === 'ENOENT' && statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw codedError('EGITNOTFOUND', 'Git executable not found', error);
    }
    if (/not a git repository/iu.test(errorMessage(error))) {
      throw codedError('ENOTGIT', `Not a git repository: ${cwd}`, error);
    }
    throw error;
  }
  const [hooks = '', common = ''] = out.split(/\r?\n/u);
  const dir = resolve(cwd, hooks);
  return { dir, external: !isInside(realPath(resolve(cwd, common)), realPath(dir)) };
}

/** Resolve Git paths for one staged run without changing the calling process. */
export async function openRepository(cwd: string, inherited = process.env): Promise<GitRepository> {
  // Use cwd to discover the worktree, as before, but keep inherited index selection.
  const env = { ...inherited, GIT_DIR: undefined, GIT_WORK_TREE: undefined };
  let out: string;
  try {
    out = await git(
      cwd,
      [
        'rev-parse',
        '--path-format=absolute',
        '--show-toplevel',
        '--absolute-git-dir',
        '--git-path',
        'index',
      ],
      env,
    );
  } catch (error) {
    if (/^(?:fatal: )?not a git repository\b/imu.test(errorMessage(error))) {
      throw codedError('ENOTGIT', `Not a git repository: ${cwd}`, error);
    }
    throw error;
  }
  const [root, gitDir, index, ...extra] = out.replace(/\r?\n$/u, '').split(/\r?\n/u);
  if (!root || !gitDir || !index || extra.length > 0) {
    throw new Error('Could not read the Git worktree and index paths.');
  }
  return {
    env: inherited.GIT_INDEX_FILE === undefined ? env : { ...env, GIT_INDEX_FILE: index },
    gitDir: normalize(gitDir),
    indexPath: realPath(normalize(index)),
    root: normalize(root),
  };
}

export async function toplevel(cwd: string): Promise<string> {
  const out = await git(cwd, ['rev-parse', '--show-toplevel']);
  return out.trim();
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
export async function snapshotIndex(repo: GitRepository, path: string): Promise<IndexSnapshot> {
  const index = repo.indexPath;
  if (!existsSync(index)) {
    // A fresh repository has no index. The marker still locks the backup workflow.
    writeFileSync(path, '', { flag: 'wx' });
    return {
      restore: () => {
        const lock = `${index}.lock`;
        writeFileSync(lock, '', { flag: 'wx' });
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
    const shared = await gitIn(repo, ['rev-parse', '--shared-index-path'], env);
    if (shared.trim()) {
      await gitIn(repo, ['update-index', '--no-split-index'], env);
    }
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  }
  return { restore: () => restoreIndex(path, index) };
}

export async function stage(repo: GitRepository, paths: Array<string>): Promise<void> {
  if (paths.length > 0) {
    await gitIn(repo, ['--literal-pathspecs', 'add', '-A', '--', ...paths]);
  }
}

/** Whether staging `paths` leaves anything to commit. The real index stays as it is. */
export async function wouldChange(repo: GitRepository, paths: Array<string>): Promise<boolean> {
  const index = repo.indexPath;
  const copy = `${index}.tinyhooks-check`;
  const env = { GIT_INDEX_FILE: copy };
  try {
    if (existsSync(index)) {
      copyIndex(index, copy);
    }
    if (paths.length > 0) {
      await gitIn(repo, ['--literal-pathspecs', 'add', '-A', '--', ...paths], env);
    }
    const changed = await gitIn(repo, ['diff', '--cached', '--name-only'], env);
    return changed.trim() !== '';
  } finally {
    rmSync(copy, { force: true });
  }
}

export async function writePatch(
  repo: GitRepository,
  output: string,
  files: Array<string> = [],
): Promise<void> {
  const paths = files.length > 0 ? ['--', ...files] : [];
  await gitIn(repo, ['--literal-pathspecs', 'diff', ...DIFF_ARGS, '--output', output, ...paths]);
}

export async function applyPatch(repo: GitRepository, patch: string): Promise<void> {
  await gitIn(repo, ['apply', ...APPLY_ARGS, patch]);
}

/** List indexed paths that are files or symlinks, not submodule directories. */
async function indexedFiles(repo: GitRepository, paths: Array<string>): Promise<Array<string>> {
  const out = await gitIn(repo, [
    '--literal-pathspecs',
    'ls-files',
    '--stage',
    '-z',
    '--',
    ...paths,
  ]);
  return filesFromIndex(out);
}

function filesFromIndex(out: string): Array<string> {
  return out
    .split('\0')
    .filter((entry) => entry && !entry.startsWith('160000 '))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1));
}

const isDirectory = (cwd: string, file: string): boolean =>
  lstatSync(resolve(cwd, file), { throwIfNoEntry: false })?.isDirectory() ?? false;

function refuseDirectory(path: string): never {
  throw codedError(
    'EDIRECTORYREPLACEMENT',
    `Cannot check out ${JSON.stringify(path)}: an indexed file was replaced by a directory. Move the directory aside first.`,
  );
}

/** A forced checkout could delete untracked files in a directory replacing an indexed file. */
export async function assertCheckoutSafe(repo: GitRepository, paths: Array<string>): Promise<void> {
  const directories = paths.filter((path) => isDirectory(repo.root, path));
  if (directories.length === 0) {
    return;
  }
  const files = new Set(await indexedFiles(repo, directories));
  for (const path of directories) {
    if (files.has(path)) {
      refuseDirectory(path);
    }
  }
}

export async function checkout(repo: GitRepository, paths: Array<string>): Promise<void> {
  if (paths.length > 0) {
    await assertCheckoutSafe(repo, paths);
    await gitIn(repo, ['--literal-pathspecs', 'checkout', '-q', '--force', '--', ...paths]);
  }
}

export async function checkoutTracked(repo: GitRepository): Promise<void> {
  const out = await gitIn(repo, ['ls-files', '--stage', '-z', '--', '.']);
  // `git checkout -- .` fails when the index holds no file at all.
  if (!out) {
    return;
  }
  for (const path of filesFromIndex(out)) {
    if (isDirectory(repo.root, path)) {
      refuseDirectory(path);
    }
  }
  await gitIn(repo, ['checkout', '-q', '--force', '--', '.']);
}

export async function removeIntentToAdd(repo: GitRepository): Promise<void> {
  // `git diff` against the index lists nothing as added except `git add -N` files.
  const out = await gitIn(repo, ['diff', '--name-only', '--no-relative', '--diff-filter=A', '-z']);
  for (const path of out.split('\0').filter(Boolean)) {
    rmSync(resolve(repo.root, path), { force: true });
  }
}
