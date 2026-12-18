import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { assertDemoSeedAllowed } from './seed-guard';

describe('assertDemoSeedAllowed', () => {
  it('baca za APP_ENV=production', () => {
    expect(() => assertDemoSeedAllowed('seed', { APP_ENV: 'production' })).toThrow(
      /APP_ENV=production/
    );
  });

  it('baca za NODE_ENV=production', () => {
    expect(() => assertDemoSeedAllowed('seed', { NODE_ENV: 'production' })).toThrow(/production/);
  });

  it.each(['development', 'test', 'staging', undefined])('dozvoljava APP_ENV=%s', (appEnv) => {
    expect(() => assertDemoSeedAllowed('seed', { APP_ENV: appEnv })).not.toThrow();
  });
});

// Wiring: seed.ts and demo-tenant.ts call main() at import time, so they are run as real
// processes. DATABASE_URL points at a closed port; the guard must fire BEFORE any connection,
// so the guard message (not a connection error) is what proves the order.
describe('demo skripte odbijaju produkciju (pravi proces)', () => {
  const root = path.join(__dirname, '..', '..');
  const run = (script: string, args: string[]) =>
    spawnSync(
      process.execPath,
      ['-r', 'ts-node/register/transpile-only', '-r', 'tsconfig-paths/register', script, ...args],
      {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          APP_ENV: 'production',
          DATABASE_URL: 'postgresql://x:x@127.0.0.1:1/none',
        },
      }
    );

  it.each([
    ['src/database/seed.ts', [] as string[]],
    ['src/scripts/demo-tenant.ts', ['create']],
    ['src/scripts/demo-tenant.ts', ['reset', 'nepostojeci-id']],
  ])('%s %j izlazi sa != 0 i jasnom porukom', (script, args) => {
    const r = run(script, args);
    expect(r.status).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`).toMatch(/odbijeno.*APP_ENV=production/s);
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/Povezujem se na bazu/);
  });
});
