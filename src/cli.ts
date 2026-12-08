#!/usr/bin/env node
// The command line: arguments in, one function of `api.ts` run, the result printed and an
// exit code out.
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { parseArgs } from "node:util";

import { install, runHook, runStaged, uninstall } from "./api.ts";
import type { InstallResult } from "./api.ts";
import { EmptyCommitError } from "./backup.ts";
import { loadConfig, resolveSettings } from "./config.ts";
import { errorMessage } from "./exec.ts";
import { NotGitRepositoryError } from "./git.ts";
import { log } from "./progress.ts";
import { CommandError } from "./staged.ts";

const GLOBAL_OPTIONS = {
  config: { short: "c", type: "string" },
  help: { short: "h", type: "boolean" },
  version: { short: "v", type: "boolean" },
} as const;

const STAGED_OPTIONS = {
  "allow-empty": { type: "boolean" },
  bail: { type: "boolean" },
  diff: { type: "boolean" },
  "no-parallel": { type: "boolean" },
  "no-restage": { type: "boolean" },
  quiet: { type: "boolean" },
  unstaged: { short: "u", type: "boolean" },
} as const;

const GLOBAL_HELP = `  -c, --config <path>  Path to a configuration file
  -h, --help           Print the help
  -v, --version        Print the version`;

const HELP = {
  install: `Usage: tinyhooks install [options]

Write the configured git hooks

Options:
${GLOBAL_HELP}`,
  main: `Usage: tinyhooks [command] [options]

Commands:
  install             Write the configured git hooks (default)
  uninstall           Remove the hooks tinyhooks manages
  staged [ref] [ref]  Run the commands of the "staged" key
  run <hook>          Run one configured git hook now

Options:
${GLOBAL_HELP}

Run \`tinyhooks <command> --help\` for the options of a command.`,
  run: `Usage: tinyhooks run <hook> [options]

Run one configured git hook now

Options:
${GLOBAL_HELP}`,
  staged: `Usage: tinyhooks staged [ref] [ref] [options]

Run the commands of the "staged" key

Options:
  -u, --unstaged       Run on the files with unstaged changes
  --diff               Run on the files of \`git diff [ref] [ref]\`
  --allow-empty        Allow empty commits
  --bail               Stop after the first failing command
  --no-parallel        Run the patterns one after the other
  --no-restage         Leave the changes of the commands out of the commit
  --quiet              Hide the progress
${GLOBAL_HELP}`,
  uninstall: `Usage: tinyhooks uninstall [options]

Remove the hooks tinyhooks manages

Options:
${GLOBAL_HELP}`,
};

type Command = Exclude<keyof typeof HELP, "main">;

const isCommand = (name: string): name is Command => name !== "main" && Object.hasOwn(HELP, name);

type Flags = Partial<Record<keyof typeof STAGED_OPTIONS | "help" | "version", boolean>>;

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
  const options = name === "staged" ? { ...GLOBAL_OPTIONS, ...STAGED_OPTIONS } : GLOBAL_OPTIONS;
  const { positionals, values } = parseArgs({ allowPositionals: true, args, options });
  const flags: Flags = values;
  return { args: positionals.slice(1), command: name, flags, values };
}

function rejectExtra(args: Array<string>) {
  if (args.length > 0) {
    throw new Error(`Unused args: \`${args.join(" ")}\``);
  }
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
    log.info("No hooks to install.");
  }
}

async function installCommand(config: string | undefined) {
  if (process.env.TINYHOOKS === "0") {
    log.info("Skipped install because TINYHOOKS=0.");
    return 0;
  }
  try {
    reportInstall(await install({ config }));
  } catch (error) {
    if (!(error instanceof NotGitRepositoryError)) {
      throw error;
    }
    log.warn(`${error.message}. Hooks were not installed.`);
  }
  return 0;
}

async function uninstallCommand() {
  const { removed } = await uninstall();
  for (const name of removed) {
    log.success(`Removed ${name}`);
  }
  if (removed.length === 0) {
    log.info("No tinyhooks hooks found.");
  }
  return 0;
}

function runCommand([hook, ...rest]: Array<string>, config: string | undefined) {
  if (hook === undefined) {
    throw new Error("Missing required argument <hook> of `run`.");
  }
  rejectExtra(rest);
  return runHook(hook, { config });
}

/** Print what went wrong in a staged run. */
function reportFailure(error: unknown) {
  const causes: Array<unknown> = error instanceof AggregateError ? error.errors : [error];
  for (const cause of causes) {
    if (cause instanceof CommandError) {
      log.failures(cause.failures);
    } else if (cause instanceof EmptyCommitError) {
      log.error(`${cause.message} Use --allow-empty to allow it.`);
    } else {
      log.error(errorMessage(cause));
    }
  }
}

async function stagedCommand({ args, flags, values }: ReturnType<typeof parse>) {
  const diff = flags.diff ? args : undefined;
  rejectExtra(diff ? args.slice(2) : args);
  if (diff && flags.unstaged) {
    throw new Error("Choose either --diff or --unstaged, not both.");
  }

  const loaded = await loadConfig(process.cwd(), { file: values.config });
  // A switch that is off leaves the setting to `options` in the configuration.
  const settings = resolveSettings(loaded.options, {
    allowEmpty: flags["allow-empty"],
    bail: flags.bail,
    parallel: flags["no-parallel"] ? false : undefined,
    restage: flags["no-restage"] ? false : undefined,
  });
  // Ctrl+C reaches the commands too. Stay alive to restore the files after they stop.
  process.on("SIGINT", () => {});
  try {
    const { files, label, matched } = await runStaged({
      ...settings,
      config: loaded.staged,
      diff,
      onProgress: flags.quiet ? undefined : log.progress,
      unstaged: flags.unstaged,
    });
    if (!matched && !flags.quiet) {
      log.info(files === 0 ? `No ${label} files found.` : "No files match any configured task.");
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
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  return typeof manifest === "object" && manifest !== null && "version" in manifest
    ? String(manifest.version)
    : "unknown";
}

async function main(argv: Array<string>): Promise<number> {
  const parsed = parse(argv);
  const { args, command = "install", values } = parsed;
  if (values.help) {
    log.print(HELP[parsed.command ?? "main"]);
    return 0;
  }
  if (values.version) {
    log.print(readVersion());
    return 0;
  }
  const config = typeof values.config === "string" ? values.config : undefined;
  switch (command) {
    case "run": {
      return runCommand(args, config);
    }
    case "staged": {
      return stagedCommand(parsed);
    }
    case "uninstall": {
      rejectExtra(args);
      return uninstallCommand();
    }
    case "install": {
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
