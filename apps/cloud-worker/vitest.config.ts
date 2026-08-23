import { defineConfig } from 'vitest/config';

/**
 * Vitest (not Jest) for cloud-worker.
 *
 * Why: `vitest` and a `"test": "vitest run"` script were already declared in
 * this app's package.json, and every other TypeScript app in the repo that is
 * NOT NestJS (pos-web, kds-web, admin-web, central-admin-web, owner-mobile,
 * packages/*) uses Vitest with a vitest.config.ts. Only cloud-api uses Jest,
 * and that is because Nest's tooling ships a Jest setup. Vitest also handles
 * this app's NodeNext-style `./foo.js` specifiers that actually point at
 * `.ts` sources natively, which ts-jest would need extra moduleNameMapper
 * configuration for.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // src/config/index.ts validates process.env with zod at import time.
    // Vitest sets NODE_ENV=test, which is not in that enum, and the default
    // pino-pretty transport spawns a worker thread that keeps the run alive.
    env: {
      NODE_ENV: 'development',
      LOG_LEVEL: 'fatal',
      LOG_PRETTY: '',
    },
  },
});
