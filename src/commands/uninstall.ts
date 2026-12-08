import { resolve } from "node:path";

import { createGit } from "../lib/git.ts";
import { removeManagedHooks } from "../lib/hooks.ts";
import { log } from "../lib/log.ts";
import type { Command } from "./types.ts";

/** Remove every hook script that tinyhooks manages. */
export async function uninstall({ cwd = process.cwd() }: { cwd?: string } = {}): Promise<{
  removed: Array<string>;
}> {
  const { dir } = await createGit(resolve(cwd)).hooksInfo();
  const { removed } = removeManagedHooks(dir);
  return { removed };
}

export const uninstallCommand: Command = {
  description: "Remove the hooks tinyhooks manages",
  name: "uninstall",
  async run() {
    const { removed } = await uninstall();
    for (const name of removed) {
      log.success(`Removed ${name}`);
    }
    if (removed.length === 0) {
      log.info("No tinyhooks hooks found.");
    }
    return 0;
  },
};
