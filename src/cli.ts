#!/usr/bin/env node
// The command line: arguments in, one function of `api.ts` run, the result printed and an
// exit code out.
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { parseArgs } from 'node:util';

import { init, install, runHook, runStaged, uninstall } from './api.ts';
import type { InstallResult } from './api.ts';
import { loadConfig } from './config.ts';
import { errorCode, errorMessage } from './exec.ts';
import { log } from './output.ts';
import { isCommandError } from './staged.ts';

const COMMON_OPTIONS = {
  help: { short: 'h', type: 'boolean' },
  version: { short: 'v', type: 'boolean' },
} as const;

const GLOBAL_OPTIONS = { ...COMMON_OPTIONS, config: { short: 'c', type: 'string' } } as const;

const STAGED_OPTIONS = {
  'allow-empty': { type: 'boolean' },
  bail: { type: 'boolean' },
  diff: { type: 'boolean' },
  'no-parallel': { type: 'boolean' },
  'no-restage': { type: 'boolean' },
  quiet: { type: 'boolean' },
  unstaged: { short: 'u', type: 'boolean' },
} as const;

const CONFIG_HELP = '  -c, --config <path>  Path to a configuration file\n';
const help = (
  usage: string,
  summary: string,
  options = CONFIG_HELP,
) => `Usage: tinyhooks ${usage} [options]

${summary}

Options:
${options}  -h, --help           Print the help
  -v, --version        Print the version`;

const HELP = {
  init: help('init', 'Create a starter configuration and set up the prepare script', ''),
  install: help('install', 'Write the configured git hooks'),
  main: `${help(
    '[command]',
    `Commands:
  install             Write the configured git hooks (default)
  init                Create a starter configuration and set up the prepare script
  uninstall           Remove the hooks tinyhooks manages
  staged [ref] [ref]  Run the commands of the "staged" key
  run <hook>          Run one configured git hook now`,
  )}

Run \`tinyhooks <command> --help\` for the options of a command.`,
  run: help('run <hook>', 'Run one configured git hook now'),
  staged: help(
    'staged [ref] [ref]',
    'Run the commands of the "staged" key',
    `  -u, --unstaged       Run on the files with unstaged changes
  --diff               Run on the files of \`git diff [ref] [ref]\`
  --allow-empty        Allow empty commits
  --bail               Stop after the first failing command
  --no-parallel        Run the patterns one after the other
  --no-restage         Leave the changes of the commands out of the commit
  --quiet              Hide the progress
${CONFIG_HELP}`,
  ),
  uninstall: help('uninstall', 'Remove the hooks tinyhooks manages'),
};

type Command = Exclude<keyof typeof HELP, 'main'>;

const isCommand = (name: string): name is Command => name !== 'main' && Object.hasOwn(HELP, name);

type Flags = Partial<Record<keyof typeof STAGED_OPTIONS | 'help' | 'version', boolean>>;

function parse(args: Array<string>) {
  // The first pass only finds the command, which decides the options of the second.
  const [name] = parseArgs({
    args,
    options: GLOBAL_OPTIONS,
    strict: false,
  }).positionals;
  if (name !== undefined && !isCommand(name)) {
    throw new Error(`Unknown command \`${name}\``);
  }
  const options = name === 'staged' ? { ...GLOBAL_OPTIONS, ...STAGED_OPTIONS } : GLOBAL_OPTIONS;
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    args,
    options: name === 'init' ? COMMON_OPTIONS : options,
  });
  const flags: Flags = values;
  const config =
    'config' in values && typeof values.config === 'string' ? values.config : undefined;
  return { args: positionals.slice(1), command: name, config, flags };
}

function rejectExtra(args: Array<string>) {
  if (args.length > 0) {
    throw new Error(`Unused args: \`${args.join(' ')}\``);
  }
}

async function initCommand() {
  const { configCreated, prepareUpdated } = await init();
  if (configCreated) {
    log.success('Added a tinyhooks configuration to package.json.');
  }
  if (prepareUpdated) {
    log.success('Added tinyhooks to scripts.prepare in package.json.');
  }
  if (!configCreated && !prepareUpdated) {
    log.info('tinyhooks is already initialized.');
  }
  return 0;
}

function reportInstall({
  external,
  foreignHooksDir,
  hooksDir,
  installed,
  removed,
  skipped,
}: InstallResult) {
  if (external && !foreignHooksDir) {
    log.info(
      `core.hooksPath is set: hooks go to ${relative(process.cwd(), hooksDir)} instead of .git/hooks.`,
    );
  }
  if (foreignHooksDir) {
    log.warn(
      `core.hooksPath points outside .git: ${hooksDir}. Another hooks manager, such as husky, can use the same directory. To write hooks to .git/hooks again, run: git config --unset core.hooksPath`,
    );
  }
  for (const name of installed) {
    log.success(`Installed ${name}`);
  }
  for (const name of removed) {
    log.success(`Removed ${name} (no longer configured)`);
  }
  for (const name of skipped) {
    log.warn(`Skipped ${name} because tinyhooks did not write the existing hook`);
  }
  if (installed.length === 0 && removed.length === 0 && skipped.length === 0) {
    log.info('No hooks to install.');
  }
}

async function installCommand(config: string | undefined) {
  if (process.env.TINYHOOKS === '0') {
    log.info('Skipped install because TINYHOOKS=0.');
    return 0;
  }
  try {
    reportInstall(await install({ config }));
  } catch (error) {
    if (errorCode(error) !== 'ENOTGIT') {
      throw error;
    }
    log.warn(`${errorMessage(error)}. Hooks were not installed.`);
  }
  return 0;
}

async function uninstallCommand() {
  const { removed } = await uninstall();
  for (const name of removed) {
    log.success(`Removed ${name}`);
  }
  if (removed.length === 0) {
    log.info('No tinyhooks hooks found.');
  }
  return 0;
}

function runCommand([hook, ...rest]: Array<string>, config: string | undefined) {
  if (hook === undefined) {
    throw new Error('Missing required argument <hook> of `run`.');
  }
  rejectExtra(rest);
  return runHook(hook, { config });
}

/** Print what went wrong in a staged run. */
function reportFailure(error: unknown) {
  const causes: Array<unknown> = error instanceof AggregateError ? error.errors : [error];
  for (const cause of causes) {
    if (isCommandError(cause)) {
      log.failures(cause.failures);
    } else if (errorCode(cause) === 'EEMPTYCOMMIT') {
      log.error(`${errorMessage(cause)} Use --allow-empty to allow it.`);
    } else {
      log.error(errorMessage(cause));
    }
  }
}

async function stagedCommand({ args, config, flags }: ReturnType<typeof parse>) {
  const diff = flags.diff ? args : undefined;
  rejectExtra(diff ? args.slice(2) : args);
  const { options, staged } = await loadConfig(process.cwd(), { file: config });
  const settings = {
    allowEmpty: flags['allow-empty'] ?? options.allowEmpty,
    bail: flags.bail ?? options.bail,
    parallel: flags['no-parallel'] ? false : options.parallel,
    restage: flags['no-restage'] ? false : options.restage,
  };
  // Ctrl+C reaches the commands too. Stay alive to restore the files after they stop.
  process.on('SIGINT', () => {});
  try {
    const { files, label, matched } = await runStaged({
      ...settings,
      config: staged,
      diff,
      onProgress: flags.quiet ? undefined : log.progress,
      unstaged: flags.unstaged,
    });
    if (!matched && !flags.quiet) {
      log.info(files === 0 ? `No ${label} files found.` : 'No files match any configured task.');
    }
  } catch (error) {
    reportFailure(error);
    return 1;
  }
  return 0;
}

function readVersion(): string {
  // The same relative path works for `src/cli.ts` and for the built `dist/cli.mjs`.
  const manifest: unknown = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  return typeof manifest === 'object' && manifest !== null && 'version' in manifest
    ? String(manifest.version)
    : 'unknown';
}

async function main(argv: Array<string>): Promise<number> {
  const parsed = parse(argv);
  const { args, command = 'install', config, flags } = parsed;
  if (flags.help) {
    log.print(HELP[parsed.command ?? 'main']);
    return 0;
  }
  if (flags.version) {
    log.print(readVersion());
    return 0;
  }
  switch (command) {
    case 'init': {
      rejectExtra(args);
      return initCommand();
    }
    case 'run': {
      return runCommand(args, config);
    }
    case 'staged': {
      return stagedCommand(parsed);
    }
    case 'uninstall': {
      rejectExtra(args);
      return uninstallCommand();
    }
    case 'install': {
      rejectExtra(args);
      return installCommand(config);
    }
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  log.error(errorMessage(error));
  process.exitCode = 1;
}
