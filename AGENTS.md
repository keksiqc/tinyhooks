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

## Read as needed

- [.agents/design.md](.agents/design.md): what each file owns, and what a change MUST keep.
