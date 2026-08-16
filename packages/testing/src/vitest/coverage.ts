import type { CoverageOptions } from 'vitest';

/**
 * Default coverage configuration applied to every test run via the base config.
 *
 * - `v8` provider: fast, zero-config coverage via V8's native code coverage.
 * - Instrumentation is skipped for generated/declaration output and test files.
 * - Failing the run when coverage falls below the threshold keeps quality gates
 *   enforceable from CI (the repo's `test` turbo task runs this).
 */
export const coverageConfig: CoverageOptions = {
  provider: 'v8',
  reporter: ['text', 'json', 'html', 'lcov'],
  reportsDirectory: './coverage',
  include: ['src/**/*.{ts,tsx}'],
  exclude: [
    '**/*.d.ts',
    '**/*.test.{ts,tsx}',
    '**/*.spec.{ts,tsx}',
    '**/index.ts',
    '**/types.ts',
    '**/dist/**',
    '**/node_modules/**',
  ],
  all: true,
  thresholds: {
    statements: 70,
    branches: 60,
    functions: 70,
    lines: 70,
  },
};
