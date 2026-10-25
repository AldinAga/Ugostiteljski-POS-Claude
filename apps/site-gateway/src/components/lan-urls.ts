import * as os from 'node:os';

/**
 * The addresses this gateway answers on inside the LAN, reported on the heartbeat so the cloud
 * can hand a terminal a URL it can actually reach.
 *
 * Private IPv4 only (10/8, 172.16/12, 192.168/16): loopback and link-local (169.254/16) are
 * useless to another machine, IPv6 link-local needs a zone id, and a public address is not a LAN
 * address. Anything else would send a terminal to an address that cannot work.
 */

const MAX_URLS = 4; // The cloud rejects the whole heartbeat above this.

function parseIpv4(address: string): number[] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return octets.every((o) => o >= 0 && o <= 255) ? octets : null;
}

function isPrivate(o: number[]): boolean {
  const [a, b] = o as [number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** Explicit public address (a reverse proxy, a DNS name) the operator configured. */
function configuredUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return trimmed.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function lanUrls(
  interfaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces(),
  port: number,
  publicOverride: string | undefined = process.env.GATEWAY_PUBLIC_URL
): string[] {
  const found: number[][] = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      // Node 18.0-18.3 reported the family as the number 4.
      if (entry.family !== 'IPv4' && (entry.family as unknown) !== 4) continue;
      if (entry.internal) continue;
      const octets = parseIpv4(entry.address);
      if (octets && isPrivate(octets)) found.push(octets);
    }
  }
  // Numeric order, so .20 does not sort after .100.
  found.sort((x, y) => x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]! || x[3]! - y[3]!);

  const urls: string[] = [];
  const configured = configuredUrl(publicOverride);
  if (configured) urls.push(configured);
  for (const octets of found) {
    const url = `http://${octets.join('.')}:${port}`;
    if (!urls.includes(url)) urls.push(url);
  }
  return urls.slice(0, MAX_URLS);
}
