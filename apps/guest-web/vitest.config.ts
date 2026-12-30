import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@': path.resolve(__dirname, './src') } },
  test: {
    environment: 'jsdom',
    globals: false,
    css: false,
    // e2e/ is the Playwright suite (pnpm test:browser), not Vitest.
    exclude: ['**/node_modules/**', 'e2e/**'],
  },
});
