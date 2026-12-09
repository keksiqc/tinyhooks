import cloudflare from '@cloudflare/oxlint-config/vite-plus';
import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {
    ignorePatterns: ['pnpm-lock.yaml'],
    singleQuote: true,
    sortImports: true,
    sortPackageJson: true,
  },
  lint: {
    env: cloudflare.env,
    extends: [cloudflare],
    ignorePatterns: cloudflare.ignorePatterns,
    options: { typeAware: true, typeCheck: true },
    overrides: [
      {
        // The benchmarks report to the terminal.
        files: ['bench/**'],
        rules: { 'no-console': 'off' },
      },
    ],
  },
  pack: {
    dts: true,
    entry: ['src/index.ts', 'src/cli.ts'],
    minify: true,
    platform: 'node',
    target: 'node22',
  },
  test: {
    include: ['test/**/*.test.ts'],
    // The tests start many processes, which a busy Windows runner does slowly.
    testTimeout: 30_000,
  },
});
