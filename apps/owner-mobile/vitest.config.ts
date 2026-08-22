import { defineConfig } from 'vitest/config';

/**
 * Test harness for owner-mobile.
 *
 * jest-expo is the usual Expo default, but it is not present in this repo's
 * pnpm store and cannot be installed offline in this environment. vitest, on
 * the other hand, is already a declared devDependency here and `pnpm test` is
 * already wired to `vitest run` — so the tests below run in a plain node
 * environment and cover the pure API/contract layer (no React Native renderer,
 * no native modules). Component-level tests would need jest-expo or
 * @testing-library/react-native and are deliberately out of scope.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    globals: false,
  },
});
