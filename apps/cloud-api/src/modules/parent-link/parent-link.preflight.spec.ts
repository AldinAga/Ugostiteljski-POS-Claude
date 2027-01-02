import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { parentLinkPreflight, type PreflightEnv } from './parent-link.preflight';

const T1 = 'a'.repeat(40);
const T2 = 'b'.repeat(40);
const good: PreflightEnv = {
  NODE_ENV: 'production',
  CENTRAL_ADMIN_URL: 'https://centralni.example.rs',
  CENTRAL_ADMIN_SERVICE_TOKEN: T1,
  INTERNAL_JOB_TOKEN: T2,
};

describe('parentLinkPreflight', () => {
  it('a complete production environment is ready', () => {
    expect(parentLinkPreflight(good)).toEqual({ ok: true, problems: [] });
  });

  it.each([
    ['not production', { NODE_ENV: 'development' }, 'production'],
    ['no URL', { CENTRAL_ADMIN_URL: undefined }, 'CENTRAL_ADMIN_URL is not set'],
    ['no service token', { CENTRAL_ADMIN_SERVICE_TOKEN: undefined }, 'SERVICE_TOKEN is not set'],
    ['short service token', { CENTRAL_ADMIN_SERVICE_TOKEN: 'short' }, 'shorter than'],
    ['plain http', { CENTRAL_ADMIN_URL: 'http://centralni.example.rs' }, 'https'],
    ['no job token', { INTERNAL_JOB_TOKEN: undefined }, 'INTERNAL_JOB_TOKEN is not set'],
    ['short job token', { INTERNAL_JOB_TOKEN: 'short' }, 'INTERNAL_JOB_TOKEN is shorter than'],
    ['same token twice', { INTERNAL_JOB_TOKEN: T1 }, 'equals'],
    ['insecure flag in production', { CENTRAL_ADMIN_ALLOW_INSECURE: '1' }, 'staging only'],
  ])('%s is reported', (_name, patch, text) => {
    const r = parentLinkPreflight({ ...good, ...patch } as PreflightEnv);
    expect(r.ok).toBe(false);
    expect(r.problems.join(' ')).toContain(text);
  });

  it('never prints a token', () => {
    const r = parentLinkPreflight({
      ...good,
      CENTRAL_ADMIN_URL: 'http://x',
      INTERNAL_JOB_TOKEN: T1,
    });
    expect(JSON.stringify(r)).not.toContain(T1);
    expect(JSON.stringify(r)).not.toContain(T2);
  });

  describe('the script exit code', () => {
    const script = path.resolve(__dirname, '../../scripts/parent-link-preflight.ts');
    const run = (env: Record<string, string>) =>
      spawnSync(process.execPath, ['-r', 'ts-node/register/transpile-only', script], {
        env: { PATH: process.env.PATH ?? '', ...env },
        encoding: 'utf8',
        cwd: path.resolve(__dirname, '../../..'),
      });

    it('exits 0 for a ready environment and prints no token', () => {
      const r = run({
        NODE_ENV: 'production',
        CENTRAL_ADMIN_URL: 'https://centralni.example.rs',
        CENTRAL_ADMIN_SERVICE_TOKEN: T1,
        INTERNAL_JOB_TOKEN: T2,
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('OK');
      expect(r.stdout + r.stderr).not.toContain(T1);
    });

    it('exits 1 for a short job token and says which one, without printing it', () => {
      const r = run({
        NODE_ENV: 'production',
        CENTRAL_ADMIN_URL: 'https://centralni.example.rs',
        CENTRAL_ADMIN_SERVICE_TOKEN: T1,
        INTERNAL_JOB_TOKEN: 'short-secret',
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('INTERNAL_JOB_TOKEN is shorter than');
      expect(r.stdout + r.stderr).not.toContain('short-secret');
    });
  });
});
