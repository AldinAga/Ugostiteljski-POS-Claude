import { describe, it, expect, beforeEach, vi } from 'vitest';

const getMany = vi.fn();

vi.mock('@pos/config', () => ({
  createSecretsProvider: vi.fn(() => ({ getMany })),
}));

const { resolveWorkerSecrets, SECRET_KEYS } = await import('./resolve-secrets.js');

describe('resolveWorkerSecrets', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    getMany.mockReset();
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
    for (const key of SECRET_KEYS) delete process.env[key];
  });

  it('merges resolved secrets into process.env', async () => {
    getMany.mockResolvedValue({
      DATABASE_URL: 'postgres://resolved',
      REDIS_URL: 'redis://resolved',
    });

    await resolveWorkerSecrets();

    expect(process.env.DATABASE_URL).toBe('postgres://resolved');
    expect(process.env.REDIS_URL).toBe('redis://resolved');
  });

  it('does not override an env var already set (operator override wins)', async () => {
    process.env.DATABASE_URL = 'postgres://already-set';
    getMany.mockResolvedValue({ DATABASE_URL: 'postgres://from-provider' });

    await resolveWorkerSecrets();

    expect(process.env.DATABASE_URL).toBe('postgres://already-set');
  });

  it('never throws when nothing resolves (both DB and Redis are optional for this service)', async () => {
    getMany.mockResolvedValue({});

    await expect(resolveWorkerSecrets()).resolves.toBeUndefined();
    for (const key of SECRET_KEYS) {
      expect(process.env[key]).toBeUndefined();
    }
  });
});
