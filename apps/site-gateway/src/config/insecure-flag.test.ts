import { describe, expect, it } from 'vitest';
import { assertInsecureParentAllowed } from './index.js';

describe('CENTRAL_ADMIN_ALLOW_INSECURE at boot', () => {
  it('refuses to start in production with the flag, naming both settings', () => {
    expect(() =>
      assertInsecureParentAllowed({ NODE_ENV: 'production', CENTRAL_ADMIN_ALLOW_INSECURE: '1' })
    ).toThrow(/CENTRAL_ADMIN_ALLOW_INSECURE.*NODE_ENV[/]APP_ENV=production/s);
  });

  it('allows the flag in development and test (NAS staging runs development)', () => {
    expect(() =>
      assertInsecureParentAllowed({ NODE_ENV: 'development', CENTRAL_ADMIN_ALLOW_INSECURE: '1' })
    ).not.toThrow();
    expect(() =>
      assertInsecureParentAllowed({ NODE_ENV: 'test', CENTRAL_ADMIN_ALLOW_INSECURE: '1' })
    ).not.toThrow();
    expect(() => assertInsecureParentAllowed({ CENTRAL_ADMIN_ALLOW_INSECURE: '1' })).not.toThrow();
  });

  it('allows production without the flag', () => {
    expect(() => assertInsecureParentAllowed({ NODE_ENV: 'production' })).not.toThrow();
    expect(() =>
      assertInsecureParentAllowed({ NODE_ENV: 'production', CENTRAL_ADMIN_ALLOW_INSECURE: '' })
    ).not.toThrow();
  });
});

describe('CENTRAL_ADMIN_ALLOW_INSECURE and APP_ENV (parity with cloud-api)', () => {
  it('refuses to start when APP_ENV is production, even if NODE_ENV is not', () => {
    expect(() =>
      assertInsecureParentAllowed({ APP_ENV: 'production', CENTRAL_ADMIN_ALLOW_INSECURE: '1' })
    ).toThrow(/CENTRAL_ADMIN_ALLOW_INSECURE.*production/s);
    expect(() =>
      assertInsecureParentAllowed({
        NODE_ENV: 'development',
        APP_ENV: 'production',
        CENTRAL_ADMIN_ALLOW_INSECURE: '1',
      })
    ).toThrow(/production/);
  });

  it('allows the flag when APP_ENV is development, and production without the flag', () => {
    expect(() =>
      assertInsecureParentAllowed({ APP_ENV: 'development', CENTRAL_ADMIN_ALLOW_INSECURE: '1' })
    ).not.toThrow();
    expect(() => assertInsecureParentAllowed({ APP_ENV: 'production' })).not.toThrow();
  });
});
