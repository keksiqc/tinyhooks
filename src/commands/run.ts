import { spawn } from "node:child_process";
import { resolve } from "node:path";

import { formatValidHooks, isHookName, loadConfig } from "../lib/config.ts";
import { envWithBin } from "../lib/exec.ts";
import { commandScript } from "../lib/hooks.ts";
import type { Command } from "./types.ts";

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

export const runCommand: Command = {
  args: "<hook>",
  description: "Run one configured git hook now",
  name: "run",
  run({ args: [hook, ...rest], config }) {
    if (hook === undefined) {
      throw new Error("Missing required argument <hook> of `run`.");
    }
    if (rest.length > 0) {
      throw new Error(`Unused args: \`${rest.join(" ")}\``);
    }
    return runHook(hook, { config });
  },
};
