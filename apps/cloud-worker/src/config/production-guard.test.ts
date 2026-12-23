import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertNoDemoMailInProduction } from './production-guard.js';

describe('assertNoDemoMailInProduction', () => {
  it.each([
    ['NODE_ENV', { NODE_ENV: 'production' }],
    ['APP_ENV', { APP_ENV: 'production' }],
  ])('refuses DEMO_MAIL_ALLOWLIST when %s is production', (_name, env) => {
    expect(() =>
      assertNoDemoMailInProduction({ ...env, DEMO_MAIL_ALLOWLIST: 'owner@example.test' })
    ).toThrow(/Refusing to start: DEMO_MAIL_ALLOWLIST/);
  });

  it('refuses a value that is not a valid address too, since it still marks a demo file', () => {
    expect(() =>
      assertNoDemoMailInProduction({
        NODE_ENV: 'production',
        DEMO_MAIL_ALLOWLIST: 'not-an-address',
      })
    ).toThrow(/DEMO_MAIL_ALLOWLIST/);
  });

  it('does not print the configured address', () => {
    let message = '';
    try {
      assertNoDemoMailInProduction({
        NODE_ENV: 'production',
        DEMO_MAIL_ALLOWLIST: 'private.owner@example.test',
      });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toContain('private.owner');
  });

  it.each(['development', 'staging', 'test'])(
    'lets the allowlist through when both NODE_ENV and APP_ENV are %s (the NAS stack)',
    (value) => {
      expect(() =>
        assertNoDemoMailInProduction({
          NODE_ENV: value,
          APP_ENV: value,
          DEMO_MAIL_ALLOWLIST: 'owner@example.test',
        })
      ).not.toThrow();
    }
  );

  it.each([[{}], [{ DEMO_MAIL_ALLOWLIST: '' }], [{ DEMO_MAIL_ALLOWLIST: '  ' }]])(
    'lets a clean production environment through: %j',
    (extra) => {
      expect(() =>
        assertNoDemoMailInProduction({ NODE_ENV: 'production', APP_ENV: 'production', ...extra })
      ).not.toThrow();
    }
  );
});

describe('worker config import (the real start path)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('throws at import when production carries a DEMO_MAIL_ALLOWLIST', async () => {
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('DEMO_MAIL_ALLOWLIST', 'owner@example.test');

    await expect(import('./index.js')).rejects.toThrow(/Refusing to start: DEMO_MAIL_ALLOWLIST/);
  });

  it('still imports in production when the allowlist is absent', async () => {
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('DEMO_MAIL_ALLOWLIST', '');

    const mod = await import('./index.js');
    expect(mod.env.NODE_ENV).toBe('production');
  });
});
