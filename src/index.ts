export { install, runHook, runStaged, uninstall } from "./api.ts";
export type { InstallResult, StagedOptions, StagedResult } from "./api.ts";
export { loadConfig } from "./config.ts";
export type { Commands, Config, HookName, StagedSettings } from "./config.ts";
export type { ErrorCode } from "./exec.ts";
export type { CommandError, Failure, Progress, ProgressObserver } from "./staged.ts";
