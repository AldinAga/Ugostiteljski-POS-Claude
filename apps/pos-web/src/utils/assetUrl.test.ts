import { afterEach, describe, expect, it, vi } from 'vitest';
import { appAssetUrl } from './gatewayMode';

describe('appAssetUrl', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('puts a root-relative menu path under the app base behind the gateway', () => {
    vi.stubEnv('BASE_URL', '/kasa/');
    expect(appAssetUrl('/menu/omlet.webp')).toBe('/kasa/menu/omlet.webp');
  });

  it('leaves absolute, protocol-relative, data and blob URLs alone', () => {
    vi.stubEnv('BASE_URL', '/kasa/');
    for (const url of [
      'https://cdn.example.com/a.webp',
      'http://192.168.1.5/a.webp',
      '//cdn.example.com/a.webp',
      'data:image/png;base64,AAAA',
      'blob:http://x/1',
    ]) {
      expect(appAssetUrl(url)).toBe(url);
    }
  });

  it('does not prefix twice', () => {
    vi.stubEnv('BASE_URL', '/kasa/');
    expect(appAssetUrl('/kasa/menu/omlet.webp')).toBe('/kasa/menu/omlet.webp');
  });

  it('is the identity in the default (cloud-served) build', () => {
    vi.stubEnv('BASE_URL', '/');
    expect(appAssetUrl('/menu/omlet.webp')).toBe('/menu/omlet.webp');
  });

  it('leaves a relative path without a leading slash alone', () => {
    vi.stubEnv('BASE_URL', '/kasa/');
    expect(appAssetUrl('menu/omlet.webp')).toBe('menu/omlet.webp');
  });
});
