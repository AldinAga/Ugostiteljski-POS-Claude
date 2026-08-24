import { defineConfig } from 'vitest/config';

/**
 * Vitest for @pos/contracts, matching every other non-NestJS package in the
 * repo (cloud-worker, pos-web, packages/module-registry, packages/testing all
 * use Vitest with a vitest.config.ts; only cloud-api uses Jest because Nest
 * ships a Jest setup).
 *
 * `node` environment: this package has no DOM surface at all - IDs, Money,
 * context, error envelopes and cursors are pure functions. `Buffer` is used by
 * the cursor codec, so a browser-ish environment would be actively wrong.
 *
 * No `passWithNoTests`. The CI `contract` job exists to fail when these
 * contracts drift; a run that finds nothing must stay an error.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
