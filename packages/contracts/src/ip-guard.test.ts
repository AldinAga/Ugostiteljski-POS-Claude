import { describe, expect, it } from 'vitest';
import { isBlockedIPv4, isBlockedIPv6, parseIPv6 } from './ip-guard';

// Ranges are asserted by consumers too (worker ssrf-rebinding, cloud-api DTO spec); this pins the
// shared module itself so a range cannot be dropped in one place and go unnoticed.
describe('ip-guard', () => {
  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '127.0.0.1',
    '100.64.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.168.1.1',
    '192.0.0.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
  ])('blocks IPv4 %s', (ip) => expect(isBlockedIPv4(ip)).toBe(true));

  it.each(['8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1', '100.63.0.1', '198.20.0.1'])(
    'allows public IPv4 %s',
    (ip) => expect(isBlockedIPv4(ip)).toBe(false)
  );

  it.each([
    // first and last address of each range, and the first address outside it
    ['100.64.0.0', true],
    ['100.127.255.255', true],
    ['100.63.255.255', false],
    ['100.128.0.0', false],
    ['172.16.0.0', true],
    ['172.31.255.255', true],
    ['172.15.255.255', false],
    ['172.32.0.0', false],
    ['198.18.0.0', true],
    ['198.19.255.255', true],
    ['198.17.255.255', false],
    ['198.20.0.0', false],
    ['169.254.0.0', true],
    ['169.254.255.255', true],
    ['169.253.255.255', false],
    ['169.255.0.0', false],
    ['192.168.0.0', true],
    ['192.168.255.255', true],
    ['192.167.255.255', false],
    ['192.169.0.0', false],
    ['223.255.255.255', false],
    ['224.0.0.0', true],
  ] as const)('IPv4 boundary %s -> blocked=%s', (ip, blocked) =>
    expect(isBlockedIPv4(ip)).toBe(blocked)
  );

  it.each([
    ['fe80::', true],
    ['febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff', true], // last of fe80::/10
    ['fec0::', true], // fec0::/10 site-local
    ['feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', true],
    ['fe7f:ffff:ffff:ffff:ffff:ffff:ffff:ffff', false], // just below fe80::/10
    ['fc00::', true],
    ['fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', true],
    ['fbff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', false],
    ['ff00::', true],
  ] as const)('IPv6 boundary %s -> blocked=%s', (ip, blocked) =>
    expect(isBlockedIPv6(ip)).toBe(blocked)
  );

  // Teredo 2001:0000::/32: client IPv4 is the last 32 bits XOR 0xffffffff.
  // 10.0.0.1 -> f5ff:fffe; 169.254.169.254 -> 5601:5601 (~a9fe a9fe); 8.8.8.8 -> f7f7:f7f7.
  it.each([
    ['2001:0:4136:e378:8000:63bf:f5ff:fffe', true], // client 10.0.0.1
    ['2001:0:4136:e378:8000:63bf:5601:5601', true], // client 169.254.169.254
    ['2001:0:4136:e378:8000:63bf:80ff:fffe', true], // client 127.0.0.1
    ['2001:0:4136:e378:8000:63bf:f7f7:f7f7', false], // client 8.8.8.8
    ['2001:0:ffff:ffff:ffff:ffff:ffff:ffff', true], // last in /32, client 0.0.0.0
    ['2001:1::1', false], // first outside the /32 (2001:1::/32 is not Teredo)
    ['2000:ffff:ffff:ffff:ffff:ffff:ffff:ffff', false], // just below
  ] as const)('Teredo %s -> blocked=%s', (ip, blocked) => expect(isBlockedIPv6(ip)).toBe(blocked));

  it.each(['garbage', '8.8.8.8.x', '1.2.3', '1.2.3.256', '01.2.3.4', '', '1.2.3.4.5'])(
    'treats unparseable IPv4 %j as blocked (fail closed)',
    (ip) => expect(isBlockedIPv4(ip)).toBe(true)
  );

  it.each([
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '::ffff:0:10.0.0.1', // SIIT
    '64:ff9b::a00:1', // NAT64 of 10.0.0.1
    '64:ff9b:1::1', // local-use NAT64, refused outright
    '2002:7f00:1::1', // 6to4 of 127.0.0.1
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fec0::1',
    'ff02::1',
    'not-an-ip', // unparseable fails closed
    '1:2:3:4:5:6:7:8:9',
  ])('blocks IPv6 %s', (ip) => expect(isBlockedIPv6(ip)).toBe(true));

  it.each(['2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '64:ff9b::808:808'])(
    'allows public IPv6 %s',
    (ip) => expect(isBlockedIPv6(ip)).toBe(false)
  );

  it('parseIPv6 expands :: and a dotted tail, and rejects a bare :: with no room', () => {
    expect(parseIPv6('::1')).toEqual([...Array(15).fill(0), 1]);
    expect(parseIPv6('::ffff:1.2.3.4')?.slice(10)).toEqual([255, 255, 1, 2, 3, 4]);
    expect(parseIPv6('1:2:3:4:5:6:7::8')).toBeNull();
  });
});
