/**
 * Dedicated Jest config for tests that hit a REAL Postgres — deliberately
 * separate from both the default unit config (`testRegex` in package.json,
 * which stays database-free) and `jest-e2e.json` (whose `setup-e2e.ts`
 * overrides `DATABASE_URL` with a placeholder and fakes Drizzle providers
 * with in-memory stores). Neither existing tier actually exercises real
 * Postgres — this one does, on purpose, for SQL that can't be verified
 * against a mock (lateral joins, `AT TIME ZONE`, `percentile_cont`, `FILTER`).
 *
 * Requires an externally running, migrated Postgres reachable via
 * `DATABASE_URL` — NOT expected to run in a sandboxed/offline dev
 * environment without Docker. CI-only in practice; see the `integration`
 * job in .github/workflows/ci.yml, which runs `db:migrate` before this.
 */
module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: '..',
  testEnvironment: 'node',
  // Supplies PIN_LOOKUP_KEY, which the app requires and the seed/demo writers read from the env.
  setupFiles: ['<rootDir>/test/postgres/setup-env.ts'],
  // `testMatch` (micromatch globs) misbehaves here on Windows: `rootDir: '..'`
  // resolves to a mixed-separator absolute path (backslash after the drive
  // segment, forward slashes elsewhere), which micromatch fails to match
  // against — confirmed by hand (0 matches for a file that plainly exists
  // under test/postgres/). `testRegex`, like the sibling jest-e2e.json config
  // already uses, matches on a normalized path and works correctly.
  testRegex: 'test[\\\\/]postgres[\\\\/].*\\.spec\\.ts$',
  transform: {
    '^.+\\.(t|j)s$': 'ts-jest',
  },
};
