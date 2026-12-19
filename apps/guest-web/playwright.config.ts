import { defineConfig, devices } from '@playwright/test';

/**
 * Browser tests for guest-web: the real Vite dev server, real Chromium at phone size. cloud-api is
 * not started; the `backend` fixture (e2e/fixtures/backend.ts) answers /api/backend/* at the
 * network level.
 */
const HOST = process.env.E2E_HOST ?? '127.0.0.1';
const PORT = Number(process.env.E2E_PORT ?? 3105);
const BASE_URL = process.env.E2E_BASE_URL ?? `http://${HOST}:${PORT}`;
const PHONE = { width: 375, height: 812 };

export default defineConfig({
  testDir: './e2e/tests',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: process.env.CI
    ? [['github'], ['html', { open: 'never' }], ['list']]
    : [['html', { open: 'never' }], ['list']],
  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    viewport: PHONE,
    // detectLang() falls back to the browser language; pin it so the default screen is Serbian.
    locale: 'sr-RS',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], viewport: PHONE, hasTouch: true },
    },
  ],
  webServer: {
    // Not `pnpm dev`: that first syncs menu images, which the tests do not need.
    command: `npx vite --port ${PORT} --host ${HOST} --strictPort`,
    url: `${BASE_URL}/`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
