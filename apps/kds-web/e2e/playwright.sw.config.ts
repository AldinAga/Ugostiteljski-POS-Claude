import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from './pw';

// The cloud build with its real service worker (the gateway build used by playwright.config.ts has
// none). Run from apps/kds-web:
//   node ../../node_modules/.pnpm/@playwright+test@1.62.1/node_modules/@playwright/test/cli.js test -c e2e/playwright.sw.config.ts
// Built fresh on every run (never reused), so a change to vite.config.ts's runtimeCaching is what
// the test sees. Every /api call is answered by context.route, which also sees the SW's own fetches.
const PORT = Number(process.env.KDS_SW_E2E_PORT ?? 5198);
const OUT = join(tmpdir(), 'kds-sw-dist');

export default defineConfig({
  testDir: './tests',
  testMatch: 'licence-sw.spec.ts',
  timeout: 90_000,
  expect: { timeout: 10_000 },
  retries: 0,
  outputDir: join(tmpdir(), 'kds-sw-e2e-results'),
  reporter: [['list']],
  use: { baseURL: `http://127.0.0.1:${PORT}`, serviceWorkers: 'allow' },
  projects: [{ name: '1280x800', use: { viewport: { width: 1280, height: 800 } } }],
  webServer: {
    command: `node node_modules/vite/bin/vite.js build --outDir "${OUT}" --emptyOutDir && node node_modules/vite/bin/vite.js preview --outDir "${OUT}" --host 127.0.0.1 --port ${PORT} --strictPort`,
    cwd: '..',
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: false,
    timeout: 240_000,
    env: { VITE_SERVED_BY_GATEWAY: '' },
  },
});
