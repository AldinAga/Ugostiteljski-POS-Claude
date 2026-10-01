import { defineConfig, devices } from '@playwright/test';
import { E2E_TENANT_ID, GATEWAY_BASE_URL } from './e2e/fixtures/endpoints';

/**
 * Browser test configuration for pos-web.
 *
 * The suite starts the real Vite dev server itself (`webServer` below) and drives the
 * real bundle in real Chromium. Network calls to cloud-api / site-gateway are
 * intercepted by the `backend` fixture — read the header of e2e/fixtures/backend.ts
 * for exactly what that fakes and why (no Postgres / no cloud-api in this environment).
 */

const HOST = process.env.E2E_HOST ?? '127.0.0.1';
const PORT = Number(process.env.E2E_PORT ?? 3000);
const BASE_URL = process.env.E2E_BASE_URL ?? `http://${HOST}:${PORT}`;

export default defineConfig({
  testDir: './e2e/tests',
  // Anything time-based in these tests is driven by Playwright's clock API, never by
  // sleeping, so a generous-but-finite per-test budget is plenty.
  timeout: 45_000,
  expect: { timeout: 10_000 },

  fullyParallel: true,
  // No shared state between tests: each gets its own browser context, its own
  // localStorage, and its own in-memory backend state from the `backend` fixture.
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,

  reporter: process.env.CI
    ? [['github'], ['html', { open: 'never' }], ['list']]
    : [['html', { open: 'never' }], ['list']],

  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    // The POS is a landscape touchscreen terminal.
    viewport: { width: 1280, height: 800 },
  },

  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],

  webServer: {
    // Uses the workspace's own Vite, from apps/pos-web (the config's directory).
    command: `npx vite --host ${HOST} --port ${PORT} --strictPort`,
    url: BASE_URL,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      // pos-web has no tenant-selection UI; the tenant is baked into the terminal.
      // Login and catalog loading both hard-fail without this.
      VITE_DEFAULT_TENANT_ID: E2E_TENANT_ID,
      // Point the gateway at a dedicated port so that (a) it never collides with the dev
      // server's own port and (b) any request the fixture does not model fails as a
      // visible connection error instead of quietly receiving Vite's index.html.
      // cloud-api needs no variable: the app hard-codes the same-origin /api/backend path,
      // which the fixture intercepts.
      VITE_GATEWAY_BASE_URL: GATEWAY_BASE_URL,
      // Empty disables the KDS order-ready WebSocket entirely (see utils/config.ts) —
      // there is no cloud-api to connect to and it is not under test here.
      VITE_WS_URL: '',
    },
  },
});
