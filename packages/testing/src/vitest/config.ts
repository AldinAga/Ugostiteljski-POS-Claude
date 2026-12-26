import type { ViteUserConfig as UserConfig } from 'vitest/config';
import { coverageConfig } from './coverage';
import { resolve } from 'node:path';

/**
 * Merge-friendly base Vitest configuration shared across every package/app in
 * the monorepo.
 *
 * Consumers should build on top of it via defineBaseConfig({ test: { ... } }).
 * The base config wires up:
 * - A shared global setup file that registers custom matchers and default env.
 * - Coverage reporting + thresholds.
 * - Isolated workers and a generous test timeout for integration tests that
 *   spin up databases or websockets.
 */
export function defineBaseConfig(overrides: UserConfig = {}): UserConfig {
  const root = resolve(__dirname, '..', '..', '..');
  const setupFile = resolve(__dirname, 'setup.ts');

  // Plain object: defineConfig only returned its argument and in vitest 4 its return type is a union
  // that also allows functions, which this merge does not handle.
  const base: UserConfig = {
    test: {
      globals: true,
      environment: 'node',
      setupFiles: [setupFile],
      include: ['src/**/*.{test,spec}.{ts,tsx}'],
      exclude: ['**/node_modules/**', '**/dist/**', '**/e2e/**', '**/*.e2e.{ts,tsx}'],
      coverage: coverageConfig,
      // Integration helpers (databases, websockets) need real scheduling.
      testTimeout: 30_000,
      hookTimeout: 30_000,
      // vitest 4 moved the forks options (poolOptions.forks.isolate / singleFork) to the top level;
      // isolated, multi-worker forks is the default that the old block spelled out.
      pool: 'forks',
      isolate: true,
      restoreMocks: true,
      clearMocks: true,
      mockReset: true,
    },
  };

  // Deep-merge simple override keys (test is the primary surface users touch).
  const merged: UserConfig = {
    ...base,
    ...overrides,
  };

  if (overrides.test || base.test) {
    merged.test = {
      ...(base.test ?? {}),
      ...(overrides.test ?? {}),
    };
  }

  if (overrides.resolve || base.resolve) {
    merged.resolve = {
      ...(base.resolve ?? {}),
      ...(overrides.resolve ?? {}),
    };
  }

  void root;
  return merged;
}
