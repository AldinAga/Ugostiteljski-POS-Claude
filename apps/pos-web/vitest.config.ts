import { configDefaults, defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  test: {
    environment: 'jsdom',
    globals: false,
    css: false,
    // e2e/ holds the Playwright browser suite. Its *.spec.ts files match Vitest's default
    // `include` glob, but they import @playwright/test and must only ever be run by
    // `playwright test` (`pnpm test:browser`) — Vitest would collect them and fail.
    exclude: [...configDefaults.exclude, 'e2e/**'],
  },
});
