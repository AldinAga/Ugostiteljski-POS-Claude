import { afterEach } from 'vitest';
import { registerMatchers } from '../matchers/index';
import { resetTestEnv } from '../env';

/**
 * Shared Vitest setup file.
 *
 * Registered automatically by `defineBaseConfig`. If a consumer does not use
 * the base config they should import this file from their own `setupFiles`
 * array:
 *
 * ```ts
 * setupFiles: ['@pos/testing/vitest']
 * ```
 *
 * Responsibilities:
 * 1. Registers all custom matchers (money, date, uuid, API envelope).
 * 2. Applies deterministic defaults for test-only environment variables.
 * 3. Cleans up any leaked resources and resets mutable test state after each
 *    test so suites are fully isolated.
 */
registerMatchers();
resetTestEnv();

afterEach(() => {
  resetTestEnv();
});
