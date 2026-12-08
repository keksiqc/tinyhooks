export { install } from "./commands/install.ts";
export type { InstallResult } from "./commands/install.ts";
export { runHook } from "./commands/run.ts";
export { runStaged } from "./commands/staged.ts";
export type { RunStagedOptions } from "./commands/staged.ts";
export { uninstall } from "./commands/uninstall.ts";
export type { Commands, HookName, StagedSettings } from "./lib/config-shape.ts";
export { loadConfig } from "./lib/config.ts";
export type { Config } from "./lib/config.ts";
