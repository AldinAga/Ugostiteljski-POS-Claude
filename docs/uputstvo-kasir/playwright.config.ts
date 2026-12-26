// Snimanje ekrana kase uz Playwright route mock-ove (isti pristup kao apps/pos-web/e2e).
// Pokretanje (iz apps/pos-web radnog foldera, vidi README u ovom folderu):
//   npx playwright test -c ../../docs/uputstvo-kasir/playwright.config.ts
// Dva Vite servera: kasa kakvu servira oblak (PORT) i kasa kakvu servira gateway pod /kasa/ (PORT+1).
import path from 'node:path';
import { defineConfig } from '@playwright/test';

const HOST = '127.0.0.1';
const PORT = Number(process.env.KASIR_PORT ?? 3300);
const GW_PORT = PORT + 1;
const POS_DIR = path.resolve(__dirname, '../../apps/pos-web');
// node_modules na vrhu worktree-a je junction ka node_modules kasine u glavnom repou (bez pnpm install).
const VITE = path.resolve(__dirname, '../../node_modules/vite/bin/vite.js');
const VITE_CONFIG = path.resolve(__dirname, 'vite.config.mts');
const serve = (port: number) =>
  `node "${VITE}" --config "${VITE_CONFIG}" --host ${HOST} --port ${port} --strictPort`;

export default defineConfig({
  testDir: __dirname,
  testMatch: /snimanje\.spec\.ts$/,
  timeout: 120_000,
  expect: { timeout: 8_000 },
  workers: 1,
  reporter: 'list',
  outputDir: process.env.KASIR_TEST_OUT ?? 'D:/ClaudeData/scratch-sec/kasir-shots/test-results',
  use: {
    baseURL: `http://${HOST}:${PORT}`,
    viewport: { width: 1280, height: 800 },
    locale: 'sr-RS',
    deviceScaleFactor: 1.5,
    actionTimeout: 8_000,
  },
  projects: [{ name: 'kasa' }],
  // Jedan Vite server odjednom (racunar se deli): KASIR_SERVER=cloud (podrazumevano) ili gateway.
  // snimaj.ps1 pokrece oba, jedan za drugim.
  webServer:
    process.env.KASIR_SERVER === 'gateway'
      ? {
          command: serve(GW_PORT),
          cwd: POS_DIR,
          url: `http://${HOST}:${GW_PORT}/kasa/`,
          reuseExistingServer: false,
          timeout: 240_000,
          env: {
            VITE_SERVED_BY_GATEWAY: '1',
            VITE_START_PAGE_URL: 'https://start.example.test/uredjaj',
            VITE_WS_URL: '',
          },
        }
      : {
          command: serve(PORT),
          cwd: POS_DIR,
          url: `http://${HOST}:${PORT}`,
          reuseExistingServer: false,
          timeout: 240_000,
          env: { VITE_GATEWAY_BASE_URL: 'http://127.0.0.1:4020', VITE_WS_URL: '' },
        },
});
