import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vite-plus/test';

import { run } from '../src/exec.ts';
import { hooksInfo, openRepository, snapshotIndex } from '../src/git.ts';
import { testRepo, testTempDir } from './helpers.ts';

describe('hooksInfo', () => {
  it('does not classify a missing working directory as a missing Git executable', async () => {
    const { dir } = testTempDir();
    await expect(hooksInfo(join(dir, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('openRepository', () => {
  it('keeps inherited process variables untouched and resolves the active index from a subdirectory', async () => {
    const r = testRepo({ 'a.js': 'one\n' });
    const subdirectory = join(r.dir, 'sub');
    mkdirSync(subdirectory);
    const root = realpathSync.native(r.dir);
    vi.stubEnv('GIT_DIR', 'do-not-mutate-git-dir');
    vi.stubEnv('GIT_WORK_TREE', 'do-not-mutate-worktree');
    vi.stubEnv('GIT_INDEX_FILE', 'alternate-index');
    try {
      const opened = await openRepository(subdirectory);
      expect(opened.root).toBe(root);
      expect(opened.indexPath).toBe(join(root, 'alternate-index'));
      expect(process.env.GIT_DIR).toBe('do-not-mutate-git-dir');
      expect(process.env.GIT_WORK_TREE).toBe('do-not-mutate-worktree');
      expect(process.env.GIT_INDEX_FILE).toBe('alternate-index');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('distinguishes missing repositories from Git config failures', async () => {
    const r = testRepo();
    const outside = testTempDir();
    await expect(openRepository(outside.dir)).rejects.toMatchObject({ code: 'ENOTGIT' });
    r.write('.git/config', '[broken\n');
    await expect(openRepository(r.dir)).rejects.toThrow('bad config');
  });

  it('can read stdout without losing Git diagnostics on failure', async () => {
    const echo = "process.stdout.write('value'); process.stderr.write('warning');";
    await expect(run(process.execPath, ['-e', echo], { stdoutOnly: true })).resolves.toBe('value');
    await expect(
      run(process.execPath, ['-e', `${echo} process.exitCode = 1;`], { stdoutOnly: true }),
    ).rejects.toThrow('warning');
  });
});

describe('snapshotIndex', () => {
  it('puts the snapshot back over the index it came from', async () => {
    const r = testRepo({ 'a.js': 'one\n' });
    const path = join(r.dir, '.git', 'snapshot');
    const staged = r.git('ls-files', '--stage');

    const snapshot = await snapshotIndex(await openRepository(r.dir), path);
    r.write('b.js', 'two\n');
    r.git('add', 'b.js');
    snapshot.restore();

    expect(r.git('ls-files', '--stage')).toBe(staged);
  });

  it('leaves an existing file alone when it cannot write the snapshot', async () => {
    const r = testRepo({ 'a.js': 'one\n' });
    const path = join(r.dir, '.git', 'snapshot');
    writeFileSync(path, 'another run');

    await expect(snapshotIndex(await openRepository(r.dir), path)).rejects.toThrow('EEXIST');

    expect(readFileSync(path, 'utf8')).toBe('another run');
  });

  it('leaves no snapshot behind when it cannot make the copy independent', async () => {
    const r = testRepo({ 'a.js': 'one\n' });
    const path = join(r.dir, '.git', 'snapshot');
    writeFileSync(join(r.dir, '.git', 'index'), 'not an index');

    await expect(snapshotIndex(await openRepository(r.dir), path)).rejects.toThrow(/index/iu);

    expect(existsSync(path)).toBe(false);
  });

  it('keeps the snapshot when the restore fails', async () => {
    const r = testRepo({ 'a.js': 'one\n' });
    const path = join(r.dir, '.git', 'snapshot');
    const snapshot = await snapshotIndex(await openRepository(r.dir), path);
    writeFileSync(join(r.dir, '.git', 'index.lock'), 'other writer');

    expect(() => snapshot.restore()).toThrow('EEXIST');

    expect(existsSync(path)).toBe(true);
    expect(readFileSync(join(r.dir, '.git', 'index.lock'), 'utf8')).toBe('other writer');
  });
});
