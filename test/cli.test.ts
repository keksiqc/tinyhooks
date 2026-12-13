import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vite-plus/test';

import { FAIL, FMT, RESET, tiny, tinyWith, testRepo, testTempDir } from './helpers.ts';
import type { Repo } from './helpers.ts';

const repo = (files?: Record<string, string>) =>
  testRepo({ 'fmt.js': FMT, 'fail.js': FAIL, 'reset.js': RESET, ...files });
const stage = (r: Repo, path: string, content: string) => {
  r.write(path, content);
  r.git('add', path);
};
const fmtMap = { '*.js': 'node fmt.js' };
const hooks = (map: Record<string, string | Array<string>>) => JSON.stringify({ hooks: map });
const stagedConfig = JSON.stringify({ staged: fmtMap });

const order = (options: Record<string, boolean>, ...args: Array<string>) => {
  const r = repo({
    'a.js': 'one\n',
    'slow.js': `setTimeout(() => require("node:fs").appendFileSync("order", "1"), 400);\n`,
    'fast.js': `require("node:fs").appendFileSync("order", "2");\n`,
    '.tinyhooks.json': JSON.stringify({
      staged: { '*.js': 'node slow.js', 'a.*': 'node fast.js' },
      options,
    }),
  });
  stage(r, 'a.js', 'uno\n');
  expect(tiny(r, 'staged', ...args).status).toBe(0);
  return r.read('order');
};

const secondPatternRuns = (...args: Array<string>) => {
  const r = repo({
    'a.js': 'one\n',
    'mark.js': `require("node:fs").writeFileSync("marker", "1");\n`,
    '.tinyhooks.json': JSON.stringify({
      staged: { '*.js': 'node fail.js', 'a.*': 'node mark.js' },
    }),
  });
  stage(r, 'a.js', 'uno\n');
  expect(tiny(r, 'staged', '--no-parallel', ...args).status).toBe(1);
  return existsSync(join(r.dir, 'marker'));
};

describe('tinyhooks init', () => {
  it('adds a starter config and prepare script to package.json', () => {
    const r = repo({ 'package.json': '{"name":"example"}\n' });

    const result = tiny(r, 'init');

    expect(result.status, result.stderr).toBe(0);
    const manifest: unknown = JSON.parse(r.read('package.json'));
    expect(manifest).toEqual({
      name: 'example',
      scripts: { prepare: 'tinyhooks' },
      tinyhooks: { hooks: {} },
    });
    expect(tiny(r, 'install').status).toBe(0);
  });

  it('keeps a standalone config and chains an existing prepare script once', () => {
    const config = hooks({ 'pre-commit': 'echo existing' });
    const r = repo({
      '.tinyhooks.json': config,
      'package.json': '{"scripts":{"prepare":"npm run build","build":"tsc"}}\n',
    });

    expect(tiny(r, 'init').status).toBe(0);
    const initialized = r.read('package.json');
    expect(initialized).toContain('"prepare": "tinyhooks && npm run build"');
    expect(initialized).toContain('"build": "tsc"');
    expect(initialized).not.toContain('"tinyhooks":');
    expect(r.read('.tinyhooks.json')).toBe(config);

    expect(tiny(r, 'init').status).toBe(0);
    expect(r.read('package.json')).toBe(initialized);
  });

  it('keeps an existing package config and prepare invocation', () => {
    const manifest =
      '{"scripts":{"prepare":"npm run build && tinyhooks install"},"tinyhooks":{}}\n';
    const r = repo({ 'package.json': manifest });

    expect(tiny(r, 'init').status).toBe(0);
    expect(r.read('package.json')).toBe(manifest);
  });

  it('reports an invalid prepare entry without rewriting the manifest', () => {
    const manifest = '{"scripts":{"prepare":[]}}\n';
    const r = repo({ 'package.json': manifest });

    const result = tiny(r, 'init');

    expect(result.status).toBe(1);
    expect(result.stderr, result.stdout).toContain('scripts.prepare must be a string');
    expect(r.read('package.json')).toBe(manifest);
  });
});

describe('tinyhooks staged', () => {
  it('formats staged files and exits 0', () => {
    const r = repo({ 'a.js': 'one\n', '.tinyhooks.json': stagedConfig });
    stage(r, 'a.js', 'uno\n');

    const result = tiny(r, 'staged');

    expect(result.status).toBe(0);
    expect(r.git('show', ':a.js')).toBe('UNO\n');
  });

  it('prints no cursor control sequences when stderr is not a TTY', () => {
    const r = repo({ 'a.js': 'one\n', '.tinyhooks.json': stagedConfig });
    stage(r, 'a.js', 'uno\n');

    const result = tiny(r, 'staged');

    expect(result.stderr).not.toContain('\u001B[?25');
  });

  it('exits 1 when a command fails', () => {
    const r = repo({
      'a.js': 'one\n',
      '.tinyhooks.json': JSON.stringify({ staged: { '*.js': 'node fail.js' } }),
    });
    stage(r, 'a.js', 'uno\n');

    const result = tiny(r, 'staged');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('node fail.js');
    expect(r.git('show', ':a.js')).toBe('uno\n');
    expect(r.read('a.js')).toBe('uno\n');
  });

  it('exits 1 without a config', () => {
    const r = repo({ 'a.js': 'one\n' });
    stage(r, 'a.js', 'uno\n');

    const result = tiny(r, 'staged');

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/No staged tasks configured/u);
  });

  it('exits 1 and lists the problems when the config is invalid', () => {
    const r = repo({ 'a.js': 'one\n', '.tinyhooks.json': hooks({ 'pre-comit': 'x' }) });
    stage(r, 'a.js', 'uno\n');

    const result = tiny(r, 'staged');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('× Invalid tinyhooks configuration in .tinyhooks.json:');
    expect(result.stderr).toContain('hooks.pre-comit: unknown git hook "pre-comit"');
  });

  it('--config points at a specific tinyhooks config file', () => {
    const r = repo({ 'a.js': 'one\n', 'custom.json': stagedConfig });
    stage(r, 'a.js', 'uno\n');

    expect(tiny(r, 'staged', '--config', 'custom.json').status).toBe(0);
    expect(r.git('show', ':a.js')).toBe('UNO\n');
  });

  it('suggests --allow-empty for an emptied commit and says when nothing matches', () => {
    const r = repo({
      'a.js': 'x\n',
      '.tinyhooks.json': JSON.stringify({ staged: { '*.js': 'node reset.js' } }),
    });
    expect(tiny(r, 'staged').stderr).toBe('- No staged files found.\n');
    stage(r, 'a.txt', 'y\n');
    expect(tiny(r, 'staged').stderr).toBe('- No files match any configured task.\n');
    r.git('rm', '-q', '--cached', 'a.txt');
    stage(r, 'a.js', 'y\n');

    expect(tiny(r, 'staged').stderr).toContain(
      'The commit would be empty. Use --allow-empty to allow it.',
    );
  });

  it('--allow-empty lets an emptied commit through', () => {
    const r = repo({
      'a.js': 'x\n',
      '.tinyhooks.json': JSON.stringify({ staged: { '*.js': 'node reset.js' } }),
    });
    stage(r, 'a.js', 'y\n');

    expect(tiny(r, 'staged').status).toBe(1);
    expect(tiny(r, 'staged', '--allow-empty').status).toBe(0);
  });

  it('options.allowEmpty in the configuration lets an emptied commit through', () => {
    const r = repo({
      'a.js': 'x\n',
      '.tinyhooks.json': JSON.stringify({
        staged: { '*.js': 'node reset.js' },
        options: { allowEmpty: true },
      }),
    });
    stage(r, 'a.js', 'y\n');

    expect(tiny(r, 'staged').status).toBe(0);
  });

  describe('parallel patterns', () => {
    it('run side by side by default', () => {
      expect(order({})).toBe('21');
    });

    it('run one after the other with options.parallel: false', () => {
      expect(order({ parallel: false })).toBe('12');
    });

    it('run one after the other with --no-parallel', () => {
      expect(order({}, '--no-parallel')).toBe('12');
    });

    it('--no-parallel wins over options.parallel: true', () => {
      expect(order({ parallel: true }, '--no-parallel')).toBe('12');
    });
  });

  describe('--bail', () => {
    it('runs the other patterns after a failure without it', () => {
      expect(secondPatternRuns()).toBe(true);
    });

    it('stops the other patterns after a failure', () => {
      expect(secondPatternRuns('--bail')).toBe(false);
    });
  });
});

describe('staged values in options', () => {
  it('restage: false in options leaves the changes of the commands out of the commit', () => {
    const r = repo({
      'a.js': 'one\n',
      '.tinyhooks.json': JSON.stringify({ staged: fmtMap, options: { restage: false } }),
    });
    stage(r, 'a.js', 'uno\n');

    expect(tiny(r, 'staged').status).toBe(0);
    expect(r.git('show', ':a.js')).toBe('uno\n');
    expect(r.read('a.js')).toBe('UNO\n');
  });

  it('--no-restage wins over options.restage', () => {
    const r = repo({
      'a.js': 'one\n',
      '.tinyhooks.json': JSON.stringify({ staged: fmtMap, options: { restage: true } }),
    });
    stage(r, 'a.js', 'uno\n');

    expect(tiny(r, 'staged', '--no-restage').status).toBe(0);
    expect(r.git('show', ':a.js')).toBe('uno\n');
  });

  it('staged fails clearly when the configuration has no staged key', () => {
    const r = repo({ '.tinyhooks.json': hooks({ 'pre-commit': 'echo a' }) });

    const result = tiny(r, 'staged');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'No staged tasks configured. Add a "staged" key to your tinyhooks configuration.',
    );
  });
});

const calls = (...rest: Array<string>) => ['tinyhooks staged', ...rest];
const commands = (hook: Array<string>, staged: Record<string, string> = fmtMap) =>
  JSON.stringify({ hooks: { 'pre-commit': hook }, staged });

describe('tinyhooks run with a hook that calls staged', () => {
  it('runs the staged step before the commands that follow', () => {
    const r = repo({ 'a.js': 'one\n', '.tinyhooks.json': commands(calls('cp a.js seen')) });
    stage(r, 'a.js', 'uno\n');

    expect(tiny(r, 'run', 'pre-commit').status).toBe(0);
    expect(r.read('seen')).toBe('UNO\n');
  });

  it('does not run the commands that follow when the staged step fails', () => {
    const r = repo({
      'a.js': 'one\n',
      '.tinyhooks.json': commands(calls('touch ran'), { '*.js': 'node fail.js' }),
    });
    stage(r, 'a.js', 'uno\n');

    expect(tiny(r, 'run', 'pre-commit').status).toBe(1);
    expect(existsSync(join(r.dir, 'ran'))).toBe(false);
  });

  it('returns the exit code of the commands that follow', () => {
    const r = repo({ 'a.js': 'one\n', '.tinyhooks.json': commands(calls('exit 5')) });
    stage(r, 'a.js', 'uno\n');

    expect(tiny(r, 'run', 'pre-commit').status).toBe(5);
  });

  it('runs the other commands when nothing is staged', () => {
    const r = repo({ 'a.js': 'one\n', '.tinyhooks.json': commands(calls('touch ran')) });

    expect(tiny(r, 'run', 'pre-commit').status).toBe(0);
    expect(existsSync(join(r.dir, 'ran'))).toBe(true);
  });

  it('a commit runs both through the installed hook', () => {
    const r = repo({ 'a.js': 'one\n', '.tinyhooks.json': commands(calls('cp a.js seen')) });
    expect(tiny(r, 'install').status).toBe(0);
    stage(r, 'a.js', 'uno\n');

    r.git('commit', '-q', '-m', 'x');

    expect(r.git('show', 'HEAD:a.js')).toBe('UNO\n');
    expect(r.read('seen')).toBe('UNO\n');
  });
});

const appendScript = (name: string) => `require("node:fs").appendFileSync("order", "${name}");\n`;

describe('lists of commands', () => {
  it('staged runs a list in order and stops at the first failure', () => {
    const r = repo({
      'a.js': 'one\n',
      'one.js': appendScript('1'),
      '.tinyhooks.json': JSON.stringify({
        staged: { '*.js': ['node one.js', 'node fail.js'] },
      }),
    });
    stage(r, 'a.js', 'uno\n');

    expect(tiny(r, 'staged').status).toBe(1);
    expect(r.read('order')).toBe('1');
  });

  it('run runs a list of hook commands', () => {
    const r = repo({
      '.tinyhooks.json': hooks({
        'commit-msg': ['echo first >> order', 'echo second >> order'],
      }),
    });

    expect(tiny(r, 'run', 'commit-msg').status).toBe(0);
    expect(r.read('order')).toBe('first\nsecond\n');
  });

  it('run returns the exit code of the first failing command', () => {
    const r = repo({
      '.tinyhooks.json': hooks({ 'pre-push': ['exit 4', 'touch ran'] }),
    });

    expect(tiny(r, 'run', 'pre-push').status).toBe(4);
    expect(existsSync(join(r.dir, 'ran'))).toBe(false);
  });
});

describe('tinyhooks run', () => {
  it('runs the command of the named hook', () => {
    const r = repo({
      '.tinyhooks.json': hooks({ 'pre-push': 'echo pushed', 'pre-commit': 'false' }),
    });

    const result = tiny(r, 'run', 'pre-push');

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('pushed\n');
  });

  it('rejects an extra argument after the hook name', () => {
    const r = repo({ '.tinyhooks.json': hooks({ 'commit-msg': 'echo hi' }) });

    const result = tiny(r, 'run', 'commit-msg', 'MSG_FILE');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('× Unused args: `MSG_FILE`');
  });

  it('exits with the exit code of the command', () => {
    const r = repo({ '.tinyhooks.json': hooks({ 'pre-push': 'exit 3' }) });

    expect(tiny(r, 'run', 'pre-push').status).toBe(3);
  });

  it('runs without the hook being installed and ignores the hook skip variables', () => {
    const r = repo({ '.tinyhooks.json': hooks({ 'pre-push': 'echo ran' }) });

    const result = tinyWith(r, { env: { SKIP_TINYHOOKS: '1', TINYHOOKS: '0' } }, 'run', 'pre-push');

    expect(result.stdout).toBe('ran\n');
  });

  it('--config before the hook name picks the config file', () => {
    const r = repo({ 'custom.json': hooks({ 'pre-push': 'echo custom' }) });

    expect(tiny(r, 'run', '--config', 'custom.json', 'pre-push').stdout).toBe('custom\n');
  });

  it('needs a hook name', () => {
    const result = tiny(repo(), 'run');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('× Missing required argument <hook> of `run`.');
  });

  it('rejects an unknown hook', () => {
    const result = tiny(repo(), 'run', 'pre-comit');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('× Unknown git hook "pre-comit". Valid hooks: ');
  });

  it('rejects a hook with no configured command', () => {
    const r = repo({ '.tinyhooks.json': hooks({ 'pre-push': 'echo a' }) });

    const result = tiny(r, 'run', 'pre-commit');

    expect(result.status).toBe(1);
    expect(result.stderr).toBe('× No command configured for hook "pre-commit".\n');
  });
});

describe('tinyhooks install / uninstall', () => {
  it('install writes hooks and uninstall removes them', () => {
    const r = repo({ '.tinyhooks.json': hooks({ 'pre-commit': 'echo a' }) });
    const hook = join(r.dir, '.git/hooks/pre-commit');

    const installed = tiny(r);
    expect(installed.status).toBe(0);
    expect(installed.stderr).toBe('✓ Installed pre-commit\n');
    expect(installed.stdout).toBe('');
    expect(existsSync(hook)).toBe(true);

    const removed = tiny(r, 'uninstall');
    expect(removed.status).toBe(0);
    expect(removed.stderr).toBe('✓ Removed pre-commit\n');
    expect(existsSync(hook)).toBe(false);
  });

  it('install warns when core.hooksPath points outside .git', () => {
    const r = repo({ '.tinyhooks.json': hooks({ 'pre-commit': 'echo hi' }) });
    expect(tiny(r).stderr).toBe('✓ Installed pre-commit\n');
    r.git('config', 'core.hooksPath', '.husky/_');
    r.write('.husky/_/h', '# written by another tool\n');

    const result = tiny(r);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('core.hooksPath points outside .git');
    expect(result.stderr).toContain('git config --unset core.hooksPath');
    expect(result.stderr).toContain('✓ Installed pre-commit');
  });

  it('install only says where the hooks go when only tinyhooks writes to core.hooksPath', () => {
    const r = repo({ '.tinyhooks.json': hooks({ 'pre-commit': 'echo hi' }) });
    r.git('config', 'core.hooksPath', '.githooks-outside');

    expect(tiny(r).stderr).toBe(
      '- core.hooksPath is set: hooks go to .githooks-outside instead of .git/hooks.\n✓ Installed pre-commit\n',
    );
  });

  it('install reports an invalid config in the same style', () => {
    const r = repo({ '.tinyhooks.json': hooks({ 'pre-comit': 'x' }) });

    const result = tiny(r, 'install');

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/^× Invalid tinyhooks configuration in \.tinyhooks\.json:\n/u);
    expect(result.stderr).toContain('hooks.pre-comit: unknown git hook "pre-comit"');
  });

  it('says so when there is nothing to install or uninstall', () => {
    const r = repo();

    expect(tiny(r, 'install').stderr).toBe('- No hooks to install.\n');
    expect(tiny(r, 'uninstall').stderr).toBe('- No tinyhooks hooks found.\n');
  });

  it('reports removed and skipped hooks in the same style', () => {
    const r = repo({ '.tinyhooks.json': hooks({ 'pre-commit': 'echo a' }) });
    tiny(r, 'install');
    r.write('.tinyhooks.json', hooks({ 'pre-push': 'echo b' }));
    r.write('.git/hooks/pre-push', '#!/bin/sh\necho mine\n');

    const result = tiny(r, 'install');

    expect(result.stderr).toBe(
      '✓ Removed pre-commit (no longer configured)\n' +
        '↓ Skipped pre-push because tinyhooks did not write the existing hook\n',
    );
  });

  it('install warns and exits 0 outside a git repository', () => {
    const r = repo();
    const result = tinyWith(r, { cwd: join(r.dir, '..') }, 'install');

    expect(result.status).toBe(0);
    expect(result.stderr).toMatch(/^↓ Not a git repository: .+\. Hooks were not installed\.\n$/u);
  });

  // Windows can find executables outside PATH (for example beside the running application).
  it.skipIf(process.platform === 'win32')(
    'warns without Git for both install spellings only',
    () => {
      const r = repo({
        '.tinyhooks.json': JSON.stringify({ hooks: { 'pre-commit': 'echo hi' }, staged: fmtMap }),
      });
      const env = { PATH: testTempDir().dir };

      for (const args of [[], ['install']]) {
        const result = tinyWith(r, { env }, ...args);
        expect(result.status).toBe(0);
        expect(result.stderr).toBe('↓ Git executable not found. Hooks were not installed.\n');
      }

      expect(existsSync(join(r.dir, '.git/hooks/pre-commit'))).toBe(false);
      expect(tinyWith(r, { env }, 'staged').status).toBe(1);
      expect(tinyWith(r, { env }, 'uninstall').status).toBe(1);
    },
  );

  it('install does nothing when TINYHOOKS=0', () => {
    const r = repo({ '.tinyhooks.json': hooks({ 'pre-commit': 'echo a' }) });

    const result = tinyWith(r, { env: { TINYHOOKS: '0' } }, 'install');

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('- Skipped install because TINYHOOKS=0.\n');
    expect(existsSync(join(r.dir, '.git/hooks/pre-commit'))).toBe(false);
  });

  it('install still reports an invalid config outside the skip case', () => {
    const r = repo({ '.tinyhooks.json': '{ not json' });

    expect(tiny(r, 'install').status).toBe(1);
  });
});

describe('tinyhooks --config', () => {
  const custom = hooks({ 'pre-push': 'echo a' });

  it('install -c reads hooks from that file', () => {
    const r = repo({ 'custom.json': custom });

    const result = tiny(r, 'install', '-c', 'custom.json');

    expect(result.stderr).toBe('✓ Installed pre-push\n');
    expect(existsSync(join(r.dir, '.git/hooks/pre-push'))).toBe(true);
  });

  it('works before the command too', () => {
    const r = repo({ 'custom.json': custom });

    expect(tiny(r, '--config', 'custom.json', 'install').stderr).toBe('✓ Installed pre-push\n');
  });

  it('uninstall accepts it', () => {
    const r = repo({ 'custom.json': custom });
    tiny(r, 'install', '--config', 'custom.json');

    expect(tiny(r, 'uninstall', '--config', 'custom.json').stderr).toBe('✓ Removed pre-push\n');
  });

  it('reports a missing config file', () => {
    const result = tiny(repo(), 'install', '--config', 'nope.json');

    expect(result.status).toBe(1);
    expect(result.stderr).toBe('× Configuration file nope.json not found.\n');
  });

  it('needs a path', () => {
    const result = tiny(repo(), 'install', '--config');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("× Option '-c, --config <value>' argument missing");
  });

  it('rejects staged-only options on other commands', () => {
    const result = tiny(repo(), 'install', '--bail');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("× Unknown option '--bail'");
  });
});

describe('tinyhooks usage', () => {
  it('rejects an unknown command', () => {
    const result = tiny(repo(), 'frobnicate');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('× Unknown command `frobnicate`');
  });

  it('unknown staged option exits 1 with an error line', () => {
    const result = tiny(repo(), 'staged', '--nope');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("× Unknown option '--nope'");
  });

  it.each([[['--version']], [['-v']], [['uninstall', '--version']]])(
    '%j prints the package version and exits',
    (args) => {
      const { version } = JSON.parse(
        readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
      );

      const result = tiny(repo(), ...args);

      expect(result.status).toBe(0);
      expect(result.stdout).toBe(`${version}\n`);
      expect(result.stderr).toBe('');
    },
  );

  it('--help lists the commands and global options', () => {
    const result = tiny(repo(), '--help');

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Usage\n');
    for (const label of [
      'tinyhooks [install]',
      'tinyhooks init',
      'tinyhooks staged',
      'tinyhooks run <hook>',
      'tinyhooks uninstall',
      'tinyhooks staged --help',
      '--config',
      '--help',
      '--version',
    ]) {
      expect(result.stdout).toContain(label);
    }
  });

  it('staged --help lists the staged options', () => {
    const result = tiny(repo(), 'staged', '--help');

    expect(result.status).toBe(0);
    for (const flag of [
      '-u, --unstaged',
      '--diff [ref] [ref]',
      '--quiet',
      '--allow-empty',
      '--bail',
      '--no-parallel',
      '--no-restage',
    ]) {
      expect(result.stdout).toContain(flag);
    }
  });
});

describe('end to end', () => {
  it('a commit runs the staged runner through the installed hook', () => {
    const r = repo({
      'a.js': 'one\n',
      'package.json': JSON.stringify({
        tinyhooks: { hooks: { 'pre-commit': 'tinyhooks staged' }, staged: fmtMap },
      }),
    });
    expect(tiny(r, 'install').status).toBe(0);
    stage(r, 'a.js', 'uno\n');

    r.git('commit', '-q', '-m', 'x');

    expect(r.git('show', 'HEAD:a.js')).toBe('UNO\n');
  });

  it.each([false, true])('commits only literal paths when partially staged is %s', (partial) => {
    const r = repo({
      'app/[id].js': 'one\nkeep\nlast\n',
      'app/i.js': 'original\n',
      'package.json': JSON.stringify({
        tinyhooks: { hooks: { 'pre-commit': 'tinyhooks staged' }, staged: fmtMap },
      }),
    });
    expect(tiny(r, 'install').status).toBe(0);
    r.write('app/[id].js', 'staged\nkeep\nlast\n');
    r.git('--literal-pathspecs', 'add', 'app/[id].js');
    if (partial) {
      r.write('app/[id].js', 'staged\nkeep\nunstaged\n');
    }
    r.write('app/i.js', 'unrelated\n');

    r.git('commit', '-q', '-m', 'format only the staged path');

    expect(r.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD')).toBe('app/[id].js\n');
    expect(r.git('show', 'HEAD:app/[id].js')).toBe('STAGED\nkeep\nlast\n');
    expect(r.git('show', 'HEAD:app/i.js')).toBe('original\n');
    expect(r.read('app/i.js')).toBe('unrelated\n');
    expect(r.read('app/[id].js')).toBe(`STAGED\nkeep\n${partial ? 'unstaged' : 'last'}\n`);
  });
});

const selectionConfig = (command: string | Array<string> = 'node fmt.js') =>
  JSON.stringify({ staged: { '*.js': command } });

const selectionRepo = (command?: string | Array<string>, files: Record<string, string> = {}) =>
  testRepo({
    '.tinyhooks.json': selectionConfig(command),
    'a.js': 'one\n',
    'b.js': 'two\n',
    'fail.js': FAIL,
    'fmt.js': FMT,
    ...files,
  });

const commitFile = (r: Repo, path: string, content: string) => {
  r.write(path, content);
  r.git('add', path);
  r.git('commit', '-q', '-m', path);
};

describe('staged --unstaged', () => {
  it.each(['--unstaged', '-u'])('%s runs on modified and untracked files only', (flag) => {
    const r = selectionRepo();
    r.write('a.js', 'staged\n');
    r.git('add', 'a.js');
    r.write('b.js', 'modified\n');
    r.write('new.js', 'untracked\n');

    expect(tiny(r, 'staged', flag).status).toBe(0);

    expect(r.read('a.js')).toBe('staged\n');
    expect(r.read('b.js')).toBe('MODIFIED\n');
    expect(r.read('new.js')).toBe('UNTRACKED\n');
    expect(r.git('diff', '--cached', '--name-only')).toBe('a.js\n');
    expect(r.git('show', ':b.js')).toBe('two\n');
  });

  it('restores the files and the index when a command fails', () => {
    const r = selectionRepo(['node fmt.js', 'node fail.js']);
    r.write('a.js', 'staged\n');
    r.git('add', 'a.js');
    r.write('a.js', 'staged then modified\n');
    const status = r.git('status', '--porcelain');

    expect(tiny(r, 'staged', '--unstaged').status).toBe(1);

    expect(r.read('a.js')).toBe('staged then modified\n');
    expect(r.git('show', ':a.js')).toBe('staged\n');
    expect(r.git('status', '--porcelain')).toBe(status);
    expect(existsSync(join(r.dir, '.git', 'tinyhooks.index'))).toBe(false);
  });

  it('recovers in a repository without tracked files', () => {
    const r = testRepo();
    r.write('.tinyhooks.json', selectionConfig('false'));
    r.write('new.js', 'untracked\n');

    const result = tiny(r, 'staged', '--unstaged');

    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain('kept these recovery files');
    expect(existsSync(join(r.dir, '.git', 'tinyhooks.index'))).toBe(false);
  });

  it('runs without creating an index in a fresh repository', () => {
    const r = testRepo(
      { '.tinyhooks.json': selectionConfig(), 'fmt.js': FMT, 'new.js': 'untracked\n' },
      { initialCommit: false },
    );
    const index = join(r.dir, '.git', 'index');
    expect(existsSync(index)).toBe(false);

    expect(tiny(r, 'staged', '--unstaged').status).toBe(0);

    expect(r.read('new.js')).toBe('UNTRACKED\n');
    expect(existsSync(index)).toBe(false);
  });

  it('removes an index created by a failed task in a fresh repository', () => {
    const r = testRepo(
      { '.tinyhooks.json': selectionConfig('git add new.js && false #'), 'new.js': 'untracked\n' },
      { initialCommit: false },
    );
    const result = tiny(r, 'staged', '--unstaged');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Restoring to original state because of errors');
    expect(r.read('new.js')).toBe('untracked\n');
    expect(existsSync(join(r.dir, '.git', 'index'))).toBe(false);
    expect(existsSync(join(r.dir, '.git', 'tinyhooks.index'))).toBe(false);
  });

  it('says so when there are no unstaged files', () => {
    const result = tiny(selectionRepo(), 'staged', '--unstaged');

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('- No unstaged files found.\n');
  });
});

describe('staged --diff', () => {
  it('runs on the files that differ between two refs and stages nothing', () => {
    const r = selectionRepo();
    r.git('switch', '-q', '-c', 'feature');
    commitFile(r, 'a.js', 'changed\n');

    expect(tiny(r, 'staged', '--diff', 'main', 'feature').status).toBe(0);

    expect(r.read('a.js')).toBe('CHANGED\n');
    expect(r.read('b.js')).toBe('two\n');
    expect(r.git('diff', '--cached', '--name-only')).toBe('');
  });

  it('accepts one range', () => {
    const r = selectionRepo();
    r.git('switch', '-q', '-c', 'feature');
    commitFile(r, 'b.js', 'changed\n');

    expect(tiny(r, 'staged', '--diff', 'main...HEAD').status).toBe(0);

    expect(r.read('a.js')).toBe('one\n');
    expect(r.read('b.js')).toBe('CHANGED\n');
  });

  it('compares the working tree with the index without a ref', () => {
    const r = selectionRepo();
    r.write('b.js', 'modified\n');
    r.write('new.js', 'untracked\n');

    expect(tiny(r, 'staged', '--diff').status).toBe(0);

    expect(r.read('b.js')).toBe('MODIFIED\n');
    expect(r.read('new.js')).toBe('untracked\n');
  });

  it('leaves out files that the working tree no longer has', () => {
    const r = selectionRepo();
    commitFile(r, 'gone.js', 'here\n');
    r.git('rm', '-q', 'gone.js');
    r.git('commit', '-q', '-m', 'remove');

    const result = tiny(r, 'staged', '--diff', 'HEAD~2', 'HEAD~1');

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('- No changed files found.\n');
  });

  it('fails for a ref that does not exist', () => {
    const result = tiny(selectionRepo(), 'staged', '--diff', 'nope');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('nope');
  });

  it.each([
    [['--diff', 'a', 'b', 'c'], 'Unused args: `c`'],
    [['--diff', '--unstaged'], 'Choose either --diff or --unstaged'],
    [['main'], 'Unused args: `main`'],
  ])('rejects %j', (args, message) => {
    const result = tiny(selectionRepo(), 'staged', ...args);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });
});

describe('staged --quiet', () => {
  it('hides the progress and the notices', () => {
    const r = selectionRepo();

    expect(tiny(r, 'staged', '--quiet').stderr).toBe('');

    r.write('a.js', 'uno\n');
    r.git('add', 'a.js');
    const result = tiny(r, 'staged', '--quiet');
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });

  it('still prints the failures', () => {
    const r = selectionRepo('node fail.js');
    r.write('a.js', 'uno\n');
    r.git('add', 'a.js');

    expect(tiny(r, 'staged', '--quiet').stderr).toContain('node fail.js');
  });
});
