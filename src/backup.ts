// Snapshot before the staged commands run, and restore after. Losing user changes is the
// failure this file exists to prevent.
import { existsSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { codedError, errorCode } from "./exec.ts";
import {
  applyPatch,
  assertCheckoutSafe,
  checkout,
  checkoutTracked,
  removeIntentToAdd,
  snapshotIndex,
  stage,
  wouldChange,
  writePatch,
} from "./git.ts";
import type { GitRepository, IndexSnapshot } from "./git.ts";
import { notifyProgress } from "./staged.ts";
import type { ProgressObserver } from "./staged.ts";

const hasContent = (path: string) => existsSync(path) && statSync(path).size > 0;
const listPaths = (paths: Array<string>) => paths.map((path) => `  ${path}`).join("\n");

export interface BackupOptions {
  allowEmpty?: boolean;
  execute: () => Promise<void>;
  hidePaths: Array<string>;
  onProgress?: ProgressObserver;
  restagePaths?: Array<string>;
  repo: GitRepository;
}

function observeSteps(observer: ProgressObserver | undefined) {
  return async <T>(title: string, run: () => T | Promise<T>): Promise<T> => {
    try {
      const result = await run();
      notifyProgress(observer, { state: "done", step: title });
      return result;
    } catch (error) {
      notifyProgress(observer, { state: "fail", step: title });
      throw error;
    }
  };
}

function assertNoLeftovers(backups: Array<string>) {
  const leftovers = backups.filter((file) => existsSync(file));
  if (leftovers.length === 0) {
    return;
  }
  throw new Error(
    `tinyhooks found recovery files from another run:\n${listPaths(leftovers)}\nIf that run has ended, use the files to recover your changes, then delete them.`,
  );
}

const keptBackupsError = (kept: Array<string>) =>
  new Error(
    `tinyhooks kept these recovery files so that you can recover your changes:\n${listPaths(kept)}\nDelete them when you are done. tinyhooks does not run while they exist.`,
  );

function removeBackups(backups: Array<string>) {
  const failures: Array<string> = [];
  for (const file of backups) {
    try {
      if (existsSync(file)) {
        unlinkSync(file);
      }
    } catch (error) {
      failures.push(`Could not delete ${file}: ${errorCode(error)}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(failures.join("\n"));
  }
}

async function restoreHidden(repo: GitRepository, patch: string): Promise<void> {
  if (!hasContent(patch)) {
    return;
  }
  try {
    await applyPatch(repo, patch);
  } catch (error) {
    // A three-way apply can write the hidden edits into the real index.
    throw codedError(
      "EUNSTAGEDRESTORE",
      "Task changes overlap with unstaged edits. tinyhooks cannot safely keep both.",
      error,
    );
  }
}

async function rollback(
  repo: GitRepository,
  index: IndexSnapshot,
  original: string,
): Promise<void> {
  index.restore();
  await checkoutTracked(repo);
  // The checkout empties `git add -N` files. The patch creates them again.
  await removeIntentToAdd(repo);
  if (hasContent(original)) {
    await applyPatch(repo, original);
  }
}

/** Run tasks with unstaged changes hidden and keep recovery files if rollback fails. */
export async function runWithBackup({
  repo,
  hidePaths,
  restagePaths,
  allowEmpty,
  execute,
  onProgress,
}: BackupOptions): Promise<void> {
  const original = join(repo.gitDir, "tinyhooks.patch");
  const hidden = join(repo.gitDir, "tinyhooks_partial.patch");
  const indexPath = join(repo.gitDir, "tinyhooks.index");
  const backups = [original, hidden, indexPath];

  assertNoLeftovers(backups);
  await assertCheckoutSafe(repo, hidePaths);

  const step = observeSteps(onProgress);
  const errors: Array<unknown> = [];
  const clean = async (report: boolean) => {
    try {
      if (report) {
        await step("Cleaning up recovery files", () => removeBackups(backups));
      } else {
        removeBackups(backups);
      }
    } catch (error) {
      errors.push(error);
    }
  };

  let ownsBackups = false;
  const index = await step("Preparing tinyhooks", async () => {
    // The exclusive snapshot also prevents overlapping runs from writing the same patches.
    const snapshot = await snapshotIndex(repo, indexPath);
    ownsBackups = true;
    await writePatch(repo, original);
    return snapshot;
  }).catch(async (error: unknown) => {
    errors.push(error);
    if (ownsBackups) {
      await clean(false);
    }
    throw new AggregateError(errors, "Staged tasks failed");
  });

  try {
    if (hidePaths.length > 0) {
      await step("Backing up unstaged changes for staged files", async () => {
        await writePatch(repo, hidden, hidePaths);
        await checkout(repo, hidePaths);
      });
    }
    await execute();
    if (restagePaths !== undefined) {
      await step("Applying modifications from tasks", async () => {
        if (!allowEmpty && !(await wouldChange(repo, restagePaths))) {
          throw codedError("EEMPTYCOMMIT", "The commit would be empty.");
        }
        await stage(repo, restagePaths);
      });
    }
    if (hidePaths.length > 0) {
      await step("Restoring unstaged changes for staged files", () => restoreHidden(repo, hidden));
    }
  } catch (error) {
    errors.push(error);
    try {
      await step("Restoring to original state because of errors", () =>
        rollback(repo, index, original),
      );
    } catch (rollbackError) {
      errors.push(rollbackError);
      const kept = backups.filter((file) => existsSync(file));
      if (kept.length > 0) {
        errors.push(keptBackupsError(kept));
      }
      throw new AggregateError(errors, "Staged tasks failed", { cause: rollbackError });
    }
  }

  await clean(true);
  if (errors.length > 0) {
    throw new AggregateError(errors, "Staged tasks failed");
  }
}
