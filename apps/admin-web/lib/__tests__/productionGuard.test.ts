import { describe, expect, it, vi } from 'vitest';
import { assertProductionConfig, STAGING_SWITCH } from '../productionGuard';

const good = {
  NODE_ENV: 'production',
  CLOUD_API_INTERNAL_URL: 'https://api-pos.ald1n.com',
  PROXY_IDENTITY_ADMIN_WEB: 'k9Qv-real-proxy-identity-41',
};
const run = (extra: Record<string, string | undefined> = {}) =>
  assertProductionConfig({ ...good, ...extra }, () => {});
const msg = (extra: Record<string, string | undefined>) => {
  try {
    run(extra);
  } catch (e) {
    return (e as Error).message;
  }
  return '';
};

describe('assertProductionConfig', () => {
  it('passes a correct production config', () => expect(() => run()).not.toThrow());
  it('is inert outside production', () =>
    expect(() =>
      assertProductionConfig({
        NODE_ENV: 'development',
        CLOUD_API_INTERNAL_URL: 'http://localhost',
      })
    ).not.toThrow());
  it('skips the next build phase', () =>
    expect(() =>
      assertProductionConfig({ NODE_ENV: 'production', NEXT_PHASE: 'phase-production-build' })
    ).not.toThrow());
  it('honours APP_ENV=production', () =>
    expect(() => assertProductionConfig({ APP_ENV: 'production' }, () => {})).toThrow());

  it.each([
    ['unset api url', { CLOUD_API_INTERNAL_URL: undefined }, 'CLOUD_API_INTERNAL_URL'],
    ['localhost', { CLOUD_API_INTERNAL_URL: 'https://localhost:3000' }, 'CLOUD_API_INTERNAL_URL'],
    ['0.0.0.0', { CLOUD_API_INTERNAL_URL: 'https://0.0.0.0' }, 'CLOUD_API_INTERNAL_URL'],
    ['http', { CLOUD_API_INTERNAL_URL: 'http://api-pos.ald1n.com' }, 'CLOUD_API_INTERNAL_URL'],
    ['public url on localhost', { NEXT_PUBLIC_X_URL: 'http://127.0.0.1:1' }, 'NEXT_PUBLIC_X_URL'],
    ['placeholder secret', { PROXY_IDENTITY_ADMIN_WEB: 'changeme' }, 'PROXY_IDENTITY_ADMIN_WEB'],
    ['missing secret', { PROXY_IDENTITY_ADMIN_WEB: undefined }, 'PROXY_IDENTITY_ADMIN_WEB'],
    ['insecure cookie', { COOKIE_SECURE: 'false' }, 'COOKIE_SECURE'],
    [
      'turnstile test key',
      { NEXT_PUBLIC_TURNSTILE_SITE_KEY: '1x00000000000000000000AA' },
      'NEXT_PUBLIC_TURNSTILE_SITE_KEY',
    ],
    ['mock flag', { NEXT_PUBLIC_USE_MOCK_API: 'true' }, 'NEXT_PUBLIC_USE_MOCK_API'],
    ['e2e flag', { E2E: '1' }, 'E2E'],
  ])('rejects %s', (_n, extra, name) => {
    expect(msg(extra)).toContain(name);
  });

  it.each([
    'change_me_admin_web_proxy_identity',
    'change-me',
    'changeme',
    'CHANGE_ME_x',
    'prefix-Change-Me-suffix',
    'replace_me_now',
    'your_secret_here',
    'todo',
    '<paste-here>',
  ])('rejects placeholder secret %s', (v) => {
    expect(msg({ PROXY_IDENTITY_ADMIN_WEB: v })).toContain('PROXY_IDENTITY_ADMIN_WEB');
  });

  it.each(['http://api-gw:8080', 'http://api-gw:8080/'])('allows internal %s', (u) => {
    expect(() => run({ CLOUD_API_INTERNAL_URL: u })).not.toThrow();
  });

  it.each([
    'http://api-gw:8081',
    'http://api-gw.evil.com:8080',
    'http://evil@api-gw:8080',
    'http://localhost:8080',
    'http://api-gw',
    'http://api-gw:8080/api',
    'http://api-gw:8080/?x=1',
    'http://evil.com:8080#api-gw:8080',
  ])('rejects http %s', (u) => {
    expect(msg({ CLOUD_API_INTERNAL_URL: u })).toContain('CLOUD_API_INTERNAL_URL');
  });

  it('reports everything at once', () => {
    const m = msg({
      CLOUD_API_INTERNAL_URL: undefined,
      PROXY_IDENTITY_ADMIN_WEB: 'test',
      E2E: '1',
    });
    expect(m).toContain('CLOUD_API_INTERNAL_URL');
    expect(m).toContain('PROXY_IDENTITY_ADMIN_WEB');
    expect(m).toContain('E2E');
  });

  it('never leaks the value', () => {
    const m = msg({
      PROXY_IDENTITY_ADMIN_WEB: 'changeme-SUPERSECRET',
      CLOUD_API_INTERNAL_URL: 'http://leak.example.com',
    });
    expect(m).toContain('PROXY_IDENTITY_ADMIN_WEB');
    expect(m).not.toContain('SUPERSECRET');
    expect(m).not.toContain('leak.example.com');
  });

  it.each(['1', 'true', ' TRUE ', 'True'])('staging switch %j is on', (v) => {
    const env = { ...good, CLOUD_API_INTERNAL_URL: 'http://cloud-api:3000', [STAGING_SWITCH]: v };
    expect(() => assertProductionConfig(env, () => {})).not.toThrow();
  });

  it.each(['disabled', 'false', '0', 'no', '', '  ', 'yes', 'on'])(
    'staging switch %j is off',
    (v) => {
      const env = { ...good, CLOUD_API_INTERNAL_URL: 'http://cloud-api:3000', [STAGING_SWITCH]: v };
      expect(() => assertProductionConfig(env, () => {})).toThrow('CLOUD_API_INTERNAL_URL');
    }
  );

  it('staging switch allows http/internal, warns, still rejects placeholders', () => {
    const warn = vi.fn();
    const env = {
      ...good,
      CLOUD_API_INTERNAL_URL: 'http://cloud-api:3000',
      [STAGING_SWITCH]: 'true',
    };
    expect(() => assertProductionConfig(env, warn)).not.toThrow();
    expect(warn).toHaveBeenCalledOnce();
    expect(() =>
      assertProductionConfig({ ...env, PROXY_IDENTITY_ADMIN_WEB: 'changeme' }, warn)
    ).toThrow();
  });
});
