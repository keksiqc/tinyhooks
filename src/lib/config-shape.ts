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

export const isNonBlankString = (value: unknown): value is string =>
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
