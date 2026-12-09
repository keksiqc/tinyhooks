import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, onTestFinished, vi } from 'vite-plus/test';

import { install, runHook, uninstall } from '../src/api.ts';
import { FAIL, FMT, linkCli, testRepo, testTempDir, tinyWith } from './helpers.ts';
import type { Repo } from './helpers.ts';

interface TestConfig {
  hooks?: Record<string, string | Array<string>>;
  options?: { preserveUnused?: boolean | Array<string> };
  staged?: Record<string, string>;
}

// A double quote is not a valid character in a Windows path.
const DIR_WITH_SPACE_AND_QUOTE = process.platform === 'win32' ? "my proj it's" : `my "proj" it's`;

const repo = (hooks = {}, options?: { dirName?: string }, extra = {}) =>
  testRepo({ '.tinyhooks.json': JSON.stringify({ hooks, ...extra }) }, options);

const configure = (r: Repo, config: TestConfig) =>
  r.write('.tinyhooks.json', JSON.stringify(config));

const hookPath = (r: Repo, name: string) => join(r.dir, '.git', 'hooks', name);
const commit = (r: Repo, env: NodeJS.ProcessEnv = {}) =>
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'x'], {
    cwd: r.dir,
    env: { ...process.env, ...env },
    stdio: 'pipe',
  });

describe('install', () => {
  it('writes an executable managed script for each configured hook', async () => {
    const r = repo({ 'pre-commit': 'echo hello', 'commit-msg': 'echo msg $1' });

    const result = await install({ cwd: r.dir });

    expect(result.installed.toSorted()).toEqual(['commit-msg', 'pre-commit']);
    const script = readFileSync(hookPath(r, 'pre-commit'), 'utf8');
    expect(script.startsWith('#!/bin/sh\n# tinyhooks: managed file')).toBe(true);
    expect(script).toContain('echo hello');
  });

  it.skipIf(process.platform === 'win32')('makes managed scripts executable', async () => {
    const r = repo({ 'pre-commit': 'echo hello' });

    await install({ cwd: r.dir });

    expect(statSync(hookPath(r, 'pre-commit')).mode & 0o111).toBe(0o111);
  });

  it('writes the commands of a hook as they are, with no staged call added', async () => {
    const r = repo({ 'pre-commit': ['tinyhooks staged', 'echo b $1'] });
    await install({ cwd: r.dir });
    expect(readFileSync(hookPath(r, 'pre-commit'), 'utf8')).toContain(
      '{ tinyhooks staged\n} || exit $?\necho b $1\n',
    );

    configure(r, { hooks: { 'pre-commit': 'echo a' }, staged: { '*.js': 'echo' } });
    await install({ cwd: r.dir });

    expect(readFileSync(hookPath(r, 'pre-commit'), 'utf8')).not.toContain('tinyhooks staged');
  });

  it('adds no cd and no --config, also from a sub-package or with a named file', async () => {
    const r = testRepo({
      'packages/app/.tinyhooks.json': JSON.stringify({
        hooks: {
          'pre-push': 'echo push',
          'pre-commit': 'tinyhooks staged',
        },
        staged: { '*.js': 'echo' },
      }),
      'tools/hooks.json': JSON.stringify({ hooks: { 'pre-commit': 'echo named' } }),
    });

    await install({ cwd: join(r.dir, 'packages/app'), config: '.tinyhooks.json' });

    for (const name of ['pre-commit', 'pre-push']) {
      const script = readFileSync(hookPath(r, name), 'utf8');
      expect(script).not.toContain(r.dir);
      expect(script).toContain(`PATH="$PWD"/'packages/app/node_modules/.bin':"$PATH"`);
      expect(script).not.toContain('cd ');
      expect(script).not.toContain('--config');
    }

    await install({ cwd: r.dir, config: 'tools/hooks.json' });

    const named = readFileSync(hookPath(r, 'pre-commit'), 'utf8');
    expect(named).toContain('echo named');
    expect(named).not.toContain('--config');
  });

  it('installs from an explicit config and writes its commands as they are', async () => {
    const r = testRepo({
      'fmt.js': FMT,
      'a.js': 'one\n',
      'tools/hooks.json': JSON.stringify({
        hooks: {
          'pre-push': 'echo push',
          'pre-commit': 'tinyhooks staged --config tools/hooks.json',
        },
        staged: { '*.js': 'node fmt.js' },
      }),
    });

    const result = await install({ cwd: r.dir, config: 'tools/hooks.json' });

    expect(result.installed.toSorted()).toEqual(['pre-commit', 'pre-push']);
    expect(readFileSync(hookPath(r, 'pre-commit'), 'utf8')).toContain(
      '\ntinyhooks staged --config tools/hooks.json\n',
    );
    r.write('a.js', 'uno\n');
    r.git('add', 'a.js');
    commit(r);
    expect(r.git('show', 'HEAD:a.js')).toBe('UNO\n');
  });

  it('runs the hook on commit', async () => {
    const r = repo({ 'pre-commit': 'touch ran' });
    await install({ cwd: r.dir });

    commit(r);

    expect(existsSync(join(r.dir, 'ran'))).toBe(true);
  });

  it('runs a list of commands one after the other', async () => {
    const r = repo({ 'pre-commit': ['echo 1 >> order', 'echo 2 >> order; echo 3 >> order'] });
    await install({ cwd: r.dir });

    commit(r);

    expect(r.read('order').split(/\s+/u).filter(Boolean)).toEqual(['1', '2', '3']);
  });

  it('stops a list at the first failing command and fails the hook', async () => {
    const r = repo({ 'pre-commit': ['echo 1 >> order', 'exit 3', 'echo 2 >> order'] });
    await install({ cwd: r.dir });

    expect(() => commit(r)).toThrow(/Command failed/u);
    expect(r.read('order').trim()).toBe('1');
  });

  it('stops a list when a command with || fails in its last part', async () => {
    const r = repo({ 'pre-commit': ['false || false', 'touch ran'] });
    await install({ cwd: r.dir });

    expect(() => commit(r)).toThrow(/Command failed/u);
    expect(existsSync(join(r.dir, 'ran'))).toBe(false);
  });

  it.each([
    ['SKIP_TINYHOOKS', '1'],
    ['TINYHOOKS', '0'],
  ])('%s=%s skips the installed hook', async (name, value) => {
    const r = repo({ 'pre-commit': 'touch ran' });
    await install({ cwd: r.dir });

    commit(r, { [name]: value });

    expect(existsSync(join(r.dir, 'ran'))).toBe(false);
  });

  it('exposes node_modules/.bin on PATH inside the hook', async () => {
    const r = repo({ 'pre-commit': 'hello' });
    mkdirSync(join(r.dir, 'node_modules/.bin'), { recursive: true });
    writeFileSync(join(r.dir, 'node_modules/.bin/hello'), '#!/bin/sh\ntouch hello-ran\n');
    chmodSync(join(r.dir, 'node_modules/.bin/hello'), 0o755);
    await install({ cwd: r.dir });

    commit(r);

    expect(existsSync(join(r.dir, 'hello-ran'))).toBe(true);
  });

  it('leaves an unmanaged hook untouched and reports it in skipped', async () => {
    const r = repo({ 'pre-commit': 'echo ours' });
    mkdirSync(join(r.dir, '.git/hooks'), { recursive: true });
    writeFileSync(hookPath(r, 'pre-commit'), '#!/bin/sh\necho mine\n');

    const result = await install({ cwd: r.dir });

    expect(result.skipped).toEqual(['pre-commit']);
    expect(readFileSync(hookPath(r, 'pre-commit'), 'utf8')).toBe('#!/bin/sh\necho mine\n');
  });

  it.skipIf(process.platform === 'win32')(
    'preserves symlinked hooks during install and uninstall',
    async () => {
      const r = repo({ 'pre-push': 'echo original' });
      r.git('config', 'core.hooksPath', '.githooks');
      await install({ cwd: r.dir });

      const target = join(r.dir, '.githooks/pre-push');
      const linkedHook = join(r.dir, '.githooks/pre-commit');
      const original = readFileSync(target, 'utf8');
      symlinkSync('pre-push', linkedHook);
      configure(r, {
        hooks: { 'pre-commit': 'echo configured' },
        options: { preserveUnused: true },
      });

      const result = await install({ cwd: r.dir });

      expect(result).toMatchObject({
        installed: [],
        skipped: ['pre-commit'],
        foreignHooksDir: true,
      });
      expect(readFileSync(target, 'utf8')).toBe(original);
      expect(await uninstall({ cwd: r.dir })).toEqual({ removed: ['pre-push'] });
      expect(lstatSync(linkedHook).isSymbolicLink()).toBe(true);
      expect((await install({ cwd: r.dir })).skipped).toEqual(['pre-commit']);
    },
  );

  it.skipIf(process.platform === 'win32').each([
    ['a dangling link', (path: string) => symlinkSync('nowhere', path)],
    ['a directory', (path: string) => mkdirSync(path)],
    ['a named pipe', (path: string) => execFileSync('mkfifo', [path])],
  ])('leaves %s in place of a hook alone', async (_, create) => {
    const r = repo({ 'pre-commit': 'echo a' });
    create(hookPath(r, 'pre-commit'));
    const before = lstatSync(hookPath(r, 'pre-commit'));

    expect((await install({ cwd: r.dir })).skipped).toEqual(['pre-commit']);
    expect((await uninstall({ cwd: r.dir })).removed).toEqual([]);

    expect(lstatSync(hookPath(r, 'pre-commit')).ino).toBe(before.ino);
  });

  it('removes managed hooks that are no longer configured', async () => {
    const r = repo({ 'pre-commit': 'echo a', 'commit-msg': 'echo b' });
    await install({ cwd: r.dir });
    configure(r, { hooks: { 'pre-commit': 'echo a' } });

    const result = await install({ cwd: r.dir });

    expect(result.removed).toEqual(['commit-msg']);
    expect(existsSync(hookPath(r, 'commit-msg'))).toBe(false);
    expect(existsSync(hookPath(r, 'pre-commit'))).toBe(true);
  });

  it('options.preserveUnused: true keeps unconfigured managed hooks', async () => {
    const r = repo({ 'pre-commit': 'echo a', 'commit-msg': 'echo b' });
    await install({ cwd: r.dir });
    configure(r, { hooks: { 'pre-commit': 'echo a' }, options: { preserveUnused: true } });

    await install({ cwd: r.dir });

    expect(existsSync(hookPath(r, 'commit-msg'))).toBe(true);
  });

  it('options.preserveUnused: [name] keeps only that hook', async () => {
    const r = repo({ 'pre-commit': 'echo a', 'commit-msg': 'echo b', 'pre-push': 'echo c' });
    await install({ cwd: r.dir });
    configure(r, {
      hooks: { 'pre-commit': 'echo a' },
      options: { preserveUnused: ['commit-msg'] },
    });

    await install({ cwd: r.dir });

    expect(existsSync(hookPath(r, 'commit-msg'))).toBe(true);
    expect(existsSync(hookPath(r, 'pre-push'))).toBe(false);
  });

  it('is idempotent', async () => {
    const r = repo({ 'pre-commit': 'echo a' });
    await install({ cwd: r.dir });
    const first = readFileSync(hookPath(r, 'pre-commit'), 'utf8');

    await install({ cwd: r.dir });

    expect(readFileSync(hookPath(r, 'pre-commit'), 'utf8')).toBe(first);
  });

  it('honors core.hooksPath', async () => {
    const r = repo({ 'pre-commit': 'echo a' });
    r.git('config', 'core.hooksPath', '.githooks');

    await install({ cwd: r.dir });

    expect(existsSync(join(r.dir, '.githooks/pre-commit'))).toBe(true);
  });

  it('reports a hooks dir outside .git only when core.hooksPath points there', async () => {
    const r = repo({ 'pre-commit': 'echo a' });
    expect(await install({ cwd: r.dir })).toMatchObject({ external: false });

    r.git('config', 'core.hooksPath', '.husky/_');
    const result = await install({ cwd: r.dir });

    expect(result).toMatchObject({ external: true, hooksDir: join(r.dir, '.husky/_') });
  });

  it('reports foreign files only in a hooks dir outside .git', async () => {
    const r = repo({ 'pre-commit': 'echo a' });
    r.git('config', 'core.hooksPath', '.husky/_');
    expect(await install({ cwd: r.dir })).toMatchObject({ foreignHooksDir: false });

    r.write('.husky/_/husky.sh', '# husky\n');

    expect(await install({ cwd: r.dir })).toMatchObject({ foreignHooksDir: true });
  });

  it('does not report a hooks dir inside .git, or from a linked worktree', async () => {
    const r = repo({ 'pre-commit': 'echo a' });
    const wt = join(r.dir, '..', 'wt');
    r.git('worktree', 'add', '-q', wt);

    expect(await install({ cwd: wt })).toMatchObject({ external: false });
    r.git('config', 'core.hooksPath', '.git/custom-hooks');
    expect(await install({ cwd: r.dir })).toMatchObject({ external: false });
  });

  it('installs into the shared hooks dir from a linked worktree', async () => {
    const r = repo({ 'pre-commit': 'echo a' });
    const wt = join(r.dir, '..', 'wt');
    r.git('worktree', 'add', '-q', wt);

    await install({ cwd: wt });

    expect(existsSync(hookPath(r, 'pre-commit'))).toBe(true);
  });

  it('the pre-commit runner works when installed from a sub-package', async () => {
    const r = testRepo({
      'fmt.js': FMT,
      'packages/app/a.js': 'one\n',
      'packages/app/.tinyhooks.json': JSON.stringify({
        hooks: { 'pre-commit': 'cd packages/app && tinyhooks staged' },
        staged: { '*.js': 'node fmt.js' },
      }),
    });
    linkCli(join(r.dir, 'packages/app'));
    await install({ cwd: join(r.dir, 'packages/app') });
    r.write('packages/app/a.js', 'uno\n');
    r.git('add', '-A');

    commit(r);

    expect(r.git('show', 'HEAD:packages/app/a.js')).toBe('UNO\n');
  });

  it('fails loudly on a malformed config and keeps the installed hook', async () => {
    const r = repo({ 'pre-commit': 'echo a' });
    await install({ cwd: r.dir });
    writeFileSync(join(r.dir, '.tinyhooks.json'), '{ not json');

    await expect(install({ cwd: r.dir })).rejects.toThrow(/\.tinyhooks\.json/u);
    expect(existsSync(hookPath(r, 'pre-commit'))).toBe(true);
  });

  it('rejects outside a git repository', async () => {
    const t = testTempDir();

    await expect(install({ cwd: t.dir })).rejects.toThrow(/Not a git repository/u);
  });

  it('works when the project path contains spaces and a quote', async () => {
    const r = repo({ 'pre-commit': 'touch ran' }, { dirName: DIR_WITH_SPACE_AND_QUOTE });
    await install({ cwd: r.dir });

    commit(r);

    expect(existsSync(join(r.dir, 'ran'))).toBe(true);
  });
});

describe('uninstall', () => {
  it('removes only managed hooks and keeps unmanaged ones', async () => {
    const r = repo({ 'pre-commit': 'echo a' });
    await install({ cwd: r.dir });
    writeFileSync(hookPath(r, 'pre-push'), '#!/bin/sh\necho mine\n');

    const result = await uninstall({ cwd: r.dir });

    expect(result.removed).toEqual(['pre-commit']);
    expect(existsSync(hookPath(r, 'pre-commit'))).toBe(false);
    expect(existsSync(hookPath(r, 'pre-push'))).toBe(true);
  });
});

describe('hooks that call staged', () => {
  it('starts every command in the repository root, also from a sub-package', async () => {
    const r = testRepo({
      'packages/app/.tinyhooks.json': JSON.stringify({
        hooks: { 'pre-commit': 'pwd > where' },
      }),
    });
    await install({ cwd: join(r.dir, 'packages/app') });

    commit(r);

    expect(existsSync(join(r.dir, 'where'))).toBe(true);
    expect(existsSync(join(r.dir, 'packages/app/where'))).toBe(false);
  });

  it('fails the commit and skips later commands when the staged call fails', async () => {
    const r = testRepo({
      'fail.js': FAIL,
      'a.js': 'one\n',
      '.tinyhooks.json': JSON.stringify({
        hooks: { 'pre-commit': ['tinyhooks staged', 'touch ran'] },
        staged: { '*.js': 'node fail.js' },
      }),
    });
    await install({ cwd: r.dir });
    r.write('a.js', 'uno\n');
    r.git('add', 'a.js');

    expect(() => commit(r)).toThrow(/Command failed/u);
    expect(existsSync(join(r.dir, 'ran'))).toBe(false);
  });

  it('does not run staged when the hook has no staged call', async () => {
    const r = testRepo({
      'fmt.js': FMT,
      'a.js': 'one\n',
      '.tinyhooks.json': JSON.stringify({
        hooks: { 'pre-commit': 'touch ran' },
        staged: { '*.js': 'node fmt.js' },
      }),
    });
    await install({ cwd: r.dir });
    r.write('a.js', 'uno\n');
    r.git('add', 'a.js');

    commit(r);

    expect(existsSync(join(r.dir, 'ran'))).toBe(true);
    expect(r.git('show', 'HEAD:a.js')).toBe('uno\n');
  });

  const runners = {
    'an installed hook': async (r: Repo, config: string) => {
      await install({ cwd: r.dir, config });
      commit(r);
    },
    'an immediate run': async (r: Repo, config: string) => {
      expect(await runHook('pre-commit', { cwd: r.dir, config })).toBe(0);
    },
  };
  const dirName = DIR_WITH_SPACE_AND_QUOTE;
  const configFile = "it's config.json";
  const call = `tinyhooks staged --config "${configFile}"`;
  const staged = { '*.js': 'node fmt.js' };

  function stagedRepo(config: TestConfig) {
    const r = testRepo(
      { 'fmt.js': FMT, 'a.js': 'one\n', [configFile]: JSON.stringify(config) },
      { dirName },
    );
    r.write('a.js', 'uno\n');
    r.git('add', 'a.js');
    return r;
  }

  it.each(Object.entries(runners))(
    'runs the staged step with a custom config through %s',
    async (_, runner) => {
      const r = stagedRepo({ hooks: { 'pre-commit': call }, staged });

      await runner(r, configFile);

      expect(r.git('show', ':a.js')).toBe('UNO\n');
    },
  );

  it.each(Object.entries(runners))(
    'runs the staged step first and then the other commands through %s',
    async (_, runner) => {
      const r = stagedRepo({ hooks: { 'pre-commit': [call, 'cp a.js seen'] }, staged });

      await runner(r, configFile);

      expect(r.git('show', ':a.js')).toBe('UNO\n');
      expect(r.read('seen')).toBe('UNO\n');
    },
  );
});

const commitWithRc = (rc: string) => {
  const r = testRepo({
    '.tinyhooks.json': JSON.stringify({ hooks: { 'pre-commit': 'echo "$FROM_RC" > seen' } }),
  });
  r.write('rc.sh', 'FROM_RC=loaded\n');
  expect(tinyWith(r, {}, 'install').status).toBe(0);
  vi.stubEnv('TINYHOOKS_RC', join(r.dir, rc).replaceAll('\\', '/'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  r.git('commit', '-q', '--allow-empty', '-m', 'x');
  return r.read('seen');
};

describe('TINYHOOKS_RC', () => {
  it('is sourced by an installed hook', () => {
    expect(commitWithRc('rc.sh')).toBe('loaded\n');
  });

  it('is ignored when the file does not exist', () => {
    expect(commitWithRc('missing.sh')).toBe('\n');
  });
});
