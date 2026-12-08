## Rules that apply everywhere

- **MUST**, **MUST NOT**, **SHOULD** and **MAY** use RFC 2119 meanings. They mark
  real invariants - layer boundaries, wire contracts, output shapes - not house style.
- Before a PR, all gates MUST pass:
  `pnpm check && pnpm test && pnpm build`.
  Commits follow Conventional Commits.
- We use pnpm with Node and Vite+ (`vite.config.ts` holds the settings for format, lint, test
  and build). Lint rules come from `@cloudflare/oxlint-config`. `pnpm check` runs format, lint
  and type checks, `pnpm lint:fix` applies the fixes, and `pnpm test` runs the tests.
- tinyhooks has zero runtime dependencies. `package.json` MUST NOT get a `dependencies` key.
- Sources MUST run in Node without a build step: erasable TypeScript only, and relative imports
  end in `.ts`. The hooks of this repository run `src/cli.ts` this way.
- All code must be written in TypeScript, and no JavaScript should be used.

# Design constraints

What a change must keep, and why. Read the source for the mechanism.

## Layers

`src/` is flat, with one concern per file.

| File        | Owns                                                |
| ----------- | --------------------------------------------------- |
| `cli.ts`    | arguments, help, all terminal output and exit codes |
| `api.ts`    | what each command does                              |
| `index.ts`  | the public exports                                  |
| `config.ts` | finding, reading and validating the configuration   |
| `hooks.ts`  | the hook scripts                                    |
| `staged.ts` | selecting files and running commands on them        |
| `backup.ts` | snapshot and restore                                |
| `git.ts`    | git calls and the paths git prints                  |
| `exec.ts`   | child processes and error codes                     |
| `glob.ts`   | pattern matching                                    |
| `output.ts` | the `log` helper and how a line looks               |

- Only `cli.ts` prints. The library reports through `onProgress` and rejects with errors that
  carry a `code`, so a caller decides what to show.
- `schema.json` is written by hand. Change it with `config.ts`. A test compares their keys.

## User changes must survive

The `staged` step rewrites a working tree that holds uncommitted work. Losing it is the worst
failure this project has.

- Take the recovery files before anything changes, and delete them only after the tree is back.
  While they exist, a new run refuses to start.
- A copy of the index keeps the original's time. Git reads a file's content only when the file
  is not older than the index, so a newer copy hides a same-size edit made in the same second.
- A rollback must handle `git add -N` files: a checkout empties them.
- Write the index only through git's lock file, and leave another writer's lock alone.
- Hide unstaged changes while commands run, so they never end up in the commit.

## Hooks belong to their author

tinyhooks writes, overwrites and removes only scripts that carry its marker. It never changes
`core.hooksPath`.

## Configuration is data

It is JSON. Reading it never runs code from the project.

## Why `glob.ts` instead of `path.matchesGlob`

Node's matcher skips dotfiles: `*.js` misses `.eslintrc.js` and `**/*.yml` misses `.github/`.
Files would go unchecked without a word.
