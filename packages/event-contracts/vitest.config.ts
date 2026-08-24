import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Vitest for @pos/event-contracts.
 *
 * The `@pos/contracts` alias points at that package's SOURCE, not its `dist`.
 * The CI `contract` job runs `pnpm --filter @pos/event-contracts test`
 * directly, with no preceding build - `turbo`'s `test -> ^build` dependency
 * does not apply because the job does not go through turbo. Without the alias
 * the workspace link resolves to `packages/contracts/dist`, which exists on a
 * developer machine that has built once and does NOT exist on a clean CI
 * checkout, so the suite would pass locally and fail in CI. Aliasing to src
 * also means these tests validate the contract as currently written rather
 * than as last compiled.
 */
export default defineConfig({
  resolve: {
    alias: {
      '@pos/contracts': fileURLToPath(new URL('../contracts/src/index.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
