<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.svg">
  <img alt="banner" src=".github/assets/banner-light.svg">
</picture>

# tinyhooks

[![version](https://shieldcn.dev/npm/tinyhooks.svg?variant=secondary)][npm-href]
[![downloads](https://shieldcn.dev/npm/dw/tinyhooks.svg?variant=secondary)][npm-href]
[![minzip](https://shieldcn.dev/bundlephobia/minzip/tinyhooks.svg?variant=secondary)][bundle-href]
[![license](https://shieldcn.dev/github/license/keksiqc/tinyhooks.svg?variant=secondary)][license-href]

tinyhooks manages Git hooks and runs commands on staged files, with zero dependencies. It replaces [simple-git-hooks](https://github.com/toplenboren/simple-git-hooks) and [nano-staged](https://github.com/usmanyunusov/nano-staged) with one package.

## Quick start

tinyhooks requires Node 22, 24 or 26 and later.

1. Install the package:

   ```sh
   pnpm add -D tinyhooks
   ```

2. Run `pnpm exec tinyhooks init`. It adds `tinyhooks` to `scripts.prepare` and creates a `tinyhooks` key with an empty `hooks` object if the project has no configuration.

3. Add the hooks and tasks you want to run. Here is an example `package.json` configuration.

   ```json
   {
     "scripts": { "prepare": "tinyhooks" },
     "tinyhooks": {
       "hooks": {
         "pre-commit": ["tinyhooks staged", "npm run typecheck"],
         "commit-msg": "node scripts/check-msg.js $1"
       },
       "staged": {
         "*.{js,ts}": "eslint --fix",
         "*.css": ["prettier --write"]
       }
     }
   }
   ```

4. Run `pnpm exec tinyhooks install` to write the hooks. The `prepare` script writes them on subsequent installs.

## Move from simple-git-hooks and nano-staged

tinyhooks reads only its own configuration.

| Old                               | New                                |
| --------------------------------- | ---------------------------------- |
| `simple-git-hooks.<hook>`         | `tinyhooks.hooks.<hook>`           |
| `simple-git-hooks.preserveUnused` | `tinyhooks.options.preserveUnused` |
| `nano-staged`                     | `tinyhooks.staged`                 |
| `nano-staged` in a hook           | `tinyhooks staged`                 |
| `SKIP_SIMPLE_GIT_HOOKS=1`         | `SKIP_TINYHOOKS=1`                 |
| `SKIP_INSTALL_SIMPLE_GIT_HOOKS=1` | `TINYHOOKS=0`                      |
| `SIMPLE_GIT_HOOKS_RC`             | `TINYHOOKS_RC`                     |

1. Move the configuration as the table shows. tinyhooks reads only JSON, so a `.js` configuration or a function task must become JSON and a command.
2. Delete the hooks that the old tool wrote, for example `rm .git/hooks/pre-commit`. tinyhooks never overwrites a hook that it did not write, so it skips them otherwise.
3. Replace the two packages with `tinyhooks`, set `"prepare": "tinyhooks"`, and run `tinyhooks install`.

If you come from nano-hooks, run `nano-hooks uninstall` before you remove it. Then rename the `nano-hooks` key to `tinyhooks`.

## Configuration

tinyhooks looks for configuration in these locations relative to the directory where you run it.

- The `tinyhooks` key in `package.json`
- `.tinyhooks.json` or `.tinyhooks.config.json`
- `tinyhooks.json` or `tinyhooks.config.json`
- `.config/tinyhooks.json`

All of them hold plain JSON. tinyhooks never runs your code to read the configuration. If more than one location provides a configuration, tinyhooks stops with an error that names them. Use `--config` to select a specific file.

Include the sections you use. `hooks` maps Git hook names to commands, `staged` defines tasks for `tinyhooks staged`, and `options` overrides defaults.

- A command, such as `"commit-msg": "commitlint --edit \"$1\""`.
- A list of commands, such as `"pre-push": ["npm run lint", "npm test"]`. The commands run one after the other, and the first command that fails stops the list.

A hook is never an object, and tinyhooks adds no step to a hook. To run the `staged` step in a hook, write the command `tinyhooks staged` in it.

```json
{
  "tinyhooks": {
    "options": { "bail": true, "preserveUnused": ["post-merge"] },
    "hooks": {
      "pre-commit": ["tinyhooks staged", "npm run typecheck", "npm test"],
      "commit-msg": "commitlint --edit \"$1\"",
      "pre-push": ["npm run lint", "npm test"]
    },
    "staged": {
      "*.{js,ts,tsx}": ["oxlint --fix", "prettier --write"],
      "*.json": "prettier --write"
    }
  }
}
```

The `staged` key maps a glob pattern to a command or to a list of commands. This is the nano-staged format. Patterns support `*`, `**`, `?`, `[abc]`, `[!a-z]` and `{a,b}`. A pattern without a slash matches the file name at any depth. Groups like `!(a)` and `+(a|b)` are not supported. Use braces instead. The command `tinyhooks staged` runs these commands on the staged files. If one of them fails, the commit stops, and the commands after `tinyhooks staged` in the hook do not run.

These keys of `options` control the `staged` step. A command line option of `tinyhooks staged` wins over `options`.

| Key          | Default | Description                                                                                           |
| ------------ | ------- | ----------------------------------------------------------------------------------------------------- |
| `parallel`   | `true`  | Run the `staged` patterns side by side. If two patterns can match the same file, set it to `false`.   |
| `bail`       | `false` | Stop the `staged` step after the first command that fails. Same as `--bail`.                          |
| `allowEmpty` | `false` | Allow a commit that is empty after the `staged` commands ran. Same as `--allow-empty`.                |
| `restage`    | `true`  | Add the changes that the `staged` commands made to the commit. If `false`, the changes stay unstaged. |

The `options` section accepts one more key. `preserveUnused` is `true`, or a list of hook names. It keeps hooks that tinyhooks wrote earlier but that are no longer in the configuration.

If the configuration has a mistake, tinyhooks rejects it and lists every problem with the file name and key. A misspelled hook produces an error such as `hooks.pre-comit: unknown git hook "pre-comit"`.

For editor completion and validation, add `"$schema": "./node_modules/tinyhooks/schema.json"` to a standalone configuration file in your project root. The schema also describes the value of the `tinyhooks` key in `package.json`. tinyhooks checks staged glob syntax when it loads the configuration. [JSON Schema](./schema.json)

Git starts every hook in the root of the repository, and tinyhooks runs your commands there. `tinyhooks staged` reads the configuration from the directory where it runs. If the configuration is in a subdirectory, set `hooks.pre-commit` to a command such as `cd packages/app && tinyhooks staged`. If the configuration file has another name, write `tinyhooks staged --config <path>` in the hook.

### Commands in hooks and in `staged`

In a hook, every command runs in a `sh` shell, gets the hook arguments as `$1`, `$2`, and so on, and the exit code of the failing command is the exit code of the hook. In `staged`, every command gets the staged files that match the pattern, and the rest of the list is skipped after a failure. A `staged` command also runs in a `sh` shell, and tinyhooks adds the files to the end of the command line. Shell features such as `$VAR` and `A=1 cmd` work. An operator such as `&&` or `|` splits the line, so the files go to the last command only. To send the files to another command, write `sh -c '...' sh` as the command.

### Behavior

- Hook scripts add `node_modules/.bin` to `PATH`, so locally installed tools work without a path.
- To skip installed tinyhooks scripts for one command, set `SKIP_TINYHOOKS=1` or `TINYHOOKS=0`. For example, run `TINYHOOKS=0 git commit`.
- `TINYHOOKS=0` also skips hook installation. Use `TINYHOOKS=0 pnpm install` in CI or in a container build where you do not need hooks.
- If `TINYHOOKS_RC` names a file, every installed hook sources it before your commands. Use it to set up a Node version manager for Git clients that do not load your shell profile. Give an absolute path.
- If Git is unavailable or the directory is not in a Git repository, `tinyhooks` and `tinyhooks install` warn and exit with code 0, so a `prepare` script can continue. Other installation errors still fail.
- tinyhooks never overwrites or removes a hook that it did not write. The `install` command reports these hooks and continues.
- If `core.hooksPath` points outside `.git`, `install` writes the hooks to that directory and prints where they go. If the directory also holds files that tinyhooks did not write, `install` prints a warning, because another tool such as husky can manage it. Make sure that only one tool manages the directory. To write the hooks to `.git/hooks` again, run `git config --unset core.hooksPath`. tinyhooks never changes `core.hooksPath` itself.
- If a hook that tinyhooks wrote earlier is no longer configured, tinyhooks removes it. To keep it, set `options.preserveUnused` to `true` or list the hook name.

## CLI

| Command                            | Description                                          |
| ---------------------------------- | ---------------------------------------------------- |
| `tinyhooks` or `tinyhooks install` | Write the configured hooks.                          |
| `tinyhooks init`                   | Create a starter configuration and set up `prepare`. |
| `tinyhooks uninstall`              | Remove the hooks that tinyhooks manages.             |
| `tinyhooks staged`                 | Run the commands of the `staged` key.                |
| `tinyhooks run <hook>`             | Run one configured hook now, with all its steps.     |

| Option                | Applies to                 | Description                                                    |
| --------------------- | -------------------------- | -------------------------------------------------------------- |
| `-c, --config <path>` | `install`, `run`, `staged` | Use this JSON configuration file instead of searching for one. |
| `-v, --version`       | Every command              | Print the version and exit.                                    |
| `-h, --help`          | Every command              | Print the help and exit.                                       |
| `-u, --unstaged`      | `staged`                   | Run on the files with unstaged changes.                        |
| `--diff [ref] [ref]`  | `staged`                   | Run on the files of `git diff [ref] [ref]`.                    |
| `--allow-empty`       | `staged`                   | Allow a commit that is empty after the commands ran.           |
| `--bail`              | `staged`                   | Stop after the first command that fails.                       |
| `--no-parallel`       | `staged`                   | Run the patterns one after the other.                          |
| `--no-restage`        | `staged`                   | Leave the changes of the commands out of the commit.           |
| `--quiet`             | `staged`                   | Hide the progress.                                             |

The `--config` option accepts a `.json` file or a `package.json` file. For a `package.json` file, tinyhooks reads the `tinyhooks` key. tinyhooks resolves a relative path from the directory where you run the command. A file with another extension, such as `.js`, is an error.

The `init` command edits the `package.json` in the current directory. If `prepare` already has a command, it runs after `tinyhooks`. Repeated runs reuse the existing configuration and `prepare` entry.

The `uninstall` command does not read the configuration. It accepts `--config` but ignores it.

The hook script holds your commands as you wrote them. The `install` command adds no `cd`, no flag and no variable. The script changes only when you run `install`, so run it again after you change a hook. The `staged` step reads the configuration each time it runs, so a change to `staged` or to `options` takes effect at once. The hook scripts contain no absolute paths, so they keep working when you move the repository. They find `tinyhooks` in `node_modules/.bin` of the project.

The `run` command runs the commands of the named hook now. For example, `tinyhooks run pre-push` runs the `pre-push` command from your configuration. If the hook calls `tinyhooks staged`, the `staged` step runs as it does in a real commit. The commands go to a `sh` shell in the directory where you run the command. The exit code of the failing command becomes the exit code of `run`. The `run` command does not need the hook to be installed, and it ignores `SKIP_TINYHOOKS` and `TINYHOOKS`.

The `staged` command runs the commands of the `staged` key. A hook calls it. You can also run it by hand to test your patterns.

## Staged files

The `staged` command runs on the staged files. Two options select other files.

- `tinyhooks staged --unstaged` runs on modified and untracked files.
- `tinyhooks staged --diff main...HEAD` runs on the files that `git diff main...HEAD` reports as added, copied, modified or renamed. It takes up to two refs. Without a ref, it compares the working tree with the index.

With `--unstaged` or `--diff`, tinyhooks stages nothing, so the changes of your commands stay in the working tree. If a command fails, tinyhooks restores the tracked files and the index. It cannot restore untracked files, so changes that a command made to them stay.

The command prints one line for each step and each command when it ends, and the output of a command only when it fails.

If the file list is too long for one command line, tinyhooks runs the command several times, each time on a part of the files.

When the commands run, tinyhooks sets aside the unstaged changes in partially staged files. It adds formatter changes back to the commit. If you set `restage` to `false`, it leaves these changes in the working tree instead. If task edits overlap with hidden edits, tinyhooks fails rather than staging any hidden changes. It restores the original Git index and the tracked files it backed up, just as it does after a failed command. A checkout will stop rather than overwrite a directory that replaced an indexed file.

During a run, tinyhooks saves the index as `tinyhooks.index` in the Git directory. It saves the original unstaged changes in `tinyhooks.patch` and the hidden changes from partially staged files in `tinyhooks_partial.patch`. It deletes these files after a successful run or rollback. If recovery fails, tinyhooks keeps the files and prints their paths. Use `GIT_INDEX_FILE=/path/to/tinyhooks.index git diff --cached` to inspect the original staged changes. An empty index backup means no index existed before the run. The patch files can be applied with `git apply --unidiff-zero` to the corresponding file versions. Once you have recovered your changes, delete the recovery files so `tinyhooks staged` can run again.

## Library

```ts
import { install, loadConfig, runHook, runStaged, uninstall } from 'tinyhooks';

const { files, matched } = await runStaged({
  config: { '*.ts': 'eslint --fix' },
  onProgress: ({ command, state, step }) => console.log(state, command ?? step),
});
await runStaged({ config: { '*.ts': 'eslint' }, diff: ['main...HEAD'] });
```

The functions print nothing. `runStaged` reports each finished step and command to `onProgress`, and returns how many files it selected and whether a pattern matched one of them. A command run by `runHook` writes to your terminal, as it does in a hook.

When `runStaged` cannot run, for example without a `config`, it rejects with an `Error`. When a command or a step fails, it rejects with an `AggregateError` whose `errors` hold the causes. A cause with the `code` `ECOMMAND` lists the failed commands in `failures`, and `EEMPTYCOMMIT` means that the commands left nothing to commit. `install` and `uninstall` reject with `ENOTGIT` outside a repository.

## Benchmarks

These numbers compare `tinyhooks staged` with `lint-staged` and `nano-staged`. Each runner runs `prettier --write` on 10 staged files, five `.js` files and five `.css` files.

```diff
$ node bench/running-time.ts 20
Median of 20 runs, 10 staged files
- lint-staged   597 ms
- nano-staged   541 ms
+ tinyhooks     480 ms
```

The size of `node_modules` after `npm install`, with all sub-dependencies:

```diff
$ node bench/size.ts
Size of node_modules after npm install
- lint-staged   968 kB
- nano-staged    52 kB
+ tinyhooks      51 kB
```

The running time includes the time that `prettier` needs, so the difference between the runners is the overhead of the runner. tinyhooks also installs the hooks, so it takes the place of nano-staged and simple-git-hooks together. The runs used Node 26 on Linux (WSL2) and the lint-staged and nano-staged versions on npm on 2026-12-08. Your numbers will differ.

To run the benchmarks, run `pnpm bench`. The running-time benchmark installs the runners into a temporary Git repository, so it needs network access. The `tinyhooks` entry is this checkout, packed the way it is published.

## Development

This project is written in TypeScript and uses [Vite+](https://viteplus.dev) for formatting, linting, type checking, testing and building, with the rules of [`@cloudflare/oxlint-config`](https://github.com/cloudflare/oxlint-config). Development needs Node 22.18 or later, which runs the TypeScript sources directly.

```sh
pnpm install
pnpm lint
pnpm test
pnpm build
```

The `pnpm install` command runs `prepare`, which installs the pre-commit hook of this repository. The hook formats and lints the staged files with `src/cli.ts`. The files in `src/` hold one concern each, and [`AGENTS.md`](./AGENTS.md) lists what a change must keep.

CI uses the Unit Test workflow from [`sxzz/workflows`](https://github.com/sxzz/workflows). The file is `.github/workflows/ci.yml`. It runs on each push and pull request to `main`. It runs `pnpm run check` once on Linux. It runs `pnpm run build` and `pnpm run test` on Ubuntu and Windows.

### Release a version

1. Make sure that CI passes on `main`. The release workflow does not run checks or tests.
2. Run `pnpm release`, which checks, tests, bumps the version, and pushes the tag.

The release workflow is `.github/workflows/release.yml`, also from `sxzz/workflows`. It creates a GitHub release with notes from the Conventional Commit messages. Then it publishes to npm, and `prepack` builds the package.

## Credits

The staged-file runner is adapted from [nano-staged](https://github.com/usmanyunusov/nano-staged), © Usman Yunusov, under the MIT License. The hook installer follows the ideas of [simple-git-hooks](https://github.com/toplenboren/simple-git-hooks). tinyhooks is not affiliated with either project. Report bugs to this repository.

## License

[MIT](./LICENSE) License © [Keksi](https://github.com/keksiqc)

<!-- Badges -->

[npm-href]: https://npmx.dev/package/tinyhooks
[bundle-href]: https://bundlephobia.com/result?p=tinyhooks
[license-href]: https://github.com/keksiqc/tinyhooks/blob/main/LICENSE
