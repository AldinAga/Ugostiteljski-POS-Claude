import { assertNoStagingSettingsInProduction } from './production-guard';
import { parseConfig, EnvConfig } from './config.schema';

const DEMO_TOKEN = 'd'.repeat(40);

function baseEnv(overrides: Partial<EnvConfig> = {}): EnvConfig {
  return {
    APP_ENV: 'production',
    DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/test',
    LOG_LEVEL: 'info',
    PUBLIC_BASE_URL: 'https://api.example.test',
    PIN_LOOKUP_KEY: 'test-pin-lookup-key-0123456789abcdef',
    ...overrides,
  };
}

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
