import { EmptyCommitError } from "../lib/backup.ts";
import type { Commands, StagedSettings } from "../lib/config-shape.ts";
import { loadConfig, resolveSettings } from "../lib/config.ts";
import { errorMessage } from "../lib/errors.ts";
import { log } from "../lib/log.ts";
import type { Stream } from "../lib/log.ts";
import { runStagedTasks } from "../lib/staged.ts";
import type { FileSelection } from "../lib/staged.ts";
import { CommandError } from "../lib/tasks.ts";
import type { Command } from "./types.ts";

const ALLOW_EMPTY_FLAG = "--allow-empty";
const MAX_REFS = 2;

export interface RunStagedOptions extends FileSelection, Partial<StagedSettings> {
  config?: Record<string, Commands>;
  cwd?: string;
  /** Hide the progress. */
  quiet?: boolean;
  stream?: Stream;
}

const advise = (error: unknown) =>
  error instanceof EmptyCommitError
    ? new Error(`${error.message} Use ${ALLOW_EMPTY_FLAG} to allow it.`, { cause: error })
    : error;

function report(error: unknown, stream: Stream) {
  if (error instanceof CommandError) {
    log.failures(error.failures, stream);
  } else {
    log.error(errorMessage(error), stream);
  }
}

/**
 * Run the commands of `config` (glob pattern to command or list of commands) on the staged
 * files below `cwd`, or on the files that `unstaged` or `diff` select. Failures go to `stream`
 * and are rethrown, as an `AggregateError` when several steps failed.
 */
export async function runStaged({
  config,
  cwd = process.cwd(),
  diff,
  quiet = false,
  stream = process.stderr,
  unstaged,
  ...settings
}: RunStagedOptions = {}): Promise<void> {
  try {
    await runStagedTasks({
      config,
      cwd,
      quiet,
      selection: { diff, unstaged },
      settings,
      stream,
    });
  } catch (error) {
    const errors: Array<unknown> = error instanceof AggregateError ? error.errors : [error];
    const causes = errors.map((cause) => advise(cause));
    for (const cause of causes) {
      report(cause, stream);
    }
    throw error instanceof AggregateError ? new AggregateError(causes, error.message) : causes[0];
  }
}

export const stagedCommand: Command = {
  args: "[ref] [ref]",
  description: 'Run the commands of the "staged" key',
  name: "staged",
  options: [
    { description: "Run on the files with unstaged changes", name: "unstaged", short: "u" },
    { description: "Run on the files of `git diff [ref] [ref]`", name: "diff" },
    { description: "Allow empty commits", name: "allow-empty" },
    { description: "Stop after the first failing command", name: "bail" },
    { description: "Run the patterns one after the other", name: "no-parallel" },
    { description: "Leave the changes of the commands out of the commit", name: "no-restage" },
    { description: "Hide the progress", name: "quiet" },
  ],
  async run({ args, config: file, flags }) {
    const diff = flags.has("diff") ? args : undefined;
    const unused = diff ? args.slice(MAX_REFS) : args;
    if (unused.length > 0) {
      throw new Error(`Unused args: \`${unused.join(" ")}\``);
    }
    if (diff && flags.has("unstaged")) {
      throw new Error("Choose either --diff or --unstaged, not both.");
    }

    const loaded = await loadConfig(process.cwd(), { file });
    // A switch that is off leaves the setting to `options` in the configuration.
    const settings = resolveSettings(loaded.options, {
      allowEmpty: flags.has("allow-empty") || undefined,
      bail: flags.has("bail") || undefined,
      parallel: flags.has("no-parallel") ? false : undefined,
      restage: flags.has("no-restage") ? false : undefined,
    });
    // Ctrl+C reaches the commands too. Stay alive to restore the files after they stop.
    process.on("SIGINT", () => {});
    try {
      await runStaged({
        ...settings,
        config: loaded.staged,
        diff,
        quiet: flags.has("quiet"),
        unstaged: flags.has("unstaged"),
      });
    } catch {
      return 1;
    }
    return 0;
  },
};
