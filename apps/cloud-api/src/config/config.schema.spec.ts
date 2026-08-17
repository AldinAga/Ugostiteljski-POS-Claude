import { parseConfig, EnvConfig } from './config.schema';

function baseEnv(overrides: Partial<EnvConfig> = {}): EnvConfig {
  return {
    APP_ENV: 'test',
    DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/test',
    LOG_LEVEL: 'debug',
    PUBLIC_BASE_URL: 'http://localhost:3000',
    ENTITLEMENT_PRIVATE_KEY: 'priv',
    ENTITLEMENT_KEY_ID: 'key-1',
    ENTITLEMENT_KEY_PUBLIC: 'pub',
    ...overrides,
  };
}

describe('parseConfig — CORS origin parsing', () => {
  it('defaults to the local dev ports of admin-web, central-admin-web, pos-web and kds-web when CORS_ORIGINS is unset', () => {
    const config = parseConfig(baseEnv());
    expect(config.corsOrigins).toEqual([
      'http://localhost:3000',
      'http://localhost:3001',
      'http://localhost:3002',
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
      }),
    );
    expect(config.corsOrigins).toEqual([
      'https://admin.example.com',
      'https://pos.example.com',
      'https://kds.example.com',
    ]);
  });

  it('trims whitespace around comma-separated origins', () => {
    const config = parseConfig(
      baseEnv({ CORS_ORIGINS: ' https://admin.example.com , https://pos.example.com ' }),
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
      'http://localhost:3002',
      'http://localhost:3003',
    ]);
  });
});
