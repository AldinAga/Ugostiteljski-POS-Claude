/**
 * Which IP literals an outbound webhook may never reach (loopback, private, link-local, CGNAT,
 * multicast, reserved, and every IPv6 form that embeds one of those).
 *
 * One copy, used by cloud-api (write-time URL validation) and cloud-worker (delivery-time
 * check after DNS). They used to hold two hand-kept copies that had to stay in step; a range
 * added to one and not the other is exactly the gap an SSRF guard cannot afford.
 *
 * No `node:net` here on purpose: this package is also bundled for browsers. Callers decide
 * what is an IP literal; anything these functions cannot parse is reported as blocked.
 */

/** True for a dotted-quad IPv4 in a range that is not publicly routable. */
export function isBlockedIPv4(ip: string): boolean {
  // Strict dotted quad (no leading zeros, like node:net isIP). Anything else is unparseable and,
  // as for IPv6, fails closed: a NaN octet would otherwise compare false everywhere and pass.
  const octet = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
  const parts = ip.split('.');
  if (parts.length !== 4 || !parts.every((p) => octet.test(p))) return true;
  const [a, b] = parts.map(Number) as [number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** Expands an IPv6 literal (incl. a trailing dotted IPv4) to 16 bytes, or null if malformed. */
export function parseIPv6(v: string): number[] | null {
  let s = v;
  const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (tail) {
    const [p, q, r, t] = tail.slice(1).map(Number) as [number, number, number, number];
    s = s.slice(0, tail.index) + ((p << 8) | q).toString(16) + ':' + ((r << 8) | t).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves[1] ? halves[1].split(':') : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return null; // '::' stands for >= 1 group
  const groups = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill('0'), ...rest];
  const bytes: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const n = parseInt(g, 16);
    bytes.push(n >> 8, n & 255);
  }
  return bytes.length === 16 ? bytes : null;
}

/** True for an IPv6 literal (lower case, no brackets) that is internal or cannot be parsed. */
export function isBlockedIPv6(ip: string): boolean {
  const bytes = parseIPv6(ip);
  if (!bytes) return true; // unparseable: fail closed
  const v4 = (o: number) => `${bytes[o]}.${bytes[o + 1]}.${bytes[o + 2]}.${bytes[o + 3]}`;
  const zeros = (from: number, to: number) => bytes.slice(from, to).every((x) => x === 0);
  // ::/96 (also :: and ::1) and ::ffff:0:0/96 (mapped): the embedded IPv4 decides.
  if (zeros(0, 12)) return isBlockedIPv4(v4(12));
  if (zeros(0, 10) && bytes[10] === 255 && bytes[11] === 255) return isBlockedIPv4(v4(12));
  // ::ffff:0:0:0/96 SIIT-translated: same idea as mapped, with the ffff in the other half.
  if (zeros(0, 8) && bytes[8] === 255 && bytes[9] === 255 && zeros(10, 12)) {
    return isBlockedIPv4(v4(12));
  }
  if (bytes[0] === 0 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) {
    // 64:ff9b::/96 NAT64 carries an IPv4 that decides; 64:ff9b:1::/48 is local-use
    // translation space with no public meaning, so it is refused outright.
    return zeros(4, 12) ? isBlockedIPv4(v4(12)) : true;
  }
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return isBlockedIPv4(v4(2)); // 6to4 2002::/16
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0 && bytes[3] === 0) {
    // 2001::/32 Teredo: the client's IPv4 is the last 32 bits with every bit flipped
    // (RFC 4380), so a relay would deliver to that address; judge it like any IPv4.
    return isBlockedIPv4(
      `${bytes[12]! ^ 255}.${bytes[13]! ^ 255}.${bytes[14]! ^ 255}.${bytes[15]! ^ 255}`
    );
  }
  const first = (bytes[0]! << 8) | bytes[1]!;
  return (
    (first & 0xfe00) === 0xfc00 || // fc00::/7 ULA
    (first & 0xffc0) === 0xfe80 || // fe80::/10 link-local
    (first & 0xffc0) === 0xfec0 || // fec0::/10 deprecated site-local
    (first & 0xff00) === 0xff00 // ff00::/8 multicast
  );
}
