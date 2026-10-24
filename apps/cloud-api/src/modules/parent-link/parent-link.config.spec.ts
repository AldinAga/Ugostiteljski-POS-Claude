import { assertParentLinkConfig } from './parent-link.config';

describe('assertParentLinkConfig: the transport to Centralni admin', () => {
  const token = 'svc-token';

  it('accepts https', () => {
    expect(() =>
      assertParentLinkConfig({
        CENTRAL_ADMIN_URL: 'https://centralni.example.rs',
        CENTRAL_ADMIN_SERVICE_TOKEN: token,
      })
    ).not.toThrow();
  });

  it.each(['http://localhost:4100', 'http://127.0.0.1:4100', 'http://[::1]:4100'])(
    'accepts plain http to this machine (%s)',
    (url) => {
      expect(() =>
        assertParentLinkConfig({ CENTRAL_ADMIN_URL: url, CENTRAL_ADMIN_SERVICE_TOKEN: token })
      ).not.toThrow();
    }
  );

  it('refuses plain http to a LAN host and says how to opt in', () => {
    expect(() =>
      assertParentLinkConfig({
        CENTRAL_ADMIN_URL: 'http://192.168.1.199:4100',
        CENTRAL_ADMIN_SERVICE_TOKEN: token,
      })
    ).toThrow(/CENTRAL_ADMIN_URL.*https.*CENTRAL_ADMIN_ALLOW_INSECURE=1/s);
  });

  it('never echoes the service token in the message', () => {
    try {
      assertParentLinkConfig({
        CENTRAL_ADMIN_URL: 'http://192.168.1.199:4100',
        CENTRAL_ADMIN_SERVICE_TOKEN: 'super-secret-token-value',
      });
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as Error).message).not.toContain('super-secret-token-value');
    }
  });

  it('allows plain http to a LAN host only with the explicit flag (staging)', () => {
    expect(() =>
      assertParentLinkConfig({
        CENTRAL_ADMIN_URL: 'http://192.168.1.199:4100',
        CENTRAL_ADMIN_SERVICE_TOKEN: token,
        CENTRAL_ADMIN_ALLOW_INSECURE: '1',
      })
    ).not.toThrow();
  });

  it('refuses a flag that is set to anything but 1 (no truthy-string accidents)', () => {
    expect(() =>
      assertParentLinkConfig({
        CENTRAL_ADMIN_URL: 'http://192.168.1.199:4100',
        CENTRAL_ADMIN_SERVICE_TOKEN: token,
        CENTRAL_ADMIN_ALLOW_INSECURE: 'true',
      })
    ).toThrow(/https/);
  });

  it('refuses an unparseable URL', () => {
    expect(() =>
      assertParentLinkConfig({
        CENTRAL_ADMIN_URL: 'centralni.example.rs',
        CENTRAL_ADMIN_SERVICE_TOKEN: token,
      })
    ).toThrow(/not a valid URL/);
  });

  it('does not judge an unconfigured link (no URL, or no token): that is the supported "not configured" state', () => {
    expect(() => assertParentLinkConfig({})).not.toThrow();
    expect(() =>
      assertParentLinkConfig({ CENTRAL_ADMIN_URL: 'http://192.168.1.199:4100' })
    ).not.toThrow();
  });
});

describe('assertParentLinkConfig: the insecure flag is never allowed in production', () => {
  const base = {
    CENTRAL_ADMIN_URL: 'http://192.168.1.199:4100',
    CENTRAL_ADMIN_SERVICE_TOKEN: 'svc-token',
    CENTRAL_ADMIN_ALLOW_INSECURE: '1',
  };

  it.each([{ NODE_ENV: 'production' }, { APP_ENV: 'production' }])(
    'refuses to start with the flag when %o',
    (envs) => {
      expect(() => assertParentLinkConfig({ ...base, ...envs })).toThrow(
        /CENTRAL_ADMIN_ALLOW_INSECURE.*production/s
      );
    }
  );

  it('refuses even when the URL is https or the link is unconfigured (the flag itself is the fault)', () => {
    expect(() =>
      assertParentLinkConfig({
        ...base,
        CENTRAL_ADMIN_URL: 'https://centralni.example.rs',
        NODE_ENV: 'production',
      })
    ).toThrow(/production/);
    expect(() =>
      assertParentLinkConfig({ CENTRAL_ADMIN_ALLOW_INSECURE: '1', NODE_ENV: 'production' })
    ).toThrow(/production/);
  });

  it('still accepts https in production when the flag is absent', () => {
    expect(() =>
      assertParentLinkConfig({
        CENTRAL_ADMIN_URL: 'https://centralni.example.rs',
        CENTRAL_ADMIN_SERVICE_TOKEN: 'svc-token',
        NODE_ENV: 'production',
      })
    ).not.toThrow();
  });

  it('allows the flag outside production (staging runs NODE_ENV=development)', () => {
    expect(() => assertParentLinkConfig({ ...base, NODE_ENV: 'development' })).not.toThrow();
  });
});
