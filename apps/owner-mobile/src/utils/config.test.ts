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
