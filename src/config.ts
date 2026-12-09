// The configuration: where it is, what it may hold, and the settings it gives.
import { access, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';

import { errorCode, errorMessage } from './exec.ts';
import { globToRegex } from './glob.ts';

/** Hook names from githooks(5). */
export const VALID_HOOKS = [
  'applypatch-msg',
  'pre-applypatch',
  'post-applypatch',
  'pre-commit',
  'pre-merge-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'pre-rebase',
  'post-checkout',
  'post-merge',
  'pre-push',
  'reference-transaction',
  'pre-auto-gc',
  'post-rewrite',
  'sendemail-validate',
  'fsmonitor-watchman',
  'post-index-change',
] as const;

export type HookName = (typeof VALID_HOOKS)[number];

/** One command, or a list of commands that run one after the other. */
export type Commands = string | Array<string>;

/** The settings of the `staged` step. */
export interface StagedSettings {
  allowEmpty: boolean;
  bail: boolean;
  parallel: boolean;
  restage: boolean;
}

const DEFAULT_SETTINGS: StagedSettings = {
  allowEmpty: false,
  bail: false,
  parallel: true,
  restage: true,
};

/** A configuration as `loadConfig` returns it. */
export interface Config {
  hooks: Partial<Record<HookName, Commands>>;
  options: Partial<StagedSettings>;
  preserveUnused: boolean | Array<HookName>;
  staged?: Record<string, Commands>;
}

/** The JSON a user writes. `schema.json` describes the same shape for editors. */
interface RawConfig {
  $schema?: string;
  hooks?: Config['hooks'];
  options?: Partial<StagedSettings> & { preserveUnused?: Config['preserveUnused'] };
  staged?: Record<string, Commands>;
}

type Json = boolean | number | string | null | Array<Json> | JsonObject;
interface JsonObject {
  [key: string]: Json;
}

interface Source {
  displayName: string;
  raw: Json;
}

const CONFIG_NAME = 'tinyhooks';
const PACKAGE_FILE = 'package.json';
const CONFIG_FILES = [
  PACKAGE_FILE,
  '.tinyhooks.json',
  '.tinyhooks.config.json',
  'tinyhooks.json',
  'tinyhooks.config.json',
  '.config/tinyhooks.json',
];

export const isHookName = (name: string): name is HookName =>
  VALID_HOOKS.some((hook) => hook === name);

export const formatValidHooks = (): string => `Valid hooks: ${VALID_HOOKS.join(', ')}`;

/** A hook or `staged` entry holds one command or a list of commands. This gives the list. */
export const toCommandList = (command: Commands): Array<string> =>
  Array.isArray(command) ? command : [command];

/**
 * The value of every setting. Each layer, from the first to the last, overrides the one before
 * it, and the defaults come first. A layer skips a setting that is `undefined`.
 */
export function resolveSettings(
  ...layers: Array<Partial<StagedSettings> | undefined>
): StagedSettings {
  const pick = (name: keyof StagedSettings) =>
    layers.findLast((layer) => layer?.[name] !== undefined)?.[name] ?? DEFAULT_SETTINGS[name];
  return {
    allowEmpty: pick('allowEmpty'),
    bail: pick('bail'),
    parallel: pick('parallel'),
    restage: pick('restage'),
  };
}

const isObject = (value: Json): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isText = (value: Json): value is string => typeof value === 'string' && /\S/u.test(value);

// Each `*Problems` function lists what is wrong with one part, and nothing when it is valid.

function commandProblems(value: Json, path: string): Array<string> {
  if (isText(value)) {
    return [];
  }
  if (!Array.isArray(value) || value.length === 0) {
    return [`${path}: must be a command or a non-empty list of commands`];
  }
  return value.flatMap((command, index) =>
    isText(command) ? [] : [`${path}[${index}]: must be a non-blank command string`],
  );
}

const unknownHook = (name: string, path: string) =>
  `${path}: unknown git hook ${JSON.stringify(name)}`;

function preserveUnusedProblems(value: Json): Array<string> {
  if (typeof value === 'boolean') {
    return [];
  }
  if (!Array.isArray(value)) {
    return ['options.preserveUnused: must be true, false or a list of hook names'];
  }
  return value.flatMap((hook, index) => {
    const path = `options.preserveUnused[${index}]`;
    if (typeof hook !== 'string') {
      return [`${path}: must be a git hook name string`];
    }
    return isHookName(hook) ? [] : [unknownHook(hook, path)];
  });
}

function optionProblems(name: string, value: Json): Array<string> {
  if (name === 'preserveUnused') {
    return preserveUnusedProblems(value);
  }
  if (!Object.hasOwn(DEFAULT_SETTINGS, name)) {
    const expected = [...Object.keys(DEFAULT_SETTINGS), 'preserveUnused'].join(', ');
    return [`options.${name}: unknown option (expected ${expected})`];
  }
  return typeof value === 'boolean' ? [] : [`options.${name}: must be true or false`];
}

function patternProblems(pattern: string, commands: Json): Array<string> {
  const path = `staged[${JSON.stringify(pattern)}]`;
  const problems = commandProblems(commands, path);
  if (pattern === '') {
    return [...problems, `${path}: glob pattern must not be empty`];
  }
  try {
    globToRegex(pattern);
  } catch (error) {
    problems.push(`${path}: ${errorMessage(error)}`);
  }
  return problems;
}

function sectionProblems(key: string, value: Json): Array<string> {
  if (key === '$schema') {
    return isText(value) ? [] : ['$schema: must be a non-blank string'];
  }
  if (isHookName(key)) {
    return [`${key}: move this hook to "hooks.${key}"`];
  }
  if (key !== 'hooks' && key !== 'options' && key !== 'staged') {
    return [`${key}: unknown key (expected hooks, options, staged or $schema)`];
  }
  if (!isObject(value)) {
    const expected = key === 'staged' ? 'an object mapping glob patterns to commands' : 'an object';
    return [`${key}: must be ${expected}`];
  }

  const entries = Object.entries(value);
  if (key === 'hooks') {
    return entries.flatMap(([name, command]) =>
      isHookName(name)
        ? commandProblems(command, `hooks.${name}`)
        : [unknownHook(name, `hooks.${name}`)],
    );
  }
  if (key === 'options') {
    return entries.flatMap(([name, option]) => optionProblems(name, option));
  }
  return entries.length === 0
    ? ['staged: must have at least one pattern']
    : entries.flatMap(([pattern, commands]) => patternProblems(pattern, commands));
}

function configProblems(raw: Json): Array<string> {
  if (!isObject(raw)) {
    return ['configuration must be an object'];
  }
  const problems = Object.entries(raw).flatMap(([key, value]) => sectionProblems(key, value));
  if (problems.some((problem) => problem.includes(': unknown git hook '))) {
    problems.push(formatValidHooks());
  }
  return problems;
}

function assertConfig(raw: Json, displayName: string): asserts raw is Json & RawConfig {
  const problems = configProblems(raw);
  if (problems.length > 0) {
    const lines = problems.map((problem) => `  ${problem}`);
    throw new Error([`Invalid tinyhooks configuration in ${displayName}:`, ...lines].join('\n'));
  }
}

function parseConfig({ displayName, raw }: Source): Config {
  assertConfig(raw, displayName);
  const { hooks = {}, options = {}, staged } = raw;
  const { preserveUnused = false, ...settings } = options;
  return { hooks, options: settings, preserveUnused, staged };
}

// `JSON.parse` returns nothing but JSON values.
const isJsonValue = (value: unknown): value is Json => value !== undefined;

function parseJson(contents: string): Json {
  const parsed: unknown = JSON.parse(contents);
  return isJsonValue(parsed) ? parsed : null;
}

async function readConfigFile(
  absolutePath: string,
  displayName: string,
  { required = false } = {},
): Promise<Source | undefined> {
  const isJson = extname(absolutePath).toLowerCase() === '.json';
  let raw: Json = null;
  try {
    // Check unsupported paths for existence without reading them.
    if (isJson) {
      raw = parseJson(await readFile(absolutePath, 'utf8'));
    } else {
      await access(absolutePath);
    }
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      if (required) {
        throw new Error(`Configuration file ${displayName} not found.`, { cause: error });
      }
      return;
    }
    throw new Error(`Failed to read ${absolutePath}: ${errorMessage(error)}`, { cause: error });
  }

  if (!isJson) {
    throw new Error(`${displayName}: tinyhooks reads only JSON configuration files.`);
  }
  if (basename(absolutePath) === PACKAGE_FILE) {
    if (!isObject(raw)) {
      throw new Error(`${absolutePath}: ${PACKAGE_FILE} must contain an object.`);
    }
    if (!Object.hasOwn(raw, CONFIG_NAME)) {
      if (required) {
        throw new Error(`${displayName} has no "${CONFIG_NAME}" key.`);
      }
      return;
    }
    raw = raw[CONFIG_NAME] ?? null;
  }

  return { displayName, raw };
}

/** Find the config in `cwd`. More than one place is an error. */
async function findConfig(cwd: string): Promise<Source | undefined> {
  const dir = resolve(cwd);
  const found: Array<Source> = [];
  for (const filename of CONFIG_FILES) {
    const absolutePath = join(dir, filename);
    const source = await readConfigFile(absolutePath, filename);
    if (source) {
      found.push(source);
    }
  }

  if (found.length > 1) {
    const names = found.map(({ displayName }) => displayName).join(', ');
    throw new Error(
      `Found more than one tinyhooks configuration: ${names}. Keep one and delete the others.`,
    );
  }
  return found[0];
}

async function writeManifest(path: string, manifest: JsonObject, original: string) {
  const indent = /^([ \t]+)"/mu.exec(original)?.[1] ?? '  ';
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  const contents = `${JSON.stringify(manifest, null, indent).replaceAll('\n', newline)}${newline}`;
  const { mode } = await stat(path);
  const temporaryDir = await mkdtemp(join(dirname(path), '.tinyhooks-'));
  try {
    const temporaryPath = join(temporaryDir, PACKAGE_FILE);
    await writeFile(temporaryPath, contents, { mode });
    await rename(temporaryPath, path);
  } finally {
    await rm(temporaryDir, { force: true, recursive: true });
  }
}

/** Add a starter config and the prepare command to an existing project's package.json. */
export async function initializeConfig(
  cwd = process.cwd(),
): Promise<{ configCreated: boolean; prepareUpdated: boolean }> {
  const path = await realpath(resolve(cwd, PACKAGE_FILE));
  const original = await readFile(path, 'utf8');
  const manifest = parseJson(original);
  if (!isObject(manifest)) {
    throw new Error(`${PACKAGE_FILE} must contain an object.`);
  }
  const scripts = manifest.scripts === undefined ? {} : manifest.scripts;
  if (!isObject(scripts)) {
    throw new Error(`${PACKAGE_FILE} scripts must be an object.`);
  }
  if (scripts.prepare !== undefined && typeof scripts.prepare !== 'string') {
    throw new Error(`${PACKAGE_FILE} scripts.prepare must be a string.`);
  }

  const configCreated = (await findConfig(cwd)) === undefined;
  const prepare = scripts.prepare?.trim() ?? '';
  const prepareUpdated =
    !/^tinyhooks(?:\s+install)?(?:\s*&&|$)|&&\s*tinyhooks(?:\s+install)?$/u.test(prepare);
  if (configCreated) {
    manifest[CONFIG_NAME] = { hooks: {} } satisfies RawConfig;
  }
  if (prepareUpdated) {
    scripts.prepare = prepare ? `tinyhooks && ${scripts.prepare}` : 'tinyhooks';
    manifest.scripts = scripts;
  }
  if (configCreated || prepareUpdated) {
    await writeManifest(path, manifest, original);
  }
  return { configCreated, prepareUpdated };
}

/**
 * Load the config from `cwd` (no upward search) or from `file`, relative to `cwd`. A missing
 * config is an empty one. An invalid config, or a named file that is missing, rejects.
 * `hooks` holds each hook as written, a command or a list of commands. `staged` is the
 * top-level `staged` key, or undefined.
 */
export async function loadConfig(
  cwd: string = process.cwd(),
  { file }: { file?: string } = {},
): Promise<Config> {
  const source = file
    ? await readConfigFile(resolve(cwd, file), file, { required: true })
    : await findConfig(cwd);
  return source ? parseConfig(source) : { hooks: {}, options: {}, preserveUnused: false };
}
