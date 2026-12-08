import { join, relative, resolve } from "node:path";

import { loadConfig } from "../lib/config.ts";
import { createGit, NotGitRepositoryError } from "../lib/git.ts";
import { installManagedHooks } from "../lib/hooks.ts";
import { log } from "../lib/log.ts";
import { realPath, toPosix } from "../lib/paths.ts";
import type { Command } from "./types.ts";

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

function report({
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

export const installCommand: Command = {
  description: "Write the configured git hooks (default)",
  name: "install",
  async run({ config }) {
    if (process.env.TINYHOOKS === "0") {
      log.info("Skipped install because TINYHOOKS=0.");
      return 0;
    }

    try {
      report(await install({ config }));
    } catch (error) {
      if (!(error instanceof NotGitRepositoryError)) {
        throw error;
      }
      log.warn(`${error.message}. Hooks were not installed.`);
    }
    return 0;
  },
};
