// The package as it ships: built fresh into a temporary directory and run from there. Every
// other test runs the sources.
import { spawnSync } from 'node:child_process';
import { copyFileSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { beforeAll, describe, expect, it } from 'vite-plus/test';

import manifest from '../package.json' with { type: 'json' };
import { createTempDir } from './helpers.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const vp = join(
  dirname(createRequire(import.meta.url).resolve('vite-plus/package.json')),
  'bin/vp',
);
const { cleanup, dir } = createTempDir();

const node = (...args: Array<string>) =>
  spawnSync(process.execPath, args, { cwd: dir, encoding: 'utf8' });

beforeAll(() => {
  const build = spawnSync(process.execPath, [vp, 'pack', '--out-dir', join(dir, 'dist')], {
    cwd: root,
    encoding: 'utf8',
  });
  expect(build.status, build.stderr).toBe(0);
  copyFileSync(join(root, 'package.json'), join(dir, 'package.json'));
  return cleanup;
}, 60_000);

describe('the built package', () => {
  it('has a bin that runs', () => {
    const result = node(join(dir, manifest.bin.tinyhooks), '--version');

    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(`${manifest.version}\n`);
  });

  it('has an entry that exports the library', () => {
    const entry = pathToFileURL(join(dir, manifest.exports['.'])).href;

    const result = node(
      '--input-type=module',
      '-e',
      `console.log(Object.keys(await import(${JSON.stringify(entry)})).join())`,
    );

    expect(result.stdout).toBe('install,loadConfig,runHook,runStaged,uninstall\n');
  });

  it('imports nothing but Node and its own files', () => {
    const files = readdirSync(join(dir, 'dist')).filter((file) => file.endsWith('.mjs'));
    const imported = files.flatMap((file) =>
      [
        ...readFileSync(join(dir, 'dist', file), 'utf8').matchAll(/(?:from|import)\s*"([^"]+)"/gu),
      ].map((match) => match[1] ?? ''),
    );

    expect(imported).toContain('node:fs');
    expect(imported.filter((name) => !/^(?:node:|\.\/)/u.test(name))).toEqual([]);
    expect(manifest).not.toHaveProperty('dependencies');
  });
});
