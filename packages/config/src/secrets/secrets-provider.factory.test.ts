import { describe, it, expect } from 'vitest';
import { createSecretsProvider, resolveSecretsProviderKind } from './secrets-provider.factory.js';
import { EnvSecretsProvider } from './env-secrets-provider.js';
import { SsmSecretsProvider } from './ssm-secrets-provider.js';

describe('resolveSecretsProviderKind', () => {
  it('defaults to env when unset', () => {
    expect(resolveSecretsProviderKind(undefined)).toBe('env');
  });

  it('resolves ssm when explicitly set to ssm', () => {
    expect(resolveSecretsProviderKind('ssm')).toBe('ssm');
  });

  it('falls back to env for an unrecognized value rather than throwing', () => {
    expect(resolveSecretsProviderKind('vault')).toBe('env');
  });

  it('falls back to env for the literal string "env"', () => {
    expect(resolveSecretsProviderKind('env')).toBe('env');
  });
});

describe('createSecretsProvider', () => {
  it('returns an EnvSecretsProvider by default (ADR-0022: env is the default)', () => {
    const provider = createSecretsProvider({ kind: undefined, env: {} });
    expect(provider).toBeInstanceOf(EnvSecretsProvider);
  });

  it('returns an EnvSecretsProvider when kind is "env"', () => {
    const provider = createSecretsProvider({ kind: 'env', env: {} });
    expect(provider).toBeInstanceOf(EnvSecretsProvider);
  });

  it('returns an SsmSecretsProvider when kind is "ssm" and project/environment are given', () => {
    const provider = createSecretsProvider({
      kind: 'ssm',
      ssm: { project: 'pos-system', environment: 'production' },
    });
    expect(provider).toBeInstanceOf(SsmSecretsProvider);
  });

  it('throws when kind is "ssm" but project/environment are missing', () => {
    expect(() => createSecretsProvider({ kind: 'ssm' })).toThrow(/project, environment/);
  });

  it('does not read real process.env.SECRETS_PROVIDER when kind is explicitly passed', () => {
    const original = process.env.SECRETS_PROVIDER;
    process.env.SECRETS_PROVIDER = 'ssm';
    try {
      const provider = createSecretsProvider({ kind: 'env', env: {} });
      expect(provider).toBeInstanceOf(EnvSecretsProvider);
    } finally {
      if (original === undefined) delete process.env.SECRETS_PROVIDER;
      else process.env.SECRETS_PROVIDER = original;
    }
  });
});
