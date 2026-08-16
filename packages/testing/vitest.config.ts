import { defineConfig } from 'vitest/config';
import { baseVitestConfig } from './src/vitest/config';

/**
 * Base Vitest configuration for the @pos/testing package.
 *
 * This is the canonical reference config. Consumer packages should build their
 * own config on top of `defineBaseConfig` exported from `@pos/testing/vitest`
 * rather than importing this file directly.
 */
export default defineConfig(baseVitestConfig);
