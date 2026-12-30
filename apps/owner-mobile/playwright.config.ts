import { defineConfig, devices } from '@playwright/test';

/**
 * Browser tests for owner-mobile: the real Expo web bundle (expo export) in real Chromium.
 * cloud-api is not started; the `backend` fixture (e2e/fixtures/backend.ts) answers /api/v1/*
 * at the network level. The bundle is built with a relative API url so every request stays
 * same-origin and is intercepted by page.route().
 */
const PORT = Number(process.env.E2E_PORT ?? 3102);
const BASE_URL = process.env.E2E_BASE_URL ?? `http://127.0.0.1:${PORT}`;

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
    viewport: { width: 390, height: 844 },
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], viewport: { width: 390, height: 844 } },
    },
  ],
  webServer: {
    command: 'pnpm exec expo export --platform web --output-dir dist-web && node e2e/serve.mjs',
    url: BASE_URL,
    reuseExistingServer: !process.env.CI,
    timeout: 600_000,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { EXPO_PUBLIC_API_URL: '/api/v1', E2E_PORT: String(PORT), CI: '1' },
  },
});
