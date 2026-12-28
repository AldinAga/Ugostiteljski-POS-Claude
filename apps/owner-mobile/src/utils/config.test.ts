import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('expo-constants', () => ({ default: { expoConfig: { extra: {} } } }));

async function load() {
  vi.resetModules();
  return (await import('./config')).config;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('licence feature flag', () => {
  it('is OFF by default, so production builds do not show the screen', async () => {
    vi.stubEnv('EXPO_PUBLIC_FEATURE_LICENSE', '');
    expect((await load()).features.license).toBe(false);
  });
  it('only the exact string "true" turns it on', async () => {
    vi.stubEnv('EXPO_PUBLIC_FEATURE_LICENSE', '1');
    expect((await load()).features.license).toBe(false);
    vi.stubEnv('EXPO_PUBLIC_FEATURE_LICENSE', 'true');
    expect((await load()).features.license).toBe(true);
  });
});

describe('produkcijski build', () => {
  it('ruši učitavanje kada API URL nije podešen', async () => {
    vi.stubEnv('EXPO_PUBLIC_APP_ENV', 'production');
    vi.stubEnv('EXPO_PUBLIC_API_URL', '');
    vi.stubEnv('EXPO_PUBLIC_EAS_PROJECT_ID', '11111111-2222-3333-4444-555555555555');
    await expect(load()).rejects.toThrow(/EXPO_PUBLIC_API_URL/);
  });
});

describe('web izvoz (EXPO_PUBLIC_WEB_BUILD=1)', () => {
  it('config.ts prihvata /api/backend u produkciji bez EAS project id-a', async () => {
    vi.stubEnv('EXPO_PUBLIC_APP_ENV', 'production');
    vi.stubEnv('EXPO_PUBLIC_WEB_BUILD', '1');
    vi.stubEnv('EXPO_PUBLIC_API_URL', '/api/backend');
    vi.stubEnv('EXPO_PUBLIC_EAS_PROJECT_ID', '');
    expect((await load()).api.baseUrl).toBe('/api/backend');
  });
  it('nativni production build (bez oznake) odbija relativnu adresu', async () => {
    vi.stubEnv('EXPO_PUBLIC_APP_ENV', 'production');
    vi.stubEnv('EXPO_PUBLIC_WEB_BUILD', '');
    vi.stubEnv('EXPO_PUBLIC_API_URL', '/api/backend');
    await expect(load()).rejects.toThrow(/produkcijska konfiguracija/);
  });
});
