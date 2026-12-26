/**
 * Playwright webServer command of the "blocked-licence" project: builds pos-web the way the site
 * gateway serves it (under /kasa/), then starts the real-gateway harness
 * (apps/site-gateway/src/test-support/blocked-till-harness.ts) on top of that build.
 *
 * The build is repeated on every run on purpose: a stale dist would test yesterday's till.
 */
import { spawn } from 'node:child_process';
import console from 'node:console';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));
const posWeb = path.resolve(here, '..', '..');
const gatewayDir = path.resolve(posWeb, '..', 'site-gateway');
// Under dist/, which ESLint and git already ignore: a bundle left behind must not be linted.
const dist = path.join(posWeb, 'dist', 'e2e-blocked-licence');

const tsx = path.join(gatewayDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
if (!existsSync(tsx)) {
  console.error(`tsx was not found at ${tsx}: run pnpm install first.`);
  process.exit(1);
}

process.env.VITE_SERVED_BY_GATEWAY = '1';
process.env.VITE_WS_URL = '';
await build({
  root: posWeb,
  logLevel: 'warn',
  build: { outDir: dist, emptyOutDir: true, sourcemap: false },
});

const child = spawn(
  process.execPath,
  [tsx, path.join(gatewayDir, 'src', 'test-support', 'blocked-till-harness.ts')],
  {
    cwd: gatewayDir,
    stdio: 'inherit',
    env: { ...process.env, BLOCKED_E2E_POS_DIST: dist },
  }
);
child.on('exit', (code) => process.exit(code ?? 0));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill());
