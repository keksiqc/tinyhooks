// The configuration: where it is, what it may hold, and the settings it gives.
import { access, readFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";

import { errorCode, errorMessage } from "./exec.ts";
import { globToRegex } from "./glob.ts";

/** Hook names from githooks(5). */
export const VALID_HOOKS = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "reference-transaction",
  "pre-auto-gc",
  "post-rewrite",
  "sendemail-validate",
  "fsmonitor-watchman",
  "post-index-change",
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

export const STAGED_OPTIONS: Record<
  keyof StagedSettings,
  { default: boolean; description: string }
> = {
  allowEmpty: {
    default: false,
    description: "Allow a commit that becomes empty after running staged tasks.",
  },
  bail: {
    default: false,
    description: "Stop running staged tasks after the first command fails.",
  },
  parallel: {
    default: true,
    description: "Run tasks for different staged patterns concurrently.",
  },
  restage: {
    default: true,
    description: "Stage the changes made by staged tasks.",
  },
};

const NON_BLANK = /\S/u;
export const MIN_COMMANDS = 1;

export const isNonBlankString = (value: Json): value is string =>
  typeof value === "string" && NON_BLANK.test(value);

const command = { pattern: NON_BLANK.source, type: "string" };
const commandList = { $ref: "#/$defs/commandList" };

const optionProperties: Record<string, { description: string; type: string }> = Object.fromEntries(
  Object.entries(STAGED_OPTIONS).map(([name, option]) => [
    name,
    { description: option.description, type: typeof option.default },
  ]),
);

interface ConfigShape {
  $defs: object;
  additionalProperties: boolean;
  properties: {
    $schema: object;
    hooks: object;
    options: {
      additionalProperties: boolean;
      properties: Record<string, { anyOf?: Array<object>; description: string; type?: string }>;
      type: string;
    };
    staged: object;
  };
  type: string;
}

/** Configuration shape shared by runtime validation and editor schema generation. */
export const CONFIG_SHAPE: ConfigShape = {
  $defs: {
    commandList: {
      anyOf: [command, { items: command, minItems: MIN_COMMANDS, type: "array" }],
    },
  },
  additionalProperties: false,
  properties: {
    $schema: { ...command, description: "Schema path or URL for editor validation." },
    hooks: {
      additionalProperties: false,
      description: "Commands to run for each Git hook.",
      properties: Object.fromEntries(VALID_HOOKS.map((name) => [name, commandList])),
      type: "object",
    },
    options: {
      additionalProperties: false,
      properties: {
        ...optionProperties,
        preserveUnused: {
          anyOf: [{ type: "boolean" }, { items: { enum: VALID_HOOKS }, type: "array" }],
          description: "Keep all unused managed hooks, or keep the listed hooks.",
        },
      },
      type: "object",
    },
    staged: {
      additionalProperties: commandList,
      description:
        "Commands to run on staged files matching each glob. tinyhooks checks glob syntax when loading the configuration.",
      minProperties: 1,
      propertyNames: { minLength: 1 },
      type: "object",
    },
  },
  type: "object",
};

/** A configuration as `loadConfig` returns it. */
export interface Config {
  hooks: Partial<Record<HookName, Commands>>;
  options: Partial<StagedSettings>;
  preserveUnused: boolean | Array<HookName>;
  staged?: Record<string, Commands>;
}

/** The JSON a user writes. */
interface RawConfig {
  $schema?: string;
  hooks?: Config["hooks"];
  options?: Partial<StagedSettings> & { preserveUnused?: Config["preserveUnused"] };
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

interface Report {
  problems: Array<string>;
  unknownHook: boolean;
}

export const isHookName = (name: string): name is HookName =>
  VALID_HOOKS.some((hook) => hook === name);

export const formatValidHooks = (): string => `Valid hooks: ${VALID_HOOKS.join(", ")}`;

const CONFIG_NAME = "tinyhooks";
const PACKAGE_FILE = "package.json";
const CONFIG_FILES = [
  PACKAGE_FILE,
  ".tinyhooks.json",
  ".tinyhooks.config.json",
  "tinyhooks.json",
  "tinyhooks.config.json",
  ".config/tinyhooks.json",
];

/**
 * The value of every setting. Each layer, from the first to the last, overrides the one before
 * it, and the defaults come first. A layer skips a setting that is `undefined`.
 */
export function resolveSettings(
  ...layers: Array<Partial<StagedSettings> | undefined>
): StagedSettings {
  const pick = (name: keyof StagedSettings) =>
    layers.findLast((layer) => layer?.[name] !== undefined)?.[name] ?? STAGED_OPTIONS[name].default;
  return {
    allowEmpty: pick("allowEmpty"),
    bail: pick("bail"),
    parallel: pick("parallel"),
    restage: pick("restage"),
  };
}

/** A hook or `staged` entry holds one command or a list of commands. This gives the list. */
export const toCommandList = (command: Commands): Array<string> =>
  Array.isArray(command) ? command : [command];

const isObject = (value: Json): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// `JSON.parse` returns nothing but JSON values.
const isJsonValue = (value: unknown): value is Json => value !== undefined;

async function readJson(path: string): Promise<Json> {
  const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
  return isJsonValue(parsed) ? parsed : null;
}

async function readConfigFile(
  absolutePath: string,
  displayName: string,
  { required = false } = {},
): Promise<Source | undefined> {
  const isJson = extname(absolutePath).toLowerCase() === ".json";
  let raw: Json = null;
  try {
    // Check unsupported paths for existence without reading them.
    if (isJson) {
      raw = await readJson(absolutePath);
    } else {
      await access(absolutePath);
    }
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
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
    // Probe first so read failures on confirmed candidates reach the caller.
    try {
      await access(absolutePath);
    } catch {
      continue;
    }
    const source = await readConfigFile(absolutePath, filename);
    if (source) {
      found.push(source);
    }
  }

  if (found.length > 1) {
    const names = found.map(({ displayName }) => displayName).join(", ");
    throw new Error(
      `Found more than one tinyhooks configuration: ${names}. Keep one and delete the others.`,
    );
  }
  return found[0];
}

function validateHookName(name: string, path: string, report: Report): boolean {
  if (isHookName(name)) {
    return true;
  }
  report.problems.push(`${path}: unknown git hook ${JSON.stringify(name)}`);
  report.unknownHook = true;
  return false;
}

function validateCommands(value: Json, path: string, report: Report): void {
  if (isNonBlankString(value)) {
    return;
  }
  if (!Array.isArray(value) || value.length < MIN_COMMANDS) {
    report.problems.push(`${path}: must be a command or a non-empty list of commands`);
    return;
  }
  for (const [index, command] of value.entries()) {
    if (!isNonBlankString(command)) {
      report.problems.push(`${path}[${index}]: must be a non-blank command string`);
    }
  }
}

function validateStaged(staged: JsonObject, report: Report): void {
  const entries = Object.entries(staged);
  if (entries.length === 0) {
    report.problems.push("staged: must have at least one pattern");
  }
  for (const [pattern, task] of entries) {
    const path = `staged[${JSON.stringify(pattern)}]`;
    validateCommands(task, path, report);
    if (pattern === "") {
      report.problems.push(`${path}: glob pattern must not be empty`);
      continue;
    }
    try {
      globToRegex(pattern);
    } catch (error) {
      report.problems.push(`${path}: ${errorMessage(error)}`);
    }
  }
}

function validateHooks(hooks: JsonObject, report: Report): void {
  for (const [name, value] of Object.entries(hooks)) {
    const path = `hooks.${name}`;
    if (validateHookName(name, path, report)) {
      validateCommands(value, path, report);
    }
  }
}

function validatePreserveUnused(value: Json, report: Report): void {
  if (typeof value === "boolean") {
    return;
  }
  if (!Array.isArray(value)) {
    report.problems.push("options.preserveUnused: must be true, false or a list of hook names");
    return;
  }
  for (const [index, hook] of value.entries()) {
    const path = `options.preserveUnused[${index}]`;
    if (typeof hook === "string") {
      validateHookName(hook, path, report);
    } else {
      report.problems.push(`${path}: must be a git hook name string`);
    }
  }
}

function validateOptions(options: JsonObject, report: Report): void {
  const { properties } = CONFIG_SHAPE.properties.options;
  for (const [name, value] of Object.entries(options)) {
    if (name === "preserveUnused") {
      validatePreserveUnused(value, report);
    } else if (!Object.hasOwn(STAGED_OPTIONS, name)) {
      const expected = Object.keys(properties).join(", ");
      report.problems.push(`options.${name}: unknown option (expected ${expected})`);
    } else if (typeof value !== "boolean") {
      report.problems.push(`options.${name}: must be true or false`);
    }
  }
}

const SECTION_VALIDATORS = {
  hooks: validateHooks,
  options: validateOptions,
  staged: validateStaged,
};

const isSection = (key: string): key is keyof typeof SECTION_VALIDATORS =>
  Object.hasOwn(SECTION_VALIDATORS, key);

/** Whether `raw` is a valid configuration. Every problem goes to `report`. */
function isValidConfig(raw: Json, report: Report): raw is Json & RawConfig {
  if (!isObject(raw)) {
    report.problems.push("configuration must be an object");
    return false;
  }

  for (const [key, value] of Object.entries(raw)) {
    if (key === "$schema") {
      if (!isNonBlankString(value)) {
        report.problems.push("$schema: must be a non-blank string");
      }
    } else if (!isSection(key)) {
      const expected = `${Object.keys(SECTION_VALIDATORS).join(", ")} or $schema`;
      report.problems.push(
        isHookName(key)
          ? `${key}: move this hook to "hooks.${key}"`
          : `${key}: unknown key (expected ${expected})`,
      );
    } else if (isObject(value)) {
      SECTION_VALIDATORS[key](value, report);
    } else {
      const expected =
        key === "staged" ? "an object mapping glob patterns to commands" : "an object";
      report.problems.push(`${key}: must be ${expected}`);
    }
  }

  if (report.unknownHook) {
    report.problems.push(formatValidHooks());
  }
  return report.problems.length === 0;
}

function parseConfig({ displayName, raw }: Source): Config {
  const report: Report = { problems: [], unknownHook: false };
  if (!isValidConfig(raw, report)) {
    const lines = report.problems.map((problem) => `  ${problem}`);
    throw new Error([`Invalid tinyhooks configuration in ${displayName}:`, ...lines].join("\n"));
  }

  const { hooks = {}, options = {}, staged } = raw;
  const { preserveUnused = false, ...settings } = options;
  return { hooks, options: settings, preserveUnused, staged };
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
