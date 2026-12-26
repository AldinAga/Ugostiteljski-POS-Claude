import { parseConfig, EnvConfig } from './config.schema';

function baseEnv(overrides: Partial<EnvConfig> = {}): EnvConfig {
  return {
    APP_ENV: 'test',
    DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/test',
    LOG_LEVEL: 'debug',
    PUBLIC_BASE_URL: 'http://localhost:3000',
    PIN_LOOKUP_KEY: 'test-pin-lookup-key-0123456789abcdef',
    ...overrides,
  };
}

describe('parseConfig — CORS origin parsing', () => {
  it('defaults to the local dev ports of admin-web, pos-web and kds-web when CORS_ORIGINS is unset', () => {
    const config = parseConfig(baseEnv());
    expect(config.corsOrigins).toEqual([
      'http://localhost:3000',
      'http://localhost:3001',
      'http://localhost:3003',
    ]);
  });

  it('parses a single origin from CORS_ORIGINS', () => {
    const config = parseConfig(baseEnv({ CORS_ORIGINS: 'https://admin.example.com' }));
    expect(config.corsOrigins).toEqual(['https://admin.example.com']);
  });

  it('parses multiple comma-separated origins from CORS_ORIGINS', () => {
    const config = parseConfig(
      baseEnv({
        CORS_ORIGINS: 'https://admin.example.com,https://pos.example.com,https://kds.example.com',
      })
    );
    expect(config.corsOrigins).toEqual([
      'https://admin.example.com',
      'https://pos.example.com',
      'https://kds.example.com',
    ]);
  });

  it('trims whitespace around comma-separated origins', () => {
    const config = parseConfig(
      baseEnv({ CORS_ORIGINS: ' https://admin.example.com , https://pos.example.com ' })
    );
    expect(config.corsOrigins).toEqual(['https://admin.example.com', 'https://pos.example.com']);
  });

  it('drops empty entries produced by trailing/duplicate commas', () => {
    const config = parseConfig(baseEnv({ CORS_ORIGINS: 'https://admin.example.com,,' }));
    expect(config.corsOrigins).toEqual(['https://admin.example.com']);
  });

  it('treats an empty CORS_ORIGINS string as unset and falls back to the dev default', () => {
    const config = parseConfig(baseEnv({ CORS_ORIGINS: '' }));
    expect(config.corsOrigins).toEqual([
      'http://localhost:3000',
      'http://localhost:3001',
      'http://localhost:3003',
    ]);
  });
});

describe('parseConfig — tenant JWT config', () => {
  it('leaves jwt.secret undefined when JWT_SECRET is unset, so dev/CI still parses', () => {
    // The production requirement is enforced by AuthModule's module-level
    // fail-fast, not here — see the comment on `jwt` in config.schema.ts.
    const config = parseConfig(baseEnv());
    expect(config.jwt.secret).toBeUndefined();
  });

  it('treats an empty JWT_SECRET as unset rather than failing .min(1)', () => {
    const config = parseConfig(baseEnv({ JWT_SECRET: '' }));
    expect(config.jwt.secret).toBeUndefined();
  });

  it('surfaces JWT_SECRET when set', () => {
    const config = parseConfig(baseEnv({ JWT_SECRET: 'a-real-secret' }));
    expect(config.jwt.secret).toBe('a-real-secret');
  });

  it('defaults jwt.accessTtlSeconds to 900 when JWT_ACCESS_TTL_SECONDS is unset', () => {
    expect(parseConfig(baseEnv()).jwt.accessTtlSeconds).toBe(900);
  });

  it('parses JWT_ACCESS_TTL_SECONDS as an integer number of seconds', () => {
    expect(parseConfig(baseEnv({ JWT_ACCESS_TTL_SECONDS: '3600' })).jwt.accessTtlSeconds).toBe(
      3600
    );
  });

  it('rejects a non-numeric JWT_ACCESS_TTL_SECONDS instead of coercing it to NaN', () => {
    expect(() => parseConfig(baseEnv({ JWT_ACCESS_TTL_SECONDS: 'abc' }))).toThrow();
  });

  it('rejects a "900s"-style JWT_ACCESS_TTL_SECONDS, which parseInt would truncate to 900 silently', () => {
    // parseInt('900s') === 900, so the value would look fine — but the units
    // suffix means the operator misunderstood the variable, and a value like
    // '15m' would silently become 15 SECONDS. Reject the whole shape.
    expect(() => parseConfig(baseEnv({ JWT_ACCESS_TTL_SECONDS: '15m' }))).toThrow();
  });

  it('rejects a zero or negative TTL', () => {
    expect(() => parseConfig(baseEnv({ JWT_ACCESS_TTL_SECONDS: '0' }))).toThrow();
    expect(() => parseConfig(baseEnv({ JWT_ACCESS_TTL_SECONDS: '-5' }))).toThrow();
  });
});

describe('parseConfig — auth rollout switches', () => {
  it('keeps login/MFA body tokens enabled by default', () => {
    expect(parseConfig(baseEnv()).auth.omitTokenFromLoginBodyEnabled).toBe(false);
  });

  it('enables body-token omission only for the literal string true', () => {
    expect(
      parseConfig(baseEnv({ AUTH_OMIT_TOKEN_FROM_LOGIN_BODY_ENABLED: 'true' })).auth
        .omitTokenFromLoginBodyEnabled
    ).toBe(true);
    expect(
      parseConfig(baseEnv({ AUTH_OMIT_TOKEN_FROM_LOGIN_BODY_ENABLED: 'false' })).auth
        .omitTokenFromLoginBodyEnabled
    ).toBe(false);
  });
});

describe('parseConfig — proxy identity origins', () => {
  it('pairs every proxy credential with its configured browser origin', () => {
    const config = parseConfig(
      baseEnv({
        PROXY_IDENTITY_POS_WEB: 'pos-secret',
        PROXY_IDENTITY_POS_WEB_ORIGIN: 'http://localhost:8081',
        PROXY_IDENTITY_KDS_WEB: 'kds-secret',
        PROXY_IDENTITY_KDS_WEB_ORIGIN: 'http://localhost:8082',
      })
    );

    expect(config.proxyIdentity.posWeb).toEqual({
      identity: 'pos-secret',
      origin: 'http://localhost:8081',
    });
    expect(config.proxyIdentity.kdsWeb).toEqual({
      identity: 'kds-secret',
      origin: 'http://localhost:8082',
    });
  });

  it('rejects a configured proxy credential without its expected origin', () => {
    expect(() => parseConfig(baseEnv({ PROXY_IDENTITY_POS_WEB: 'pos-secret' }))).toThrow();
  });
});

describe('parseConfig — employee assertion signing key', () => {
  it('reads the assertion key and id from their own variables', () => {
    const config = parseConfig(
      baseEnv({
        EMPLOYEE_ASSERTION_PRIVATE_KEY: 'assertion-priv',
        EMPLOYEE_ASSERTION_KEY_ID: 'ea-1',
      })
    );
    expect(config.employeeAssertion).toEqual({ privateKey: 'assertion-priv', keyId: 'ea-1' });
    // The retired licence key has no config entry left to fall back to.
    expect(config).not.toHaveProperty('entitlement');
  });

  it('leaves the key empty when unset, so the signer refuses instead of using another key', () => {
    const config = parseConfig(baseEnv());
    expect(config.employeeAssertion.privateKey).toBe('');
    expect(config.employeeAssertion.keyId).toBe('default');
  });
});

describe('parseConfig — PIN_LOOKUP_KEY', () => {
  it('accepts a key of at least 32 characters', () => {
    const config = parseConfig(baseEnv({ PIN_LOOKUP_KEY: 'k'.repeat(32) }));
    expect(config.pinLookup.key).toBe('k'.repeat(32));
  });

  it.each([undefined, '', 'k'.repeat(31)])(
    'refuses to start with PIN_LOOKUP_KEY = %j, naming the variable',
    (value) => {
      expect(() => parseConfig(baseEnv({ PIN_LOOKUP_KEY: value }))).toThrow(/PIN_LOOKUP_KEY/);
    }
  );
});

describe('parseConfig — LEGACY_PIN_LOGIN_ENABLED', () => {
  it('is off unless explicitly switched on', () => {
    expect(parseConfig(baseEnv()).auth.legacyPinLoginEnabled).toBe(false);
    expect(
      parseConfig(baseEnv({ LEGACY_PIN_LOGIN_ENABLED: 'false' })).auth.legacyPinLoginEnabled
    ).toBe(false);
    expect(
      parseConfig(baseEnv({ LEGACY_PIN_LOGIN_ENABLED: 'true' })).auth.legacyPinLoginEnabled
    ).toBe(true);
  });
});

describe('parseConfig — TRUST_PROXY_HOPS', () => {
  it('defaults to 0, which keeps X-Forwarded-For ignored', () => {
    expect(parseConfig(baseEnv()).trustProxyHops).toBe(0);
  });

  it('parses a hop count', () => {
    expect(parseConfig(baseEnv({ TRUST_PROXY_HOPS: '2' })).trustProxyHops).toBe(2);
  });

  it.each(['abc', '1.5', '-1', '11'])('refuses %p instead of silently trusting it', (value) => {
    expect(() => parseConfig(baseEnv({ TRUST_PROXY_HOPS: value }))).toThrow();
  });
});

describe('parseConfig - DEMO_MAIL_ALLOWLIST', () => {
  it('is null (demo e-mail off) when unset', () => {
    expect(parseConfig(baseEnv()).demoMail?.allowlist).toBeNull();
  });

  it('keeps one plain address, lower-cased', () => {
    const config = parseConfig(baseEnv({ DEMO_MAIL_ALLOWLIST: ' Owner@Example.Test ' }));
    expect(config.demoMail?.allowlist).toBe('owner@example.test');
  });

  it.each([
    'a@example.test,b@example.test',
    'Name <a@example.test>',
    'a@example.test;b@example.test',
  ])('turns the exception off for %p instead of widening it', (value) => {
    expect(parseConfig(baseEnv({ DEMO_MAIL_ALLOWLIST: value })).demoMail?.allowlist).toBeNull();
  });
});
