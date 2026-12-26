import { describe, expect, it, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertProductionConfig } from './utils/productionConfig';

const root = join(__dirname, '..');

describe('eas.json', () => {
  const eas = JSON.parse(readFileSync(join(root, 'eas.json'), 'utf8'));
  it('has development, preview and production profiles', () => {
    expect(Object.keys(eas.build).sort()).toEqual(['development', 'preview', 'production']);
  });
  it('preview is an internal APK / internal iOS build', () => {
    expect(eas.build.preview.distribution).toBe('internal');
    expect(eas.build.preview.android.buildType).toBe('apk');
  });
  it('production builds a store app bundle', () => {
    expect(eas.build.production.android.buildType).toBe('app-bundle');
  });
});

describe('eas.json produkcijski API', () => {
  const eas = JSON.parse(readFileSync(join(root, 'eas.json'), 'utf8'));
  it.each(['preview', 'production'])(
    '%s EXPO_PUBLIC_API_URL prolazi assertProductionConfig',
    (profile) => {
      const url = eas.build[profile].env.EXPO_PUBLIC_API_URL;
      expect(() =>
        assertProductionConfig(
          {
            EAS_BUILD_PROFILE: 'production',
            EXPO_PUBLIC_API_URL: url,
            EXPO_PUBLIC_EAS_PROJECT_ID: '11111111-2222-3333-4444-555555555555',
          },
          url
        )
      ).not.toThrow();
      expect(url).toBe('https://api-pos.ald1n.com/api/v1');
    }
  );
  it('eas.json ne sadrži tuđ domen ugostiteljskipos', () => {
    expect(readFileSync(join(root, 'eas.json'), 'utf8')).not.toMatch(/ugostiteljskipos/i);
  });
});

describe('app.config.ts', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  async function load() {
    const mod = await import('../app.config');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return mod.default({ config: {} } as any);
  }

  it('uses the real bundle id on both platforms', async () => {
    const cfg = await load();
    expect(cfg.ios?.bundleIdentifier).toBe('rs.ugostiteljski.owner');
    expect(cfg.android?.package).toBe('rs.ugostiteljski.owner');
  });

  it('omits eas.projectId when EXPO_PUBLIC_EAS_PROJECT_ID is unset (no placeholder)', async () => {
    delete process.env.EXPO_PUBLIC_EAS_PROJECT_ID;
    const cfg = await load();
    expect(cfg.extra?.eas).toBeUndefined();
    expect(JSON.stringify(cfg)).not.toContain('your-project-id-here');
  });

  it('takes projectId from env when set', async () => {
    process.env.EXPO_PUBLIC_EAS_PROJECT_ID = '11111111-2222-3333-4444-555555555555';
    const cfg = await load();
    expect(cfg.extra?.eas?.projectId).toBe('11111111-2222-3333-4444-555555555555');
  });

  it('does not depend on the unused ui-mobile package', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    expect(pkg.dependencies['@ugostiteljski/ui-mobile']).toBeUndefined();
  });
});

describe('app.config.ts u produkciji', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });
  it('pada kada API URL nije podešen (nema localhost fallback-a)', async () => {
    process.env.EXPO_PUBLIC_APP_ENV = 'production';
    delete process.env.EXPO_PUBLIC_API_URL;
    process.env.EXPO_PUBLIC_EAS_PROJECT_ID = '11111111-2222-3333-4444-555555555555';
    const mod = await import('../app.config');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(() => mod.default({ config: {} } as any)).toThrow(/EXPO_PUBLIC_API_URL/);
  });
});
