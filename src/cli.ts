#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { installCommand } from "./commands/install.ts";
import { runCommand } from "./commands/run.ts";
import { stagedCommand } from "./commands/staged.ts";
import type { Command, Invocation, Option } from "./commands/types.ts";
import { uninstallCommand } from "./commands/uninstall.ts";
import { errorMessage } from "./lib/errors.ts";
import { log } from "./lib/log.ts";

const COMMANDS: Array<Command> = [installCommand, uninstallCommand, stagedCommand, runCommand];

const GLOBAL_OPTIONS: Array<Option> = [
  { description: "Path to a configuration file", name: "config", short: "c", value: "path" },
  { description: "Print the help", name: "help", short: "h" },
  { description: "Print the version", name: "version", short: "v" },
];

const ALL_OPTIONS = [...GLOBAL_OPTIONS, ...COMMANDS.flatMap(({ options = [] }) => options)];

const label = ({ name, short, value }: Option) =>
  `${short ? `-${short}, ` : ""}--${name}${value ? ` <${value}>` : ""}`;

function table(rows: Array<[string, string]>) {
  const width = Math.max(...rows.map(([left]) => left.length));
  return rows.map(([left, right]) => `  ${left.padEnd(width)}  ${right}`).join("\n");
}

const optionTable = (options: Array<Option>) =>
  table(options.map((option) => [label(option), option.description]));

const signature = ({ args, name }: Command) => (args ? `${name} ${args}` : name);

function help(command: Command | undefined) {
  if (!command) {
    return [
      "Usage: tinyhooks [command] [options]",
      `Commands:\n${table(COMMANDS.map((item) => [signature(item), item.description]))}`,
      `Options:\n${optionTable(GLOBAL_OPTIONS)}`,
      "Run `tinyhooks <command> --help` for the options of a command.",
    ].join("\n\n");
  }
  return [
    `Usage: tinyhooks ${signature(command)} [options]`,
    command.description,
    `Options:\n${optionTable([...(command.options ?? []), ...GLOBAL_OPTIONS])}`,
  ].join("\n\n");
}

function parse(argv: Array<string>) {
  const { positionals, tokens } = parseArgs({
    allowPositionals: true,
    args: argv,
    options: Object.fromEntries(
      ALL_OPTIONS.map(({ name, short, value }) => [
        name,
        { type: value ? ("string" as const) : ("boolean" as const), ...(short && { short }) },
      ]),
    ),
    // Check the tokens below, for messages that fit this CLI.
    strict: false,
    tokens: true,
  });

  const [name, ...args] = positionals;
  const command = COMMANDS.find((item) => item.name === name);
  if (name !== undefined && !command) {
    throw new Error(`Unknown command \`${name}\``);
  }

  const allowed = [...GLOBAL_OPTIONS, ...((command ?? installCommand).options ?? [])];
  const invocation: Invocation = { args, flags: new Set() };
  for (const token of tokens) {
    if (token.kind !== "option") {
      continue;
    }
    const option = allowed.find((item) => item.name === token.name);
    if (!option) {
      throw new Error(`Unknown option \`${token.rawName}\``);
    }
    if (option.value) {
      if (!token.value || (!token.inlineValue && token.value.startsWith("-"))) {
        throw new Error(`Option \`${label(option)}\` needs a value`);
      }
      invocation.config = token.value;
    } else if (token.value === undefined) {
      invocation.flags.add(option.name);
    } else {
      throw new Error(`Option \`${token.rawName}\` takes no value`);
    }
  }

  return { command, invocation };
}

function readVersion(): string {
  // The same relative path works for `src/cli.ts` and for the built `dist/cli.mjs`.
  const manifest: unknown = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  return typeof manifest === "object" && manifest !== null && "version" in manifest
    ? String(manifest.version)
    : "unknown";
}

async function main(argv: Array<string>) {
  const { command, invocation } = parse(argv);
  if (invocation.flags.has("help")) {
    log.print(help(command));
    return 0;
  }
  if (invocation.flags.has("version")) {
    log.print(readVersion());
    return 0;
  }
  return (command ?? installCommand).run(invocation);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  log.error(errorMessage(error));
  process.exitCode = 1;
}
