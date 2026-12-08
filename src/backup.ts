// Snapshot before the staged commands run, and restore after. Losing user changes is the
// failure this file exists to prevent.
import { existsSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { errorCode } from "./exec.ts";
import type { Git, IndexSnapshot } from "./git.ts";
import type { Task } from "./progress.ts";

const hasContent = (path: string) => existsSync(path) && statSync(path).size > 0;
const listPaths = (paths: Array<string>) => paths.map((path) => `  ${path}`).join("\n");

/** Thrown when the tasks left nothing to commit. The command adds advice on how to allow it. */
export class EmptyCommitError extends Error {
  override name = "EmptyCommitError";
}

export interface BackupOptions {
  allowEmpty?: boolean;
  execute: { run: () => Promise<void>; tasks?: Array<Task> };
  git: Git;
  gitDir: string;
  hidePaths: Array<string>;
  label?: string;
  onStep?: (step: Task) => void;
  restagePaths?: Array<string>;
}

interface Workflow extends Omit<BackupOptions, "onStep"> {
  errors: Array<unknown>;
  original: string;
  snapshot: string;
  step: (title: string, run: () => Promise<void> | void, tasks?: Array<Task>) => Promise<boolean>;
  unstaged: string;
}

/** Run one step: report it to the observer, set its state and collect its error. */
function createStepRunner(onStep: (step: Task) => void, errors: Array<unknown>): Workflow["step"] {
  return async (title, run, tasks) => {
    const node: Task = { state: "run", tasks, title };
    try {
      onStep(node);
    } catch {
      // Progress output must not stop the workflow.
    }
    try {
      await run();
      node.state = "done";
      return true;
    } catch (error) {
      node.state = "fail";
      errors.push(error);
      return false;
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

async function prepareBackups(
  { errors, git, original, snapshot, step }: Workflow,
  backups: Array<string>,
): Promise<IndexSnapshot | undefined> {
  let indexSnapshot: IndexSnapshot | undefined;
  const prepared = await step("Preparing tinyhooks", async () => {
    // The exclusive copy also prevents overlapping runs from writing the same patches.
    indexSnapshot = await git.snapshotIndex(snapshot);
    await git.diff(original);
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

/** Back up the unstaged changes, run the tasks and stage their changes. True when all passed. */
async function runAndStage({
  allowEmpty,
  execute,
  git,
  hidePaths,
  label,
  restagePaths,
  step,
  unstaged,
}: Workflow) {
  let ok = true;
  if (hidePaths.length > 0) {
    ok = await step("Backing up unstaged changes for staged files", async () => {
      await git.diff(unstaged, hidePaths);
      await git.checkout(hidePaths);
    });
  }
  ok = ok && (await step(`Running tasks for ${label} files`, () => execute.run(), execute.tasks));
  if (!ok || restagePaths === undefined) {
    return ok;
  }

  return step("Applying modifications from tasks", async () => {
    if (!allowEmpty && !(await git.wouldChange(restagePaths))) {
      throw new EmptyCommitError("The commit would be empty.");
    }
    await git.add(restagePaths);
  });
}

async function restoreUnstaged(git: Git, unstaged: string) {
  try {
    await git.apply(unstaged);
  } catch {
    try {
      await git.apply(unstaged, { threeWay: true });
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
  { git, hidePaths, original, step, unstaged }: Workflow,
  indexSnapshot: IndexSnapshot,
) {
  if (!ok) {
    return step("Restoring to original state because of errors", async () => {
      indexSnapshot.restore();
      await git.checkoutTracked();
      // The checkout empties `git add -N` files. The patch creates them again.
      await git.removeIntentToAdd();
      if (hasContent(original)) {
        await git.apply(original);
      }
    });
  }
  if (hidePaths.length > 0) {
    return step("Restoring unstaged changes for staged files", () =>
      restoreUnstaged(git, unstaged),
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
 * to the directory bound to `git`. `label` names the kind of files, and `onStep` gets each step
 * when it starts. Throws an `AggregateError` with one error per failed step.
 */
export async function runWithBackup({
  label = "staged",
  onStep = () => {},
  ...options
}: BackupOptions): Promise<void> {
  const original = join(options.gitDir, "tinyhooks.patch");
  const unstaged = join(options.gitDir, "tinyhooks_partial.patch");
  const snapshot = join(options.gitDir, "tinyhooks.index");
  const backups = [original, unstaged, snapshot];

  assertNoLeftovers(backups);

  const errors: Array<unknown> = [];
  const workflow: Workflow = {
    ...options,
    errors,
    label,
    original,
    snapshot,
    step: createStepRunner(onStep, errors),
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
