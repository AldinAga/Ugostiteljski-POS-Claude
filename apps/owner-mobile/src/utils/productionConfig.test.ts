import { describe, expect, it } from 'vitest';
import { assertProductionConfig, isProductionBuild } from './productionConfig';

const PID = '11111111-2222-3333-4444-555555555555';
const good = 'https://api-pos.ald1n.com/api/v1';
const prod = (url: string | undefined, extra: Record<string, string | undefined> = {}) => ({
  EXPO_PUBLIC_APP_ENV: 'production',
  EXPO_PUBLIC_API_URL: url,
  EXPO_PUBLIC_EAS_PROJECT_ID: PID,
  ...extra,
});

describe('assertProductionConfig', () => {
  it('prihvata produkcijski https URL', () => {
    expect(() => assertProductionConfig(prod(good))).not.toThrow();
    expect(() => assertProductionConfig(prod(good + '/'))).not.toThrow();
  });
  it('velika slova i jedna završna tačka (FQDN) se normalizuju i prihvataju', () => {
    expect(() => assertProductionConfig(prod('https://API-POS.Ald1n.COM/api/v1'))).not.toThrow();
    expect(() => assertProductionConfig(prod('https://api-pos.ald1n.com./api/v1'))).not.toThrow();
    expect(() => assertProductionConfig(prod('https://ald1n.com/api/v1'))).not.toThrow();
  });
  it.each([
    ['http', 'http://api-pos.ald1n.com/api/v1'],
    ['localhost', 'https://localhost:3000/api/v1'],
    ['127.0.0.1', 'https://127.0.0.1/api/v1'],
    ['10.0.2.2', 'https://10.0.2.2/api/v1'],
    ['192.168', 'https://192.168.1.20/api/v1'],
    ['.local', 'https://pos.local/api/v1'],
    ['.test', 'https://api.pos.test/api/v1'],
    ['ngrok', 'https://abc.ngrok-free.app/api/v1'],
    ['dev host', 'https://api.dev.ald1n.com/api/v1'],
    ['staging host', 'https://staging.ald1n.com/api/v1'],
    ['tuđ domen ugostiteljskipos', 'https://api.ugostiteljskipos.com/api/v1'],
    ['sufiks bez granice labela', 'https://evilald1n.com/api/v1'],
    ['ald1n.com kao prefiks tuđeg domena', 'https://ald1n.com.evil.tld/api/v1'],
    ['userinfo', 'https://api-pos.ald1n.com@evil.tld/api/v1'],
    ['port kao prefiks tuđeg hosta', 'https://ald1n.com:443.evil/api/v1'],
    ['api-dev', 'https://api-dev.ald1n.com/api/v1'],
    ['api-staging', 'https://api-staging.ald1n.com/api/v1'],
    ['dev-api', 'https://dev-api.ald1n.com/api/v1'],
    ['staging-api', 'https://staging-api.ald1n.com/api/v1'],
    ['api-test', 'https://api-test.ald1n.com/api/v1'],
    ['demo poddomen', 'https://demo.ald1n.com/api/v1'],
    ['localhost sa tačkom', 'https://localhost./api/v1'],
    ['tuđi cloud-api', 'https://cloud-api.example.com/api/v1'],
    ['IDN homoglif (kirilično a)', 'https://\u0430pi-pos.ald1n.com/api/v1'],
    ['dve završne tačke', 'https://api-pos.ald1n.com../api/v1'],
    ['pogrešna putanja', 'https://api-pos.ald1n.com/'],
    ['query', 'https://api-pos.ald1n.com/api/v1?x=1'],
    ['nije URL', 'api-pos'],
    ['IPv6', 'https://[::1]/api/v1'],
    ['prazan', ''],
    ['nepodešen', undefined],
  ])('odbija: %s', (_n, url) => {
    expect(() => assertProductionConfig(prod(url))).toThrow(/produkcijska konfiguracija/);
  });
  it('odbija nedostajući ili lažni EAS project id', () => {
    for (const id of [
      undefined,
      '',
      'your-project-id-here',
      '00000000-0000-0000-0000-000000000000',
    ]) {
      expect(() => assertProductionConfig(prod(good, { EXPO_PUBLIC_EAS_PROJECT_ID: id }))).toThrow(
        /EXPO_PUBLIC_EAS_PROJECT_ID/
      );
    }
  });
  it('poruka ne sadrži vrednost', () => {
    const bad = 'http://192.168.1.77:3000/secret-token/api/v1';
    try {
      assertProductionConfig(prod(bad, { EXPO_PUBLIC_EAS_PROJECT_ID: 'tajna-vrednost' }));
      throw new Error('nije bacio');
    } catch (e) {
      const m = (e as Error).message;
      expect(m).toContain('EXPO_PUBLIC_API_URL');
      expect(m).not.toContain('192.168');
      expect(m).not.toContain('secret-token');
      expect(m).not.toContain('tajna-vrednost');
    }
  });
  it('prepoznaje produkciju i preko EAS_BUILD_PROFILE', () => {
    expect(() => assertProductionConfig({ EAS_BUILD_PROFILE: 'production' })).toThrow();
  });
  it('van produkcije ne baca', () => {
    expect(() =>
      assertProductionConfig({ EXPO_PUBLIC_API_URL: 'http://localhost:3000/api/v1' })
    ).not.toThrow();
    expect(() => assertProductionConfig({ EAS_BUILD_PROFILE: 'preview' })).not.toThrow();
  });
  it('samo NODE_ENV=production (CI build, expo export) ne aktivira guard', () => {
    expect(() =>
      assertProductionConfig({
        NODE_ENV: 'production',
        EXPO_PUBLIC_API_URL: 'http://localhost:3000/api/v1',
      })
    ).not.toThrow();
    expect(isProductionBuild({ NODE_ENV: 'production' })).toBe(false);
  });
});

describe('web izvoz (EXPO_PUBLIC_WEB_BUILD=1)', () => {
  const web = (url: string | undefined, extra: Record<string, string | undefined> = {}) => ({
    EXPO_PUBLIC_APP_ENV: 'production',
    EXPO_PUBLIC_WEB_BUILD: '1',
    EXPO_PUBLIC_API_URL: url,
    ...extra,
  });
  it('relativna /api/backend prolazi, bez EAS project id-a', () => {
    expect(() => assertProductionConfig(web('/api/backend'))).not.toThrow();
    expect(() => assertProductionConfig(web('/api/backend/'))).not.toThrow();
  });
  it('https produkcijski URL prolazi', () => {
    expect(() => assertProductionConfig(web(good))).not.toThrow();
  });
  it.each([
    ['http', 'http://api-pos.ald1n.com/api/v1'],
    ['localhost', 'https://localhost:3000/api/v1'],
    ['prazno', ''],
    ['nepodešeno', undefined],
    ['druga relativna putanja', '/api/v1'],
    ['relativna sa hostom', '//evil.tld/api/backend'],
    ['prefiks /api/backend', '/api/backendx'],
  ])('i dalje odbija: %s', (_n, url) => {
    expect(() => assertProductionConfig(web(url))).toThrow(/produkcijska konfiguracija/);
  });
  it('nativni production build (bez web oznake) odbija relativnu adresu i traži EAS id', () => {
    expect(() => assertProductionConfig(prod('/api/backend'))).toThrow(/EXPO_PUBLIC_API_URL/);
    expect(() => assertProductionConfig(web(good, { EXPO_PUBLIC_WEB_BUILD: undefined }))).toThrow(
      /EXPO_PUBLIC_EAS_PROJECT_ID/
    );
  });
});
