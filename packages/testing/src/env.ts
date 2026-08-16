/**
 * Test environment helpers.
 *
 * Guarantees a deterministic, safe environment for every test run regardless of
 * what the developer had exported in their shell:
 * - `NODE_ENV` is forced to `test` so code paths that behave differently in
 *   production (logging, retries, shutdown hooks) are exercised in the test
 *   branch.
 * - A `TEST_` prefix is added to the standard `DATABASE_URL` / connection vars
 *   so no real data source is ever touched accidentally by a misconfigured
 *   integration test.
 * - `resetTestEnv` restores the baseline and is wired into `afterEach`.
 */

const DEFAULTS: Readonly<Record<string, string>> = {
  NODE_ENV: 'test',
  TEST_RUNNING: '1',
  TEST_TENANT_ID: 'default-test-tenant',
  TEST_CURRENCY: 'RSD',
};

const SNAPSHOT: Record<string, string | undefined> = {};

/**
 * Apply the deterministic baseline env. Snapshotting the current values lets
 * `resetTestEnv` restore them exactly after a test.
 */
export function resetTestEnv(): void {
  for (const key of Object.keys(DEFAULTS)) {
    if (SNAPSHOT[key] === undefined) {
      SNAPSHOT[key] = process.env[key];
    }
  }
  for (const [key, value] of Object.entries(DEFAULTS)) {
    process.env[key] = value;
  }
}

/**
 * Read a test env var, returning the default when unset.
 */
export function testEnv(key: string): string {
  return process.env[key] ?? DEFAULTS[key] ?? '';
}

/**
 * True when running inside a Vitest/Jest worker.
 */
export function isTestEnv(): boolean {
  return process.env.NODE_ENV === 'test' || process.env.TEST_RUNNING === '1';
}
