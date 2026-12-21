import { defineConfig, devices } from '@playwright/test';

/**
 * Browser tests for admin-web: the real Next dev server, real Chromium. cloud-api is not started;
 * the `backend` fixture (e2e/fixtures/backend.ts) answers /api/backend/* at the network level.
 */
const HOST = process.env.E2E_HOST ?? '127.0.0.1';
const PORT = Number(process.env.E2E_PORT ?? 3101);
const BASE_URL = process.env.E2E_BASE_URL ?? `http://${HOST}:${PORT}`;

export default defineConfig({
  testDir: './e2e/tests',
  timeout: 90_000,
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
    viewport: { width: 1440, height: 900 },
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
    },
  ],
  // E2E_BASE_URL points at an already running build (e.g. staging): no local server is started.
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : {
        command: `npx next dev --port ${PORT} --hostname ${HOST}`,
        url: `${BASE_URL}/login`,
        reuseExistingServer: !process.env.CI,
        timeout: 180_000,
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          // middleware.ts answers 503 on /api/backend/* without it; the value is never sent anywhere
          // real because every /api/backend request is intercepted in the browser.
          PROXY_IDENTITY_ADMIN_WEB: 'e2e-local-only',
          // Default-off feature: the receipt-detail panel (Izveštaji -> Po načinu plaćanja).
          NEXT_PUBLIC_ITEM_BALANCES_ENABLED: 'true',
          // Default-off feature: licence banner and /pretplata limits (GET /licence/status is mocked).
          NEXT_PUBLIC_LICENCE_STATUS_ENABLED: 'true',
        },
      },
});
