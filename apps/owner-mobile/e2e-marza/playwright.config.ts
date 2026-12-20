import { defineConfig, devices } from '@playwright/test';

/** Marža (COGS) screen against a local web export built with the flag on; see README.md. */
const PORT = Number(process.env.E2E_PORT ?? 3103);

export default defineConfig({
  testDir: './tests',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  workers: 1,
  reporter: [['list']],
  use: { baseURL: `http://127.0.0.1:${PORT}`, viewport: { width: 375, height: 812 } },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], viewport: { width: 375, height: 812 } },
    },
  ],
  webServer: {
    command: 'node serve.mjs',
    cwd: __dirname,
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: true,
    env: { E2E_PORT: String(PORT) },
  },
});
