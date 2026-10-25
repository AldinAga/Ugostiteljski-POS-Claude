import { describe, expect, it } from 'vitest';
import type { NetworkInterfaceInfo } from 'node:os';
import { lanUrls } from './lan-urls.js';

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

  it('ignores a GATEWAY_PUBLIC_URL that is not http(s)', () => {
    expect(lanUrls({ a: [v4('10.0.0.1')] }, 3100, 'ftp://x')).toEqual(['http://10.0.0.1:3100']);
    expect(lanUrls({ a: [v4('10.0.0.1')] }, 3100, 'not a url')).toEqual(['http://10.0.0.1:3100']);
  });
});
