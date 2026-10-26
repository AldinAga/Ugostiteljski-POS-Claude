import { describe, expect, it } from 'vitest';
import type { NetworkInterfaceInfo } from 'node:os';
import { dockerAddressWarning, lanUrls, routeAddress } from './lan-urls.js';

function v4(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/24`,
  };
}

function v6(address: string): NetworkInterfaceInfo {
  return {
    address,
    netmask: 'ffff:ffff:ffff:ffff::',
    family: 'IPv6',
    mac: '00:00:00:00:00:00',
    internal: false,
    cidr: `${address}/64`,
    scopeid: 0,
  };
}

describe('lanUrls', () => {
  it('keeps private IPv4 only', () => {
    const urls = lanUrls(
      {
        lo: [v4('127.0.0.1', true), v6('::1')],
        eth0: [v4('169.254.10.4'), v6('fe80::1'), v4('192.168.1.20')],
      },
      3100,
      undefined
    );
    expect(urls).toEqual(['http://192.168.1.20:3100']);
  });

  it('accepts exactly the three private ranges and rejects their neighbours', () => {
    const urls = lanUrls(
      {
        a: [
          v4('10.0.0.5'),
          v4('172.16.0.5'),
          v4('172.31.255.5'),
          v4('172.15.0.5'),
          v4('172.32.0.5'),
          v4('192.169.0.5'),
          v4('8.8.8.8'),
        ],
      },
      3100,
      undefined
    );
    expect(urls).toEqual([
      'http://10.0.0.5:3100',
      'http://172.16.0.5:3100',
      'http://172.31.255.5:3100',
    ]);
  });

  it('sorts numerically, de-duplicates and keeps at most four', () => {
    const urls = lanUrls(
      {
        a: [v4('192.168.1.100'), v4('192.168.1.20'), v4('192.168.1.20')],
        b: [v4('10.0.0.9'), v4('192.168.2.1'), v4('192.168.3.1')],
      },
      3100,
      undefined
    );
    expect(urls).toEqual([
      'http://10.0.0.9:3100',
      'http://192.168.1.20:3100',
      'http://192.168.1.100:3100',
      'http://192.168.2.1:3100',
    ]);
  });

  it('puts GATEWAY_PUBLIC_URL first and still caps the list at four', () => {
    const urls = lanUrls(
      { a: [v4('10.0.0.1'), v4('10.0.0.2'), v4('10.0.0.3'), v4('10.0.0.4')] },
      3100,
      'https://pos.example.com/'
    );
    expect(urls).toEqual([
      'https://pos.example.com',
      'http://10.0.0.1:3100',
      'http://10.0.0.2:3100',
      'http://10.0.0.3:3100',
    ]);
  });

  it('puts first the address of the interface that reaches the cloud', () => {
    // A Docker bridge (172.17) and a VPN (10.8) sort before the shop LAN numerically; the till
    // must be handed the LAN one, which is the one the default route uses.
    const urls = lanUrls(
      { docker0: [v4('172.17.0.1')], tun0: [v4('10.8.0.2')], eth0: [v4('192.168.1.50')] },
      3100,
      undefined,
      '192.168.1.50'
    );
    expect(urls).toEqual([
      'http://192.168.1.50:3100',
      'http://10.8.0.2:3100',
      'http://172.17.0.1:3100',
    ]);
  });

  it('ignores a route address that is not one of its private LAN addresses', () => {
    const ifaces = { eth0: [v4('192.168.1.50'), v4('10.0.0.5')] };
    for (const preferred of ['8.8.8.8', '127.0.0.1', '192.168.9.9', 'garbage', null]) {
      expect(lanUrls(ifaces, 3100, undefined, preferred)).toEqual([
        'http://10.0.0.5:3100',
        'http://192.168.1.50:3100',
      ]);
    }
  });

  it('GATEWAY_PUBLIC_URL still wins over the route address', () => {
    const urls = lanUrls(
      { eth0: [v4('10.0.0.5'), v4('192.168.1.50')] },
      3100,
      'http://kasa.local:3100',
      '192.168.1.50'
    );
    expect(urls).toEqual([
      'http://kasa.local:3100',
      'http://192.168.1.50:3100',
      'http://10.0.0.5:3100',
    ]);
  });

  it('finds the local address a socket "connected" towards the cloud would use', async () => {
    // A UDP connect sends nothing; it only asks the kernel which local address routes there.
    expect(await routeAddress('http://127.0.0.1:3000')).toBe('127.0.0.1');
    expect(await routeAddress('not a url')).toBeNull();
  });

  it('warns loudly in Docker without GATEWAY_PUBLIC_URL, and only then', () => {
    const inDocker = () => true;
    const warning = dockerAddressWarning({}, inDocker);
    expect(warning).toMatch(/GATEWAY_PUBLIC_URL/);
    expect(dockerAddressWarning({ GATEWAY_PUBLIC_URL: 'http://192.168.1.50:3100' }, inDocker)).toBe(
      null
    );
    expect(dockerAddressWarning({}, () => false)).toBe(null);
    expect(dockerAddressWarning({ GATEWAY_IN_DOCKER: '1' }, () => false)).toMatch(
      /GATEWAY_PUBLIC_URL/
    );
  });

  it('ignores a GATEWAY_PUBLIC_URL that is not http(s)', () => {
    expect(lanUrls({ a: [v4('10.0.0.1')] }, 3100, 'ftp://x')).toEqual(['http://10.0.0.1:3100']);
    expect(lanUrls({ a: [v4('10.0.0.1')] }, 3100, 'not a url')).toEqual(['http://10.0.0.1:3100']);
  });
});
