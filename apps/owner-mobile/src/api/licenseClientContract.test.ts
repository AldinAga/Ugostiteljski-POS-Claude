import { describe, expect, it, vi } from 'vitest';

vi.mock('expo-secure-store', () => ({ getItemAsync: vi.fn(async () => null) }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('expo-constants', () => ({ default: { expoConfig: { extra: {} } } }));

import { apiClient } from './client';
import { licenseApi } from './licenseApi';

type Adapter = (cfg: { url?: string }) => Promise<unknown>;
const instance = (apiClient as unknown as { instance: { defaults: { adapter: Adapter } } })
  .instance;

function reply(status: number, data: unknown) {
  instance.defaults.adapter = async (cfg) => {
    const response = { status, data, headers: {}, config: cfg, statusText: '' };
    if (status < 400) return response;
    throw Object.assign(new Error(`HTTP ${status}`), { isAxiosError: true, response, config: cfg });
  };
}

describe('licence client handling (the bodies are written here, not taken from cloud-api)', () => {
  it.each([402, 403])(
    'the client does not sign the owner out on a %i from another route',
    async (status) => {
      const onAuthFailure = vi.fn();
      apiClient.configureAuth({ getTokens: async () => null, onAuthFailure });
      reply(status, { message: 'locked' });
      await expect(apiClient.get('/analytics/summary')).rejects.toBeTruthy();
      expect(onAuthFailure).not.toHaveBeenCalled();
    }
  );

  it('a 401 still signs out', async () => {
    const onAuthFailure = vi.fn();
    apiClient.configureAuth({ getTokens: async () => null, onAuthFailure });
    reply(401, {});
    await expect(apiClient.get('/x')).rejects.toBeTruthy();
    expect(onAuthFailure).toHaveBeenCalledTimes(1);
  });

  it('the client returns an EXPIRED body as data, not as an error', async () => {
    reply(200, {
      state: 'EXPIRED',
      currentPeriodEnd: '2026-12-01T00:00:00Z',
      graceUntil: null,
      modules: [],
      limits: {},
    });
    await expect(licenseApi.status()).resolves.toMatchObject({ state: 'EXPIRED' });
  });
});

describe('the status poll lifts the lock through the client', () => {
  it.each([
    ['VALID', null],
    ['GRACE', null],
    ['EXPIRED', 'licence_blocked'],
  ] as const)('a %s answer leaves lock %s', async (state, expected) => {
    const { setLicenceLock, getLicenceLock } = await import('../licence/licenceLock');
    setLicenceLock('subscription_expired');
    try {
      reply(200, { state, currentPeriodEnd: null, graceUntil: null, modules: [], limits: {} });
      await licenseApi.status();
      expect(getLicenceLock()).toBe(expected);
    } finally {
      setLicenceLock(null);
    }
  });
});

describe('the status poll does not lift the lock without proof', () => {
  it.each([
    ['an empty object', {}, 'subscription_expired'],
    ['SUSPENDED', { state: 'SUSPENDED' }, 'subscription_expired'],
    ['lowercase valid', { state: 'valid' }, 'subscription_expired'],
    // master: NONE swaps the lock to no_entitlement, it never lifts it
    ['NONE', { state: 'NONE' }, 'no_entitlement'],
  ])('%s keeps the lock', async (_name, body, expected) => {
    const { setLicenceLock, getLicenceLock } = await import('../licence/licenceLock');
    setLicenceLock('subscription_expired');
    try {
      reply(200, body);
      await licenseApi.status();
      expect(getLicenceLock()).toBe(expected);
    } finally {
      setLicenceLock(null);
    }
  });
});
