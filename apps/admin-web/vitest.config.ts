import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { resolve } from 'path';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': resolve(__dirname, './'),
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    // e2e/ is the Playwright suite (pnpm test:browser), not Vitest.
    exclude: ['**/node_modules/**', 'e2e/**'],
  },
});
