// What each command does, as functions. `cli.ts` is the command line over them.
import { spawn } from "node:child_process";
import { join, relative, resolve } from "node:path";

import { EmptyCommitError, runWithBackup } from "./backup.ts";
import { formatValidHooks, isHookName, loadConfig, resolveSettings } from "./config.ts";
import type { Commands, StagedSettings } from "./config.ts";
import { envWithBin, errorMessage } from "./exec.ts";
import { createGit, realPath, toPosix } from "./git.ts";
import { commandScript, installManagedHooks, removeManagedHooks } from "./hooks.ts";
import { createRenderer, log } from "./progress.ts";
import type { Stream } from "./progress.ts";
import { CommandError, createCommandGroups, runCommandGroups, selectFiles } from "./staged.ts";
import type { FileSelection } from "./staged.ts";

export interface InstallResult {
  external: boolean;
  foreignHooksDir: boolean;
  hooksDir: string;
  installed: Array<string>;
  removed: Array<string>;
  skipped: Array<string>;
}

async function relativeRoot(projectRoot: string) {
  try {
    const top = await createGit(projectRoot).toplevel();
    return toPosix(relative(realPath(top), realPath(projectRoot)));
  } catch {
    return "";
  }
}

/**
 * Write the configured hook scripts and drop stale managed ones. `config` is a config file,
 * relative to `cwd`, to use instead of discovering one. `external` in the result is true when
 * `hooksDir` is outside the git directory because `core.hooksPath` points there, as husky does.
 * `foreignHooksDir` is true when that directory also holds files that tinyhooks did not write.
 */
export async function install({
  config,
  cwd = process.cwd(),
}: { config?: string; cwd?: string } = {}): Promise<InstallResult> {
  const projectRoot = resolve(cwd);
  const { dir: hooksDir, external } = await createGit(projectRoot).hooksInfo();
  const { hooks, preserveUnused } = await loadConfig(projectRoot, { file: config });
  const binDir = toPosix(join(await relativeRoot(projectRoot), "node_modules", ".bin"));
  const { hasForeignEntries, installed, removed, skipped } = installManagedHooks({
    binDir,
    hooks,
    hooksDir,
    preserveUnused,
  });

  return {
    external,
    foreignHooksDir: external && hasForeignEntries,
    hooksDir,
    installed,
    removed,
    skipped,
  };
}

/** Remove every hook script that tinyhooks manages. */
export async function uninstall({ cwd = process.cwd() }: { cwd?: string } = {}): Promise<{
  removed: Array<string>;
}> {
  const { dir } = await createGit(resolve(cwd)).hooksInfo();
  const { removed } = removeManagedHooks(dir);
  return { removed };
}

/**
 * Run one hook now in a `sh` shell. A failing command stops the hook. An explicit run ignores
 * `SKIP_TINYHOOKS` and `TINYHOOKS`. Returns the exit code.
 */
export async function runHook(
  name: string,
  { config, cwd = process.cwd() }: { config?: string; cwd?: string } = {},
): Promise<number> {
  if (!isHookName(name)) {
    throw new Error(`Unknown git hook "${name}". ${formatValidHooks()}`);
  }

  const projectRoot = resolve(cwd);
  const { hooks } = await loadConfig(projectRoot, { file: config });
  const value = hooks[name];
  if (value === undefined) {
    throw new Error(`No command configured for hook "${name}".`);
  }

  return new Promise((resolvePromise, reject) => {
    const child = spawn("sh", ["-c", commandScript(value)], {
      cwd: projectRoot,
      env: envWithBin(projectRoot),
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("close", (code) => resolvePromise(code ?? 1));
  });
}

async function runStagedTasks({
  config,
  cwd,
  quiet,
  selection,
  settings,
  stream,
}: {
  config: Record<string, Commands> | undefined;
  cwd: string;
  quiet: boolean;
  selection: FileSelection;
  settings: Partial<StagedSettings>;
  stream: Stream;
}): Promise<void> {
  if (!config) {
    throw new Error(
      'No staged tasks configured. Add a "staged" key to your tinyhooks configuration.',
    );
  }

  const projectDir = realPath(cwd);
  const paths = await createGit(projectDir).getGitPaths();
  if (!paths) {
    throw new Error("Not a git repository.");
  }

  const { gitDir, root } = paths;
  const git = createGit(root);
  const { changed, deleted, label, working } = await selectFiles(git, root, selection);
  const info = (message: string) => {
    if (!quiet) {
      log.info(message, stream);
    }
  };
  if (working.length === 0) {
    info(`No ${label} files found.`);
    return;
  }

  const groups = createCommandGroups({ config, cwd: projectDir, files: working, rootPath: root });
  if (!groups.some((group) => group.fileCount > 0)) {
    info("No files match any configured task.");
    return;
  }

  const { allowEmpty, bail, parallel, restage } = resolveSettings(settings);
  const renderer = createRenderer(stream, {
    isTTY: Boolean(stream.isTTY) && !process.env.CI,
    quiet,
  });
  try {
    // Patterns match relative to cwd. Git protects and restages staged paths across the repo.
    await runWithBackup({
      allowEmpty,
      execute: { run: () => runCommandGroups(groups, { bail, parallel }), tasks: groups },
      git,
      gitDir,
      hidePaths: [...changed, ...deleted],
      label,
      onStep: (step) => renderer.start(step),
      restagePaths: restage && label === "staged" ? working : undefined,
    });
  } finally {
    renderer.stop();
  }
}

const ALLOW_EMPTY_FLAG = "--allow-empty";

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
