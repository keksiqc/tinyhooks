// The hook scripts in the git hooks directory.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { Dirent, Stats } from "node:fs";
import { join } from "node:path";

import { toCommandList } from "./config.ts";
import type { Commands, Config } from "./config.ts";
import { errorCode } from "./exec.ts";

const MARKER = "# tinyhooks: managed file, do not edit";
const quote = (value: string) => `'${value.replaceAll("'", String.raw`'\''`)}'`;

/**
 * The shell code for a command or a list of commands. The first failure stops the list. Each
 * command but the last is in braces, so a `;` or `||` inside it cannot change where it stops.
 */
export function commandScript(command: Commands): string {
  const lines = toCommandList(command);
  return lines
    .map((line, i) => (i === lines.length - 1 ? line : `{ ${line}\n} || exit $?`))
    .join("\n");
}

function hookScript(binDir: string, command: Commands) {
  return [
    "#!/bin/sh",
    MARKER,
    'if [ "${SKIP_TINYHOOKS:-}" = "1" ] || [ "${TINYHOOKS:-}" = "0" ]; then',
    "  exit 0",
    "fi",
    'if [ -f "${TINYHOOKS_RC:-}" ]; then',
    '  . "$TINYHOOKS_RC"',
    "fi",
    `PATH="$PWD"/${quote(binDir)}:"$PATH"`,
    commandScript(command),
    "",
  ].join("\n");
}

function hookOwnership(
  path: string,
  entry: Dirent | Stats | undefined = lstatSync(path, { throwIfNoEntry: false }),
) {
  if (!entry) {
    return "missing";
  }
  return entry.isFile() && readFileSync(path, "utf8").includes(MARKER) ? "managed" : "foreign";
}

function writeManagedHook(path: string, script: string) {
  const ownership = hookOwnership(path);
  if (ownership === "foreign") {
    return false;
  }

  try {
    writeFileSync(path, script, { flag: ownership === "missing" ? "wx" : "w", mode: 0o755 });
  } catch (error) {
    if (errorCode(error) === "EEXIST") {
      return false;
    }
    throw error;
  }
  chmodSync(path, 0o755);
  return true;
}

export interface Removal {
  hasForeignEntries: boolean;
  removed: Array<string>;
}

export interface Installation extends Removal {
  installed: Array<string>;
  skipped: Array<string>;
}

/** Remove managed scripts unless `keep` selects them, and report other entries. */
export function removeManagedHooks(
  hooksDir: string,
  keep: (name: string) => boolean = () => false,
): Removal {
  const removed: Array<string> = [];
  if (!existsSync(hooksDir)) {
    return { hasForeignEntries: false, removed };
  }

  const entries = readdirSync(hooksDir, { withFileTypes: true }).map((entry) => {
    const path = join(hooksDir, entry.name);
    return { name: entry.name, ownership: hookOwnership(path, entry), path };
  });
  for (const { name, ownership, path } of entries) {
    if (ownership !== "managed" || keep(name)) {
      continue;
    }
    unlinkSync(path);
    removed.push(name);
  }
  return { hasForeignEntries: entries.some(({ ownership }) => ownership === "foreign"), removed };
}

/** Write the configured scripts and remove stale managed hooks unless preserved. */
export function installManagedHooks({
  binDir,
  hooks,
  hooksDir,
  preserveUnused,
}: {
  binDir: string;
  hooks: Config["hooks"];
  hooksDir: string;
  preserveUnused: Config["preserveUnused"];
}): Installation {
  mkdirSync(hooksDir, { recursive: true });
  const installed: Array<string> = [];
  const skipped: Array<string> = [];
  for (const [name, command] of Object.entries(hooks)) {
    const written = writeManagedHook(join(hooksDir, name), hookScript(binDir, command));
    (written ? installed : skipped).push(name);
  }

  const preserved = new Set<string>(Array.isArray(preserveUnused) ? preserveUnused : []);
  const keep = (name: string) =>
    Object.hasOwn(hooks, name) || preserveUnused === true || preserved.has(name);
  const { hasForeignEntries, removed } = removeManagedHooks(hooksDir, keep);
  return { hasForeignEntries, installed, removed, skipped };
}
