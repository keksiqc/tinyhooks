// Snapshot before the staged commands run, and restore after. Losing user changes is the
// failure this file exists to prevent.
import { existsSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { errorCode } from "./exec.ts";
import {
  applyPatch,
  checkout,
  checkoutTracked,
  removeIntentToAdd,
  snapshotIndex,
  stage,
  wouldChange,
  writePatch,
} from "./git.ts";
import type { IndexSnapshot } from "./git.ts";
import type { Progress } from "./progress.ts";

const hasContent = (path: string) => existsSync(path) && statSync(path).size > 0;
const listPaths = (paths: Array<string>) => paths.map((path) => `  ${path}`).join("\n");

/** Thrown when the tasks left nothing to commit. The command adds advice on how to allow it. */
export class EmptyCommitError extends Error {
  override name = "EmptyCommitError";
}

export interface BackupOptions {
  allowEmpty?: boolean;
  execute: () => Promise<void>;
  gitDir: string;
  hidePaths: Array<string>;
  onProgress?: (progress: Progress) => void;
  restagePaths?: Array<string>;
  /** The top of the working tree. */
  root: string;
}

interface Workflow extends Omit<BackupOptions, "onProgress"> {
  /** Run something and collect its error. True when it passed. */
  attempt: (run: () => Promise<void> | void) => Promise<boolean>;
  errors: Array<unknown>;
  original: string;
  snapshot: string;
  /** Like `attempt`, and report the step when it ends. */
  step: (title: string, run: () => Promise<void> | void) => Promise<boolean>;
  unstaged: string;
}

function createRunners(onProgress: BackupOptions["onProgress"], errors: Array<unknown>) {
  const attempt: Workflow["attempt"] = async (run) => {
    try {
      await run();
      return true;
    } catch (error) {
      errors.push(error);
      return false;
    }
  };
  const step: Workflow["step"] = async (title, run) => {
    const ok = await attempt(run);
    try {
      onProgress?.({ state: ok ? "done" : "fail", step: title });
    } catch {
      // Progress output must not stop the workflow.
    }
    return ok;
  };
  return { attempt, step };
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

async function prepareBackups(
  { errors, original, root, snapshot, step }: Workflow,
  backups: Array<string>,
): Promise<IndexSnapshot | undefined> {
  let indexSnapshot: IndexSnapshot | undefined;
  const prepared = await step("Preparing tinyhooks", async () => {
    // The exclusive copy also prevents overlapping runs from writing the same patches.
    indexSnapshot = await snapshotIndex(root, snapshot);
    await writePatch(root, original);
  });
  if (prepared) {
    return indexSnapshot;
  }
  if (indexSnapshot) {
    try {
      removeBackups(backups);
    } catch (error) {
      errors.push(error);
    }
  }
  return;
}

/** Back up the unstaged changes, run the commands and stage their changes. True when all passed. */
async function runAndStage({
  allowEmpty,
  attempt,
  execute,
  hidePaths,
  restagePaths,
  root,
  step,
  unstaged,
}: Workflow) {
  let ok = true;
  if (hidePaths.length > 0) {
    ok = await step("Backing up unstaged changes for staged files", async () => {
      await writePatch(root, unstaged, hidePaths);
      await checkout(root, hidePaths);
    });
  }
  // The commands report their own progress.
  ok = ok && (await attempt(execute));
  if (!ok || restagePaths === undefined) {
    return ok;
  }

  return step("Applying modifications from tasks", async () => {
    if (!allowEmpty && !(await wouldChange(root, restagePaths))) {
      throw new EmptyCommitError("The commit would be empty.");
    }
    await stage(root, restagePaths);
  });
}

async function restoreUnstaged(root: string, unstaged: string) {
  try {
    await applyPatch(root, unstaged);
  } catch {
    try {
      await applyPatch(root, unstaged, true);
    } catch (error) {
      throw new Error(
        "A merge conflict occurred, so tinyhooks did not restore your unstaged changes.",
        { cause: error },
      );
    }
  }
}

/** Roll back after a failure, or restore the unstaged changes. True when that worked. */
async function recover(
  ok: boolean,
  { hidePaths, original, root, step, unstaged }: Workflow,
  indexSnapshot: IndexSnapshot,
) {
  if (!ok) {
    return step("Restoring to original state because of errors", async () => {
      indexSnapshot.restore();
      await checkoutTracked(root);
      // The checkout empties `git add -N` files. The patch creates them again.
      await removeIntentToAdd(root);
      if (hasContent(original)) {
        await applyPatch(root, original);
      }
    });
  }
  if (hidePaths.length > 0) {
    return step("Restoring unstaged changes for staged files", () =>
      restoreUnstaged(root, unstaged),
    );
  }
  return true;
}

/**
 * Snapshot the index and the unstaged changes before running tasks. A failed task restores
 * the original index and tracked changes.
 *
 * The recovery files in `gitDir` stay, and the error lists them, when a rollback or a
 * restoration did not finish. A later run refuses to start while they exist.
 *
 * Hide unstaged changes to `hidePaths` while tasks run. If `restagePaths` is supplied, stage
 * those paths and check for an empty commit unless `allowEmpty` is true. Both lists are relative
 * to `root`. `onProgress` gets each step when it ends. Throws an `AggregateError` with one
 * error per failed step.
 */
export async function runWithBackup({ onProgress, ...options }: BackupOptions): Promise<void> {
  const original = join(options.gitDir, "tinyhooks.patch");
  const unstaged = join(options.gitDir, "tinyhooks_partial.patch");
  const snapshot = join(options.gitDir, "tinyhooks.index");
  const backups = [original, unstaged, snapshot];

  assertNoLeftovers(backups);

  const errors: Array<unknown> = [];
  const workflow: Workflow = {
    ...options,
    ...createRunners(onProgress, errors),
    errors,
    original,
    snapshot,
    unstaged,
  };

  const indexSnapshot = await prepareBackups(workflow, backups);
  if (!indexSnapshot) {
    throw new AggregateError(errors, "Staged tasks failed");
  }

  const ok = await runAndStage(workflow);
  const recovered = await recover(ok, workflow, indexSnapshot);

  if (recovered) {
    await workflow.step("Cleaning up recovery files", () => removeBackups(backups));
  } else {
    const kept = backups.filter((file) => existsSync(file));
    if (kept.length > 0) {
      errors.push(keptBackupsError(kept));
    }
  }

  if (errors.length > 0) {
    throw new AggregateError(errors, "Staged tasks failed");
  }
}
