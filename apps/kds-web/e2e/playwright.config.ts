import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from './pw';

// Run from apps/pos-web (it owns the Playwright install):
//   pnpm exec playwright test -c ../kds-web/e2e/playwright.config.ts
// Starts kds-web's own Vite dev server built the way the gateway serves it (/kuhinja/). Every
// network call is answered by page.route in the spec; no cloud-api, no real credentials.
const PORT = Number(process.env.KDS_E2E_PORT ?? 5199);

export default defineConfig({
  testDir: './tests',
  // Needs the cloud build's service worker, which this gateway dev server lacks: playwright.sw.config.ts.
  testIgnore: 'licence-sw.spec.ts',
  timeout: 90_000, // cold Vite transform on a fresh checkout is slow
  expect: { timeout: 10_000 },
  retries: 0,
  outputDir: join(tmpdir(), 'kds-e2e-results'),
  reporter: [['list']],
  use: { baseURL: `http://127.0.0.1:${PORT}` },
  projects: [
    { name: '1920x1080', use: { viewport: { width: 1920, height: 1080 } } },
    { name: '1280x800', use: { viewport: { width: 1280, height: 800 } } },
  ],
  webServer: {
    command: `node node_modules/vite/bin/vite.js --host 127.0.0.1 --port ${PORT} --strictPort`,
    cwd: '..',
    url: `http://127.0.0.1:${PORT}/kuhinja/`,
    reuseExistingServer: !process.env.CI,
    timeout: 240_000, // cold first request ~45 s on a fresh checkout
    env: { VITE_SERVED_BY_GATEWAY: '1' },
  },
});
