import { defineConfig, devices } from '@playwright/test';
import { GATEWAY_BASE_URL, KDS_GATEWAY_BUILD_PORT } from './e2e/fixtures/endpoints';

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
// The gateway-origin build (served under /kasa/ by the site gateway) is a different bundle, so it
// gets its own dev server and its own project; see e2e/tests/pairing-code.spec.ts.
const GATEWAY_PORT = Number(process.env.E2E_GATEWAY_PORT ?? PORT + 1);
const GATEWAY_BUILD_BASE_URL = `http://${HOST}:${GATEWAY_PORT}`;
const GATEWAY_BUILD_SPECS = /(pairing-code|pin-login|adopt-origin|shared-origin).spec.ts$/;
// The till under a blocked licence runs against a REAL site gateway (no page.route fakes), started
// by e2e/support/start-blocked-harness.mjs; see e2e/tests/blocked-licence.spec.ts.
const BLOCKED_GATEWAY_PORT = Number(process.env.BLOCKED_E2E_GATEWAY_PORT ?? 3180);
const BLOCKED_BASE_URL = `http://${HOST}:${BLOCKED_GATEWAY_PORT}`;
const BLOCKED_SPECS = /blocked-licence.spec.ts$/;
// Split by items is a build-time flag (VITE_ENABLE_SPLIT_BY_ITEMS), off in the main bundle, so its
// spec runs against its own dev server with the flag on; the other specs keep the default build.
const SPLIT_PORT = Number(process.env.E2E_SPLIT_PORT ?? PORT + 3);
const SPLIT_BASE_URL = `http://${HOST}:${SPLIT_PORT}`;
const SPLIT_SPECS = /split-by-items.spec.ts$/;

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
      testIgnore: [GATEWAY_BUILD_SPECS, BLOCKED_SPECS, SPLIT_SPECS],
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'split-by-items',
      testMatch: SPLIT_SPECS,
      use: { ...devices['Desktop Chrome'], baseURL: SPLIT_BASE_URL },
    },
    {
      name: 'gateway-build',
      testMatch: GATEWAY_BUILD_SPECS,
      use: { ...devices['Desktop Chrome'], baseURL: GATEWAY_BUILD_BASE_URL },
    },
    {
      name: 'blocked-licence',
      testMatch: BLOCKED_SPECS,
      // One shared gateway with one open bill: the tests run one after another.
      fullyParallel: false,
      workers: 1,
      use: { ...devices['Desktop Chrome'], baseURL: BLOCKED_BASE_URL },
    },
  ],

  webServer: [
    {
      // Uses the workspace's own Vite, from apps/pos-web (the config's directory).
      command: `npx vite --host ${HOST} --port ${PORT} --strictPort`,
      url: BASE_URL,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        // No VITE_DEFAULT_TENANT_ID: the terminal gets its restaurant from the pairing (the
        // fixture seeds gateway_device_tenant_id), exactly as on a real till.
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
    {
      // The till with the split-by-items flag on. Same fakes as the main server (the gateway port
      // is unused: the fixture intercepts it), only the flag differs.
      command: `npx vite --host ${HOST} --port ${SPLIT_PORT} --strictPort`,
      url: SPLIT_BASE_URL,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        VITE_GATEWAY_BASE_URL: GATEWAY_BASE_URL,
        VITE_WS_URL: '',
        VITE_ENABLE_SPLIT_BY_ITEMS: 'true',
      },
    },
    {
      // The same app built the way the site gateway serves it: under /kasa/, on its own origin,
      // with the gateway and the cloud both behind that one origin. Nothing here is cross-origin.
      command: `npx vite --host ${HOST} --port ${GATEWAY_PORT} --strictPort`,
      url: `${GATEWAY_BUILD_BASE_URL}/kasa/`,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        VITE_SERVED_BY_GATEWAY: '1',
        VITE_START_PAGE_URL: 'https://start.example.test/uredjaj',
        VITE_WS_URL: '',
      },
    },
    {
      // The kitchen screen, built the way the gateway serves it (/kuhinja/). The real gateway
      // serves it on the till's own origin; e2e/tests/shared-origin.spec.ts does the same by
      // routing /kuhinja/ on the gateway-build origin to this server.
      command: `npx vite --host ${HOST} --port ${KDS_GATEWAY_BUILD_PORT} --strictPort`,
      cwd: '../kds-web',
      url: `http://${HOST}:${KDS_GATEWAY_BUILD_PORT}/kuhinja/`,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        VITE_SERVED_BY_GATEWAY: '1',
      },
    },
    {
      // pos-web build + a real site gateway (hard lock, orders, fiscal, cloud proxy) + a tiny fake
      // cloud. Control endpoint: POST <cloud port>/__ctl/lock?mode=open|suspended|cancelled|...
      command: 'node e2e/support/start-blocked-harness.mjs',
      url: `${BLOCKED_BASE_URL}/kasa/`,
      reuseExistingServer: !process.env.CI,
      timeout: 240_000,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        BLOCKED_E2E_GATEWAY_PORT: String(BLOCKED_GATEWAY_PORT),
        BLOCKED_E2E_CLOUD_PORT: String(BLOCKED_GATEWAY_PORT + 1),
      },
    },
  ],
});
