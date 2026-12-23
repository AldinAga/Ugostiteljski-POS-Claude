import { assertNoStagingSettingsInProduction } from './production-guard';
import { parseConfig, EnvConfig } from './config.schema';

const DEMO_TOKEN = 'd'.repeat(40);
const CLEAN_DB = 'postgresql://pos_app:S7rong-Passw0rd-Value@postgres:5432/ugostiteljski_pos';
const STRONG = 'Zq8-vN3-Lp7-Rt2-Kd9-Wm4-Xc6-Hb1-Yf5';
const CLEAN_SECRETS = {
  JWT_SECRET: STRONG,
  CSRF_SECRET: STRONG + 'c',
  GUEST_QR_SECRET: STRONG + 'g',
};

function baseEnv(overrides: Partial<EnvConfig> = {}): EnvConfig {
  return {
    APP_ENV: 'production',
    DATABASE_URL: CLEAN_DB,
    JWT_SECRET: STRONG,
    CSRF_SECRET: STRONG + 'c',
    GUEST_QR_SECRET: STRONG + 'g',
    LOG_LEVEL: 'info',
    PUBLIC_BASE_URL: 'https://api.example.test',
    PIN_LOOKUP_KEY: 'k7Qz-pin-lookup-9fA3-0123456789abcdef-Xw',
    ...overrides,
  };
}

describe('production refuses weak secrets and a local or test database (names only)', () => {
  const prod = (over: Record<string, string | undefined>) => {
    const env: Record<string, string | undefined> = {
      APP_ENV: 'production',
      DATABASE_URL: CLEAN_DB,
      JWT_SECRET: STRONG,
      CSRF_SECRET: STRONG + 'c',
      GUEST_QR_SECRET: STRONG + 'g',
      PIN_LOOKUP_KEY: STRONG + 'p',
      ...over,
    };
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
    assertNoStagingSettingsInProduction(env);
  };

  it('accepts a strong production environment', () => {
    expect(() => prod({})).not.toThrow();
  });

  it.each([
    ['JWT_SECRET', 'short'],
    ['JWT_SECRET', 'dev-only-insecure-default-secret-change-in-production'],
    ['CSRF_SECRET', 'dev-only-insecure-csrf-secret-change-in-production'],
    ['GUEST_QR_SECRET', 'a'.repeat(31)],
    ['PIN_LOOKUP_KEY', 'please-change-me-please-change-me-please'],
  ])('refuses a weak %s', (name, value) => {
    expect(() => prod({ [name]: value })).toThrow(new RegExp(`${name} \\(weak or placeholder\\)`));
  });

  it.each([
    [
      'a local host',
      'postgresql://pos_app:S7rong-Passw0rd-Value@localhost:5432/pos',
      'DATABASE_URL (local host)',
    ],
    [
      'an IPv6 loopback',
      'postgresql://pos_app:S7rong-Passw0rd-Value@[::1]:5432/pos',
      'DATABASE_URL (local host)',
    ],
    [
      'a test database',
      'postgresql://pos_app:S7rong-Passw0rd-Value@db:5432/pos_test',
      'DATABASE_URL (test database)',
    ],
    [
      'the default postgres password',
      'postgresql://postgres:postgres@db:5432/pos',
      'DATABASE_URL (weak or empty password)',
    ],
    [
      'an empty password',
      'postgresql://pos_app@db:5432/pos',
      'DATABASE_URL (weak or empty password)',
    ],
    ['something that is not a URL', 'not a url', 'DATABASE_URL (not a valid URL)'],
  ])('refuses %s', (_label, url, named) => {
    expect(() => prod({ DATABASE_URL: url })).toThrow(named);
  });

  it.each(['JWT_SECRET', 'CSRF_SECRET', 'GUEST_QR_SECRET'])(
    'refuses production with %s not set at all (NODE_ENV only, no APP_ENV)',
    (name) => {
      const env: Record<string, string | undefined> = {
        NODE_ENV: 'production',
        DATABASE_URL: CLEAN_DB,
        JWT_SECRET: STRONG,
        CSRF_SECRET: STRONG + 'c',
        GUEST_QR_SECRET: STRONG + 'g',
        PIN_LOOKUP_KEY: STRONG + 'p',
      };
      delete env[name];
      expect(() => assertNoStagingSettingsInProduction(env)).toThrow(`${name} (unset)`);
    }
  );

  it.each([
    ['PIN_LOOKUP_KEY', 'change_me_change_me_change_me_change_me'],
    ['JWT_SECRET', 'CHANGE_ME_change_me_change_me_change_me'],
    ['CSRF_SECRET', 'ugpos_dev_secret_ugpos_dev_secret_xxxx'],
  ])('catches a placeholder spelled with underscores: %s', (name, value) => {
    expect(() => prod({ [name]: value })).toThrow(new RegExp(`${name} \\(weak or placeholder\\)`));
  });

  it.each(['ugpos_dev_secret', 'ugpos_redis_secret', 'Change_Me_Please_1'])(
    'a long enough placeholder database password is still refused: %s',
    (pw) => {
      expect(() => prod({ DATABASE_URL: `postgresql://pos_app:${pw}@db:5432/pos` })).toThrow(
        'DATABASE_URL (weak or empty password)'
      );
    }
  );

  it.each([
    ['a local host', 'redis://:An0ther-Strong-Value@localhost:6379/0', 'REDIS_URL (local host)'],
    ['an IPv6 loopback', 'redis://:An0ther-Strong-Value@[::1]:6379/0', 'REDIS_URL (local host)'],
    ['no password', 'redis://redis:6379/0', 'REDIS_URL (no password)'],
    [
      'a placeholder password',
      'redis://:ugpos_redis_secret@redis:6379/0',
      'REDIS_URL (weak password)',
    ],
  ])('refuses a REDIS_URL with %s', (_label, url, named) => {
    expect(() => prod({ REDIS_URL: url })).toThrow(named);
  });

  it('accepts a good REDIS_URL and an unset one (Redis is optional here)', () => {
    expect(() => prod({ REDIS_URL: 'redis://:An0ther-Strong-Value@redis:6379/0' })).not.toThrow();
    expect(() => prod({})).not.toThrow();
  });

  it.each([
    [
      'a ?host= query that points at localhost',
      'postgresql://pos_app:S7rong-Passw0rd-Value@db.internal:5432/pos?host=127.0.0.1',
      'DATABASE_URL (local host)',
    ],
    [
      'the last of two ?host= values',
      'postgresql://pos_app:S7rong-Passw0rd-Value@db.internal:5432/pos?host=db2.internal&host=localhost',
      'DATABASE_URL (local host)',
    ],
    [
      'an empty host, which pg sends to PGHOST or localhost',
      'postgres:///pos?user=pos_app&password=S7rong-Passw0rd-Value',
      'DATABASE_URL (no host',
    ],
    [
      'a weak ?password= that overrides the URL password',
      'postgresql://pos_app:S7rong-Passw0rd-Value@db.internal:5432/pos?password=short',
      'DATABASE_URL (weak or empty password)',
    ],
  ])('refuses a DATABASE_URL with %s', (_label, url, named) => {
    expect(() => prod({ DATABASE_URL: url })).toThrow(named);
  });

  it('accepts a real ?host= and a strong ?password= in the query', () => {
    expect(() =>
      prod({ DATABASE_URL: 'postgres:///pos?host=db.internal&password=S7rong-Passw0rd-Value' })
    ).not.toThrow();
  });

  it.each([
    [
      'an empty host (ioredis then connects to localhost)',
      'redis:///0?password=An0ther-Strong-Value',
      'REDIS_URL (no host',
    ],
    [
      'an empty host with a ?host= that is local',
      'redis:///0?host=127.0.0.1&password=An0ther-Strong-Value',
      'REDIS_URL (local host)',
    ],
  ])('refuses a REDIS_URL with %s', (_label, url, named) => {
    expect(() => prod({ REDIS_URL: url })).toThrow(named);
  });

  it('accepts an empty Redis hostname when ?host= names a real host (ioredis uses it)', () => {
    expect(() =>
      prod({ REDIS_URL: 'redis:///0?host=redis.internal&password=An0ther-Strong-Value' })
    ).not.toThrow();
  });

  const GOOD = 'S7rong-Passw0rd-Value';
  it.each([
    [
      'the last duplicate ?host= (localhost last)',
      `postgresql://u:${GOOD}@db.internal/pos?host=db2.internal&host=localhost`,
    ],
    ['a unix socket host in the URL', `postgresql://u:${GOOD}@%2Fvar%2Frun%2Fpostgresql/pos`],
    ['a unix socket in ?host=', `postgresql://u:${GOOD}@db.internal/pos?host=/var/run/postgresql`],
    ['the socket: URL form', 'socket:/var/run/postgresql?db=pos'],
    ['the socket path form', '/var/run/postgresql pos'],
  ])('refuses %s', (_label, url) => {
    expect(() => prod({ DATABASE_URL: url })).toThrow(
      /DATABASE_URL \((local host|unix socket|weak)/
    );
  });

  it.each([
    [
      'the last duplicate ?host= wins, a real host last',
      `postgresql://u:${GOOD}@localhost/pos?host=localhost&host=db.internal`,
    ],
    ['an empty ?host= falls back to the URL host', `postgresql://u:${GOOD}@db.internal/pos?host=`],
    ['?hostaddr= is ignored by pg', `postgresql://u:${GOOD}@db.internal/pos?hostaddr=127.0.0.1`],
    [
      '?database= is ignored (the path is the database)',
      `postgresql://u:${GOOD}@db.internal/pos?database=pos_test`,
    ],
    [
      '?dbname= is ignored (the path is the database)',
      `postgresql://u:${GOOD}@db.internal/pos?dbname=pos_test`,
    ],
  ])('accepts %s, as pg does', (_label, url) => {
    expect(() => prod({ DATABASE_URL: url })).not.toThrow();
  });

  it('judges the database from the path even when a decoy ?database= is real', () => {
    expect(() =>
      prod({ DATABASE_URL: `postgresql://u:${GOOD}@db.internal/pos_test?database=pos` })
    ).toThrow('DATABASE_URL (test database)');
  });

  it('decodes a percent-encoded host before judging it (%6Cocalhost is localhost)', () => {
    expect(() => prod({ DATABASE_URL: `postgresql://u:${GOOD}@%6Cocalhost/pos` })).toThrow(
      'DATABASE_URL (local host)'
    );
  });

  it('does not print a secret, a password or a host', () => {
    let message = '';
    try {
      prod({
        JWT_SECRET: 'weaksecretvalue',
        DATABASE_URL: 'postgresql://pos_app:abc123@secret-host.internal:5432/pos_test',
      });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('JWT_SECRET');
    for (const leaked of ['weaksecretvalue', 'abc123', 'secret-host']) {
      expect(message).not.toContain(leaked);
    }
  });

  it('leaves non-production environments alone (the NAS stack runs development)', () => {
    expect(() =>
      assertNoStagingSettingsInProduction({
        APP_ENV: 'development',
        NODE_ENV: 'development',
        JWT_SECRET: 'x',
        DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/test',
      })
    ).not.toThrow();
  });
});

describe('assertNoStagingSettingsInProduction', () => {
  it.each([
    ['APP_ENV', { APP_ENV: 'production' }],
    ['NODE_ENV', { NODE_ENV: 'production' }],
  ])('refuses LEGACY_PIN_LOGIN_ENABLED=true when %s is production', (_name, env) => {
    expect(() =>
      assertNoStagingSettingsInProduction({ ...env, LEGACY_PIN_LOGIN_ENABLED: 'true' })
    ).toThrow(/Refusing to start: LEGACY_PIN_LOGIN_ENABLED=true/);
  });

  it.each([
    ['APP_ENV', { APP_ENV: 'production' }],
    ['NODE_ENV', { NODE_ENV: 'production' }],
  ])('refuses a DEMO_ADMIN_TOKEN when %s is production', (_name, env) => {
    expect(() =>
      assertNoStagingSettingsInProduction({ ...env, DEMO_ADMIN_TOKEN: DEMO_TOKEN })
    ).toThrow(/DEMO_ADMIN_TOKEN \(set\)/);
  });

  it('refuses a DEMO_ADMIN_TOKEN that is too short to be usable, since it still marks a demo file', () => {
    expect(() =>
      assertNoStagingSettingsInProduction({ APP_ENV: 'production', DEMO_ADMIN_TOKEN: 'short' })
    ).toThrow(/DEMO_ADMIN_TOKEN/);
  });

  it('names every offending setting in one message', () => {
    let message = '';
    try {
      assertNoStagingSettingsInProduction({
        APP_ENV: 'production',
        LEGACY_PIN_LOGIN_ENABLED: 'true',
        DEMO_ADMIN_TOKEN: DEMO_TOKEN,
      });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('LEGACY_PIN_LOGIN_ENABLED=true');
    expect(message).toContain('DEMO_ADMIN_TOKEN');
    expect(message).not.toContain(DEMO_TOKEN);
  });

  it('refuses TRUE and padded values, which look like an operator typo for the same intent', () => {
    expect(() =>
      assertNoStagingSettingsInProduction({
        APP_ENV: 'production',
        LEGACY_PIN_LOGIN_ENABLED: ' TRUE ',
      })
    ).toThrow(/LEGACY_PIN_LOGIN_ENABLED=true/);
  });

  it.each(['development', 'staging', 'test'])(
    'lets staging settings through when APP_ENV is %s (the NAS stack runs this way)',
    (appEnv) => {
      expect(() =>
        assertNoStagingSettingsInProduction({
          APP_ENV: appEnv,
          NODE_ENV: 'development',
          LEGACY_PIN_LOGIN_ENABLED: 'true',
          DEMO_ADMIN_TOKEN: DEMO_TOKEN,
        })
      ).not.toThrow();
    }
  );

  it.each([
    [{}],
    [{ LEGACY_PIN_LOGIN_ENABLED: 'false' }],
    [{ LEGACY_PIN_LOGIN_ENABLED: '' }],
    [{ DEMO_ADMIN_TOKEN: '' }],
    [{ DEMO_ADMIN_TOKEN: '   ' }],
  ])('lets a clean production environment through: %j', (extra) => {
    expect(() =>
      assertNoStagingSettingsInProduction({
        APP_ENV: 'production',
        NODE_ENV: 'production',
        ...CLEAN_SECRETS,
        ...extra,
      })
    ).not.toThrow();
  });
});

describe('parseConfig refuses staging settings in production (the real start path)', () => {
  it('parses a clean production environment', () => {
    expect(parseConfig(baseEnv()).appEnv).toBe('production');
  });

  it('throws the guard message for LEGACY_PIN_LOGIN_ENABLED=true, not a schema error', () => {
    expect(() => parseConfig(baseEnv({ LEGACY_PIN_LOGIN_ENABLED: 'true' }))).toThrow(
      /Refusing to start: LEGACY_PIN_LOGIN_ENABLED=true/
    );
  });

  it('throws for a DEMO_ADMIN_TOKEN, also when only NODE_ENV says production', () => {
    expect(() =>
      parseConfig(
        baseEnv({ APP_ENV: 'development', NODE_ENV: 'production', DEMO_ADMIN_TOKEN: DEMO_TOKEN })
      )
    ).toThrow(/DEMO_ADMIN_TOKEN/);
  });

  it('throws for a local test database and a weak secret, through parseConfig itself', () => {
    expect(() =>
      parseConfig(baseEnv({ DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/test' }))
    ).toThrow(/DATABASE_URL \(local host\)/);
    expect(() => parseConfig(baseEnv({ JWT_SECRET: 'changeme' }))).toThrow(
      /JWT_SECRET \(weak or placeholder\)/
    );
  });

  it('still parses the staging combination the NAS compose uses', () => {
    const config = parseConfig(
      baseEnv({
        APP_ENV: 'development',
        NODE_ENV: 'development',
        LEGACY_PIN_LOGIN_ENABLED: 'true',
        DEMO_ADMIN_TOKEN: DEMO_TOKEN,
      })
    );
    expect(config.auth.legacyPinLoginEnabled).toBe(true);
  });
});
