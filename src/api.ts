// What each command does, as functions that never print. `cli.ts` is the command line over
// them.
import { spawn } from "node:child_process";
import { join, relative, resolve } from "node:path";

import { runWithBackup } from "./backup.ts";
import { formatValidHooks, isHookName, loadConfig, resolveSettings } from "./config.ts";
import type { Commands, StagedSettings } from "./config.ts";
import { envWithBin } from "./exec.ts";
import { hooksInfo, realPath, repoPaths, toplevel, toPosix } from "./git.ts";
import { commandScript, installManagedHooks, removeManagedHooks } from "./hooks.ts";
import type { Progress } from "./progress.ts";
import { createCommandGroups, runCommandGroups, selectFiles } from "./staged.ts";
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
    const top = await toplevel(projectRoot);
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
  const { dir: hooksDir, external } = await hooksInfo(projectRoot);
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
  const { dir } = await hooksInfo(resolve(cwd));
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

export interface StagedOptions extends FileSelection, Partial<StagedSettings> {
  config?: Record<string, Commands>;
  cwd?: string;
  /** Gets each step and command as it ends. */
  onProgress?: (progress: Progress) => void;
}

export interface StagedResult {
  /** How many files were selected. */
  files: number;
  label: "changed" | "staged" | "unstaged";
  /** Whether a pattern matched one of them, so that commands ran. */
  matched: boolean;
}

/**
 * Run the commands of `config` (glob pattern to command or list of commands) on the staged
 * files below `cwd`, or on the files that `unstaged` or `diff` select. Rejects when a command
 * or a step fails, with an `AggregateError` that holds one error per failure.
 */
export async function runStaged({
  config,
  cwd = process.cwd(),
  diff,
  onProgress,
  unstaged,
  ...settings
}: StagedOptions = {}): Promise<StagedResult> {
  if (!config) {
    throw new Error(
      'No staged tasks configured. Add a "staged" key to your tinyhooks configuration.',
    );
  }

  const projectDir = realPath(cwd);
  const paths = await repoPaths(projectDir);
  if (!paths) {
    throw new Error("Not a git repository.");
  }

  const { gitDir, root } = paths;
  const { changed, deleted, label, working } = await selectFiles(root, { diff, unstaged });
  // Patterns match relative to cwd. Git protects and restages staged paths across the repo.
  const groups = createCommandGroups({ config, cwd: projectDir, files: working, rootPath: root });
  const result = { files: working.length, label, matched: groups.length > 0 };
  if (!result.matched) {
    return result;
  }

  const { allowEmpty, bail, parallel, restage } = resolveSettings(settings);
  await runWithBackup({
    allowEmpty,
    execute: () =>
      runCommandGroups(groups, {
        bail,
        cwd: root,
        env: envWithBin(projectDir),
        onProgress,
        parallel,
        step: `Running tasks for ${label} files`,
      }),
    gitDir,
    hidePaths: [...changed, ...deleted],
    onProgress,
    restagePaths: restage && label === "staged" ? working : undefined,
    root,
  });
  return result;
}
