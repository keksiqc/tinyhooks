import { existsSync, lstatSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { describe, expect, it, vi } from 'vite-plus/test';

import { runStaged } from '../src/api.ts';
import type { StagedOptions } from '../src/api.ts';
import { FAIL, FMT, MARK, RESET, testRepo, testTempDir } from './helpers.ts';

const repo = (files: Record<string, string>, options?: { dirName?: string }) =>
  testRepo(
    { 'fmt.js': FMT, 'fail.js': FAIL, 'reset.js': RESET, 'mark.js': MARK, ...files },
    options,
  );

function run(r: { dir: string }, options: StagedOptions = {}) {
  return runStaged({ cwd: r.dir, ...options });
}

async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return (error instanceof AggregateError ? error.errors : [error]).map(String).join('\n');
  }
  throw new Error('expected runStaged to reject');
}

const FMT_JS = { '*.js': 'node fmt.js' };

describe('runStaged', () => {
  it('runs commands only on matching staged files', async () => {
    const r = repo({ 'a.js': 'one\n', 'b.css': 'two\n' });
    r.write('a.js', 'uno\n');
    r.write('b.css', 'dos\n');
    r.git('add', 'a.js', 'b.css');

    await run(r, { config: FMT_JS });

    expect(r.git('show', ':a.js')).toBe('UNO\n');
    expect(r.git('show', ':b.css')).toBe('dos\n');
    expect(r.read('b.css')).toBe('dos\n');
  });

  it('re-adds formatter-modified files to the index', async () => {
    const r = repo({ 'a.js': 'one\n' });
    r.write('a.js', 'uno\n');
    r.git('add', 'a.js');

    await run(r, { config: FMT_JS });

    expect(r.git('diff', '--name-only')).toBe('');
    expect(r.git('diff', '--cached', '--name-only')).toBe('a.js\n');
  });

  it('keeps unstaged hunks of partially staged files', async () => {
    const r = repo({ 'a.js': 'one\ntwo\nthree\n' });
    r.write('a.js', 'uno\ntwo\nthree\n');
    r.git('add', 'a.js');
    r.write('a.js', 'uno\ntwo\ntres\n');

    await run(r, { config: FMT_JS });

    expect(r.git('show', ':a.js')).toBe('UNO\ntwo\nthree\n');
    expect(r.read('a.js')).toBe('UNO\ntwo\ntres\n');
  });

  it('rolls back everything when a command fails', async () => {
    const r = repo({ 'a.js': 'one\ntwo\nthree\n' });
    r.write('a.js', 'uno\ntwo\nthree\n');
    r.git('add', 'a.js');
    r.write('a.js', 'uno\ntwo\ntres\n');
    const before = {
      status: r.git('status', '--porcelain'),
      index: r.git('show', ':a.js'),
      file: r.read('a.js'),
    };

    await failure(run(r, { config: { '*.js': ['node fmt.js', 'node fail.js'] } }));

    expect(r.git('status', '--porcelain')).toBe(before.status);
    expect(r.git('show', ':a.js')).toBe(before.index);
    expect(r.read('a.js')).toBe(before.file);
  });

  it('prevents an empty commit unless allowEmpty', async () => {
    const r = repo({ 'a.js': 'x\n' });
    r.write('a.js', 'y\n');
    r.git('add', 'a.js');
    const config = { '*.js': 'node reset.js' };

    expect(await failure(run(r, { config }))).toContain('The commit would be empty');

    r.write('a.js', 'y\n');
    r.git('add', 'a.js');
    await run(r, { config, allowEmpty: true });
  });

  it('rejects conflicting file selection options through the library API', async () => {
    const r = repo({});

    await expect(run(r, { config: FMT_JS, diff: [], unstaged: true })).rejects.toThrow(
      'Choose either --diff or --unstaged, not both.',
    );
  });

  it('does nothing when no staged file matches', async () => {
    const r = repo({ 'a.css': 'one\n' });
    r.write('a.css', 'uno\n');
    r.git('add', 'a.css');

    await run(r, { config: { '*.js': 'node mark.js' } });

    expect(existsSync(join(r.dir, 'marker'))).toBe(false);
    expect(existsSync(join(r.dir, '.git', 'tinyhooks.patch'))).toBe(false);
  });

  it('rejects with a config message when no config exists', async () => {
    const r = repo({ 'a.js': 'one\n' });
    r.write('a.js', 'uno\n');
    r.git('add', 'a.js');

    expect(await failure(run(r))).toMatch(/No staged tasks configured/u);
  });

  it('leaves the changes of the commands out of the index with restage: false', async () => {
    const r = repo({ 'a.js': 'one\n' });
    r.write('a.js', 'uno\n');
    r.git('add', 'a.js');

    await run(r, { config: FMT_JS, restage: false });

    expect(r.git('show', ':a.js')).toBe('uno\n');
    expect(r.read('a.js')).toBe('UNO\n');
  });

  it('matches tasks in the sub-package and protects and restages files across the repo', async () => {
    const r = repo({
      'packages/a/x.js': 'one\nkeep\nlast\n',
      'packages/b/y.js': 'two\nkeep\nlast\n',
      'edit-related.js': `const fs = require("node:fs");
const file = "packages/b/y.js";
const content = fs.readFileSync(file, "utf8");
fs.writeFileSync("observed.txt", content);
fs.writeFileSync(file, content.replace("dos", "related"));
`,
    });
    r.write('packages/a/x.js', 'uno\nkeep\nlast\n');
    r.write('packages/b/y.js', 'dos\nkeep\nlast\n');
    r.git('add', 'packages/a/x.js', 'packages/b/y.js');
    r.write('packages/a/x.js', 'uno\nkeep\nunstaged a\n');
    r.write('packages/b/y.js', 'dos\nkeep\nunstaged b\n');

    await run(r, {
      cwd: join(r.dir, 'packages/a'),
      config: { '*.js': ['node fmt.js', 'node edit-related.js'] },
    });

    expect(r.read('observed.txt')).toBe('dos\nkeep\nlast\n');
    expect(r.git('show', ':packages/a/x.js')).toBe('UNO\nkeep\nlast\n');
    expect(r.git('show', ':packages/b/y.js')).toBe('related\nkeep\nlast\n');
    expect(r.read('packages/a/x.js')).toBe('UNO\nkeep\nunstaged a\n');
    expect(r.read('packages/b/y.js')).toBe('related\nkeep\nunstaged b\n');
  });

  it('does nothing for a deletion-only commit', async () => {
    const r = repo({ 'a.js': 'one\n' });
    r.git('rm', '-q', 'a.js');

    await run(r, { config: { '*.js': 'node mark.js' } });

    expect(existsSync(join(r.dir, 'marker'))).toBe(false);
    expect(r.git('ls-files', 'a.js')).toBe('');
  });

  it('formats the new path of a rename-only commit', async () => {
    const r = repo({ 'a.js': 'one\n' });
    r.git('mv', 'a.js', 'c.js');

    await run(r, { config: FMT_JS });

    expect(r.git('show', ':c.js')).toBe('ONE\n');
    expect(r.git('ls-files', 'a.js')).toBe('');
  });

  it('works when cwd is not the canonical path (symlink, Windows short name)', async () => {
    const r = repo({ 'a.js': 'one\n' });
    const link = join(dirname(r.dir), 'link');
    symlinkSync(r.dir, link, 'junction');
    r.write('a.js', 'uno\n');
    r.git('add', 'a.js');

    await run(r, { cwd: link, config: FMT_JS });

    expect(r.git('show', ':a.js')).toBe('UNO\n');
  });

  it('runs tasks on names starting with two dots', async () => {
    const r = repo({ '..example.js': 'one\n' });
    r.write('..example.js', 'two\n');
    r.git('add', '..example.js');

    await run(r, { config: FMT_JS });

    expect(r.git('show', ':..example.js')).toBe('TWO\n');
    expect(r.git('diff', '--name-only')).toBe('');
  });

  it.skipIf(process.platform === 'win32')('does not restage an unstaged symlink', async () => {
    const r = repo({ 'a.js': 'one\n', 'target.txt': 'target\n' });
    r.write('a.js', 'two\n');
    r.git('add', 'a.js');
    rmSync(join(r.dir, 'a.js'));
    symlinkSync('target.txt', join(r.dir, 'a.js'));

    await run(r, { config: { 'a.js': 'node mark.js' } });

    expect(r.git('show', ':a.js')).toBe('two\n');
    expect(r.git('status', '--porcelain', '--', 'a.js')).toBe('MT a.js\n');
    expect(readlinkSync(join(r.dir, 'a.js'))).toBe('target.txt');
    expect(r.read('target.txt')).toBe('target\n');
  });

  it.skipIf(process.platform === 'win32')('selects a staged type change', async () => {
    const r = repo({ 'a.js': 'one\n', 'target.txt': 'target\n' });
    rmSync(join(r.dir, 'a.js'));
    symlinkSync('target.txt', join(r.dir, 'a.js'));
    r.git('add', 'a.js');

    await run(r, { config: { 'a.js': 'node mark.js' } });

    expect(r.read('marker')).toBe('1');
    expect(r.git('status', '--porcelain', '--', 'a.js')).toBe('T  a.js\n');
    expect(lstatSync(join(r.dir, 'a.js')).isSymbolicLink()).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'passes literal POSIX backslashes to commands',
    async () => {
      const file = String.raw`..foo\bar.js`;
      const sibling = '..foo/bar.js';
      const r = repo({ [file]: 'one\n', [sibling]: 'untouched\n' });
      r.write(file, 'staged\n');
      r.git('--literal-pathspecs', 'add', '--', file);

      await run(r, { config: FMT_JS });

      expect(r.git('show', `:${file}`)).toBe('STAGED\n');
      expect(r.read(file)).toBe('STAGED\n');
      expect(r.read(sibling)).toBe('untouched\n');
      expect(r.git('diff', '--name-only')).toBe('');
    },
  );

  it('passes filenames with spaces as single arguments', async () => {
    const r = repo({ 'my file.js': 'one\n' });
    r.write('my file.js', 'uno\n');
    r.git('add', 'my file.js');

    await run(r, { config: FMT_JS });

    expect(r.git('show', ':my file.js')).toBe('UNO\n');
  });
});

describe('what runStaged reports', () => {
  it('gives the selected files and whether a pattern matched', async () => {
    const r = repo({ 'a.js': 'one\n' });
    r.write('a.js', 'uno\n');
    r.git('add', 'a.js');

    await expect(run(r, { config: { '*.css': 'false' } })).resolves.toEqual({
      files: 1,
      label: 'staged',
      matched: false,
    });
    await expect(run(r, { config: FMT_JS })).resolves.toEqual({
      files: 1,
      label: 'staged',
      matched: true,
    });
  });

  it('ignores a throwing progress observer while parallel commands finish', async () => {
    const r = repo({
      'a.js': 'one\n',
      'b.txt': 'two\n',
      'slow.ts': `import { writeFileSync } from "node:fs";
setTimeout(() => writeFileSync("b.txt", "task change\\n"), 300);
`,
    });
    r.write('a.js', 'uno\n');
    r.write('b.txt', 'dos\n');
    r.git('add', 'a.js', 'b.txt');

    await run(r, {
      config: { '*.js': 'true', '*.txt': 'node slow.ts' },
      onProgress: ({ pattern }) => {
        if (pattern === '*.js') {
          throw new Error('observer failed');
        }
      },
    });

    expect(r.git('show', ':b.txt')).toBe('task change\n');
    expect(r.git('diff', '--name-only')).toBe('');
  });

  it('contains rejected progress callbacks for both backup steps and commands', async () => {
    const r = repo({ 'a.js': 'one\ntwo\nthree\n' });
    r.write('a.js', 'uno\ntwo\nthree\n');
    r.git('add', 'a.js');
    r.write('a.js', 'uno\ntwo\ntres\n');
    const rejected: Array<string> = [];

    await run(r, {
      config: FMT_JS,
      onProgress: ({ step, command }) =>
        Promise.resolve().then(() => {
          rejected.push(command ?? step);
          throw new Error('observer failed');
        }),
    });

    expect(rejected).toContain('Backing up unstaged changes for staged files');
    expect(rejected).toContain('node fmt.js');
    expect(r.git('show', ':a.js')).toBe('UNO\ntwo\nthree\n');
    expect(r.read('a.js')).toBe('UNO\ntwo\ntres\n');
    expect(existsSync(join(r.dir, '.git', 'tinyhooks.patch'))).toBe(false);
  });

  it('prints nothing and passes each finished step and command to onProgress', async () => {
    const r = repo({ 'a.js': 'one\n' });
    r.write('a.js', 'uno\n');
    r.git('add', 'a.js');
    const write = vi.spyOn(process.stderr, 'write');
    const steps: Array<string> = [];

    await run(r, {
      config: FMT_JS,
      onProgress: ({ command, step }) => steps.push(command ?? step),
    });

    expect(write).not.toHaveBeenCalled();
    write.mockRestore();
    expect(steps).toEqual([
      'Preparing tinyhooks',
      'node fmt.js',
      'Applying modifications from tasks',
      'Cleaning up recovery files',
    ]);
  });
});

describe('runStaged conflicts and bad configs', () => {
  it('rolls back when a command independently makes the same edit as a hidden hunk', async () => {
    const original = 'A0\n\nmiddle\n\nB0\n\nmore\n\nC0\n';
    const staged = original.replace('A0', 'A1');
    const unstaged = staged.replace('B0', 'B1').replace('C0', 'C1');
    const r = repo({
      'a.js': original,
      'replace.ts': `import { readFileSync, writeFileSync } from "node:fs";
writeFileSync("a.js", readFileSync("a.js", "utf8").replace("B0", "B1"));
`,
    });
    r.write('a.js', staged);
    r.git('add', 'a.js');
    r.write('a.js', unstaged);
    const cached = r.git('diff', '--cached');
    const working = r.git('diff');

    const message = await failure(run(r, { config: { '*.js': 'node replace.ts' } }));

    expect(message).toContain('overlap with unstaged edits');
    expect(r.git('diff', '--cached')).toBe(cached);
    expect(r.git('diff')).toBe(working);
    expect(r.read('a.js')).toBe(unstaged);
    for (const backup of ['tinyhooks.patch', 'tinyhooks_partial.patch', 'tinyhooks.index']) {
      expect(existsSync(join(r.dir, '.git', backup))).toBe(false);
    }
  });

  it('refuses to run while recovery patches from an earlier run exist', async () => {
    const r = repo({ 'a.js': 'one\n' });
    r.write('a.js', 'staged\n');
    r.git('add', 'a.js');
    r.write('a.js', 'unstaged\n');
    const path = join(r.dir, '.git', 'tinyhooks_partial.patch');
    writeFileSync(path, 'earlier run');
    const status = r.git('status', '--porcelain');

    const message = await failure(run(r, { config: FMT_JS }));

    expect(message).toContain('tinyhooks_partial.patch');
    expect(r.read('.git/tinyhooks_partial.patch')).toBe('earlier run');
    expect(r.git('status', '--porcelain')).toBe(status);
    expect(r.read('a.js')).toBe('unstaged\n');
  });

  it('rejects outside a git repository', async () => {
    const { dir } = testTempDir();

    expect(await failure(run({ dir }, { config: FMT_JS }))).toContain('Not a git repository');
  });
});
