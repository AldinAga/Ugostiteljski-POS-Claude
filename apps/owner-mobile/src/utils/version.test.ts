import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Guards the fix for the hardcoded "0.1.0 (Phase 0)" string that used to be
 * typed directly into SettingsScreen. The version must come from app.json's
 * `expo.version` (exposed as Constants.expoConfig.version), so it can never
 * again disagree with what was actually shipped.
 */

const expoConfig: { value: unknown } = { value: null };

vi.mock('expo-constants', () => ({
  default: {
    get expoConfig() {
      return expoConfig.value;
    },
  },
}));

async function loadVersion() {
  vi.resetModules();
  return import('./version');
}

beforeEach(() => {
  expoConfig.value = null;
});

describe('appVersion', () => {
  it('reads the version from expo config, not a literal in a screen', async () => {
    expoConfig.value = { version: '1.4.2' };
    const { appVersion } = await loadVersion();
    expect(appVersion()).toBe('1.4.2');
  });

  it('never returns the old hardcoded "Phase 0" string', async () => {
    expoConfig.value = { version: '2.0.0' };
    const { appVersionLabel } = await loadVersion();
    expect(appVersionLabel()).not.toContain('Phase 0');
  });

  it('falls back to the APP_VERSION constant when expo config is unavailable', async () => {
    expoConfig.value = null;
    const { appVersion } = await loadVersion();
    expect(appVersion()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('ignores an empty version string and falls back', async () => {
    expoConfig.value = { version: '' };
    const { appVersion } = await loadVersion();
    expect(appVersion()).not.toBe('');
  });
});

describe('appVersionLabel', () => {
  it('appends the iOS build number when present', async () => {
    expoConfig.value = { version: '1.0.0', ios: { buildNumber: '42' } };
    const { appVersionLabel } = await loadVersion();
    expect(appVersionLabel()).toBe('1.0.0 (42)');
  });

  it('falls back to the Android versionCode', async () => {
    expoConfig.value = { version: '1.0.0', android: { versionCode: 17 } };
    const { appVersionLabel } = await loadVersion();
    expect(appVersionLabel()).toBe('1.0.0 (17)');
  });

  it('omits the parenthetical when no build number is configured', async () => {
    expoConfig.value = { version: '1.0.0' };
    const { appVersionLabel } = await loadVersion();
    expect(appVersionLabel()).toBe('1.0.0');
  });
});
