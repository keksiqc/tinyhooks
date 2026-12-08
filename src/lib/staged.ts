import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { runWithBackup } from "./backup.ts";
import type { Commands, StagedSettings } from "./config-shape.ts";
import { resolveSettings } from "./config.ts";
import { createGit } from "./git.ts";
import type { Git, StagedFiles } from "./git.ts";
import { createRenderer, log } from "./log.ts";
import type { Stream } from "./log.ts";
import { realPath } from "./paths.ts";
import { createCommandGroups, runCommandGroups } from "./tasks.ts";

/** Which files the commands get. Without `diff` or `unstaged` they are the staged files. */
export interface FileSelection {
  /** Run on the files of `git diff <refs>`, with zero to two refs. */
  diff?: Array<string>;
  /** Run on the files with changes that are not staged. */
  unstaged?: boolean;
}

interface Selected extends StagedFiles {
  label: "changed" | "staged" | "unstaged";
}

async function selectFiles(
  git: Git,
  root: string,
  { diff, unstaged }: FileSelection,
): Promise<Selected> {
  if (diff && unstaged) {
    throw new Error('Choose either "diff" or "unstaged", not both.');
  }
  if (!diff && !unstaged) {
    return { ...(await git.stagedFiles()), label: "staged" };
  }

  const files = diff ? await git.diffFiles(diff) : await git.unstagedFiles();
  // A diff between two commits can name files that the working tree no longer has.
  const working = files.filter((file) => existsSync(resolve(root, file)));
  return { changed: [], deleted: [], label: diff ? "changed" : "unstaged", working };
}

export async function runStagedTasks({
  config,
  cwd,
  quiet,
  selection,
  settings,
  stream,
}: {
  config: Record<string, Commands> | undefined;
  cwd: string;
  quiet: boolean;
  selection: FileSelection;
  settings: Partial<StagedSettings>;
  stream: Stream;
}): Promise<void> {
  if (!config) {
    throw new Error(
      'No staged tasks configured. Add a "staged" key to your tinyhooks configuration.',
    );
  }

  const projectDir = realPath(cwd);
  const paths = await createGit(projectDir).getGitPaths();
  if (!paths) {
    throw new Error("Not a git repository.");
  }

  const { gitDir, root } = paths;
  const git = createGit(root);
  const { changed, deleted, label, working } = await selectFiles(git, root, selection);
  const info = (message: string) => {
    if (!quiet) {
      log.info(message, stream);
    }
  };
  if (working.length === 0) {
    info(`No ${label} files found.`);
    return;
  }

  const groups = createCommandGroups({ config, cwd: projectDir, files: working, rootPath: root });
  if (!groups.some((group) => group.fileCount > 0)) {
    info("No files match any configured task.");
    return;
  }

  const { allowEmpty, bail, parallel, restage } = resolveSettings(settings);
  const renderer = createRenderer(stream, {
    isTTY: Boolean(stream.isTTY) && !process.env.CI,
    quiet,
  });
  try {
    // Patterns match relative to cwd. Git protects and restages staged paths across the repo.
    await runWithBackup({
      allowEmpty,
      execute: { run: () => runCommandGroups(groups, { bail, parallel }), tasks: groups },
      git,
      gitDir,
      hidePaths: [...changed, ...deleted],
      label,
      onStep: (step) => renderer.start(step),
      restagePaths: restage && label === "staged" ? working : undefined,
    });
  } finally {
    renderer.stop();
  }
}
