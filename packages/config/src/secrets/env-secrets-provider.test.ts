import { describe, it, expect } from 'vitest';
import { EnvSecretsProvider } from './env-secrets-provider.js';

describe('EnvSecretsProvider', () => {
  it('get() reads from the provided (mocked) env, not real process.env', async () => {
    const provider = new EnvSecretsProvider({ MY_SECRET: 'from-mocked-env' });
    await expect(provider.get('MY_SECRET')).resolves.toBe('from-mocked-env');
  });

  it('get() returns undefined for a key that does not exist', async () => {
    const provider = new EnvSecretsProvider({ SET_KEY: 'value' });
    await expect(provider.get('UNSET_KEY')).resolves.toBeUndefined();
  });

  it('getMany() returns a record with a value per requested key, undefined when absent', async () => {
    const provider = new EnvSecretsProvider({
      DATABASE_URL: 'postgres://mock',
      JWT_SECRET: 'mock-jwt-secret',
    });

    const result = await provider.getMany(['DATABASE_URL', 'JWT_SECRET', 'MISSING_KEY']);

    expect(result).toEqual({
      DATABASE_URL: 'postgres://mock',
      JWT_SECRET: 'mock-jwt-secret',
      MISSING_KEY: undefined,
    });
  });

  it('defaults to process.env when no env is passed', async () => {
    const original = process.env.CONFIG_TEST_ENV_PROVIDER_KEY;
    process.env.CONFIG_TEST_ENV_PROVIDER_KEY = 'value-from-real-process-env';
    try {
      const provider = new EnvSecretsProvider();
      await expect(provider.get('CONFIG_TEST_ENV_PROVIDER_KEY')).resolves.toBe(
        'value-from-real-process-env'
      );
    } finally {
      if (original === undefined) {
        delete process.env.CONFIG_TEST_ENV_PROVIDER_KEY;
      } else {
        process.env.CONFIG_TEST_ENV_PROVIDER_KEY = original;
      }
    }
  });

  it('getManyAsSecrets() wraps resolved values in SecretString and leaves missing keys undefined', async () => {
    const provider = new EnvSecretsProvider({ JWT_SECRET: 'wrap-me' });
    const result = await provider.getManyAsSecrets(['JWT_SECRET', 'MISSING']);

    expect(result.JWT_SECRET?.reveal()).toBe('wrap-me');
    expect(result.JWT_SECRET?.toString()).toBe('[REDACTED]');
    expect(result.MISSING).toBeUndefined();
  });
});
