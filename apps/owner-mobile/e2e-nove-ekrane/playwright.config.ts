import { defineConfig, devices } from '@playwright/test';

/**
 * New owner-mobile screens against the deployed staging web bundle (no local export: pnpm
 * junctions make Metro hang). The API is mocked per test with page.route; see README.md.
 */
export default defineConfig({
  testDir: './tests',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: process.env.E2E_BASE ?? 'http://192.168.1.199:13006',
    viewport: { width: 375, height: 812 },
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], viewport: { width: 375, height: 812 } },
    },
  ],
});
