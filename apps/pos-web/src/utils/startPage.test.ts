import { describe, expect, it } from 'vitest';
import { buildHandbackUrl, isLanGatewayUrl } from './startPage';

function decode(url: string) {
  const fragment = url.split('#sacuvaj=')[1];
  const b64 = fragment.replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))));
}

describe('start page handback', () => {
  it('encodes the gateway address (with the app path) and the locator token', () => {
    const url = buildHandbackUrl({
      startPageUrl: 'https://app.example.com/uredjaj',
      gatewayUrl: 'http://192.168.1.50:3100/kasa/',
      locatorToken: 'tok',
    });
    expect(url?.startsWith('https://app.example.com/uredjaj#sacuvaj=')).toBe(true);
    expect(decode(url!)).toEqual({
      gatewayUrl: 'http://192.168.1.50:3100/kasa/',
      locatorToken: 'tok',
    });
  });

  it('is null without a configured start page or a locator token', () => {
    expect(
      buildHandbackUrl({
        startPageUrl: '',
        gatewayUrl: 'http://192.168.1.50/kasa/',
        locatorToken: 't',
      })
    ).toBeNull();
    expect(
      buildHandbackUrl({
        startPageUrl: 'https://a.example/uredjaj',
        gatewayUrl: 'http://192.168.1.50/kasa/',
        locatorToken: undefined,
      })
    ).toBeNull();
  });

  it('is null for an address the start page would refuse', () => {
    for (const gatewayUrl of [
      'http://localhost:3100/kasa/',
      'http://127.0.0.1/kasa/',
      'http://kasa/kasa/',
      'http://kasa.lan/kasa/',
      'http://8.8.8.8/kasa/',
    ]) {
      expect(
        buildHandbackUrl({
          startPageUrl: 'https://a.example/uredjaj',
          gatewayUrl,
          locatorToken: 't',
        })
      ).toBeNull();
    }
  });

  it('accepts private IPv4 and name.local only', () => {
    expect(isLanGatewayUrl('http://10.0.0.5:3100/kasa/')).toBe(true);
    expect(isLanGatewayUrl('http://172.20.1.1/kasa/')).toBe(true);
    expect(isLanGatewayUrl('http://kasa.local/kasa/')).toBe(true);
    expect(isLanGatewayUrl('http://172.32.1.1/kasa/')).toBe(false);
    expect(isLanGatewayUrl('ftp://192.168.1.2/')).toBe(false);
  });
});
