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

describe('hard lock', () => {
  it.each([402, 403])('a %i from another route does not sign the owner out', async (status) => {
    const onAuthFailure = vi.fn();
    apiClient.configureAuth({ getTokens: async () => null, onAuthFailure });
    reply(status, { message: 'locked' });
    await expect(apiClient.get('/analytics/summary')).rejects.toBeTruthy();
    expect(onAuthFailure).not.toHaveBeenCalled();
  });

  it('a 401 still signs out', async () => {
    const onAuthFailure = vi.fn();
    apiClient.configureAuth({ getTokens: async () => null, onAuthFailure });
    reply(401, {});
    await expect(apiClient.get('/x')).rejects.toBeTruthy();
    expect(onAuthFailure).toHaveBeenCalledTimes(1);
  });

  it('the licence status itself loads under a hard lock (EXPIRED body)', async () => {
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
