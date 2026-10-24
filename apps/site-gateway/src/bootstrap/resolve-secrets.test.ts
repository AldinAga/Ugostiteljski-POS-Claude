import { describe, it, expect, beforeEach, vi } from 'vitest';

const getMany = vi.fn();

vi.mock('@pos/config', () => ({
  createSecretsProvider: vi.fn(() => ({ getMany })),
}));

// Imported AFTER the mock, per vitest hoisting semantics for vi.mock.
const { resolveGatewaySecrets } = await import('./resolve-secrets.js');

describe('resolveGatewaySecrets', () => {
  const originalEnv = { ...process.env };
  const SECRET_KEYS = [
    'DEVICE_CREDENTIAL',
    'GATEWAY_ADMIN_TOKEN',
    'CENTRAL_ADMIN_ROOT_KEYSET',
    'EMPLOYEE_ASSERTION_PUBLIC_KEY',
    'UPDATE_TRUSTED_PUBLIC_KEY',
  ] as const;

  beforeEach(() => {
    getMany.mockReset();
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
    for (const key of SECRET_KEYS) delete process.env[key];
    delete process.env.SECRETS_PROVIDER;
  });

  it('merges resolved secrets into process.env', async () => {
    getMany.mockResolvedValue({
      DEVICE_CREDENTIAL: 'resolved-credential',
      UPDATE_TRUSTED_PUBLIC_KEY: 'resolved-pubkey',
    });

    await resolveGatewaySecrets();

    expect(process.env.DEVICE_CREDENTIAL).toBe('resolved-credential');
    expect(process.env.UPDATE_TRUSTED_PUBLIC_KEY).toBe('resolved-pubkey');
  });

  it('does not override an env var already set (operator override wins)', async () => {
    process.env.DEVICE_CREDENTIAL = 'already-set';
    getMany.mockResolvedValue({ DEVICE_CREDENTIAL: 'from-provider' });

    await resolveGatewaySecrets();

    expect(process.env.DEVICE_CREDENTIAL).toBe('already-set');
  });

  it('never throws when every secret is unresolved (unpaired Gateway is a normal state)', async () => {
    getMany.mockResolvedValue({});

    await expect(resolveGatewaySecrets()).resolves.toBeUndefined();
    for (const key of SECRET_KEYS) {
      expect(process.env[key]).toBeUndefined();
    }
  });
});
