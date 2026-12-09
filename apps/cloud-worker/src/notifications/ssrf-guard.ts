import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type LookupAll = (host: string) => Promise<Array<{ address: string; family: number }>>;

export const defaultLookup: LookupAll = (host) => dnsLookup(host, { all: true, verbatim: true });

/** True when the IP literal is loopback, private, link-local, CGNAT, multicast, unspecified or reserved. */
export function isBlockedAddress(ip: string): boolean {
  const v = ip.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(v) === 4) return isBlockedV4(v);
  if (isIP(v) !== 6) return true; // unparseable: fail closed
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (mapped?.[1]) return isBlockedV4(mapped[1]);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16);
    const lo = parseInt(mappedHex[2]!, 16);
    return isBlockedV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (v === '::' || v === '::1') return true;
  const first = parseInt(v.split(':')[0] || '0', 16);
  return (
    (first & 0xfe00) === 0xfc00 || // fc00::/7 ULA
    (first & 0xffc0) === 0xfe80 || // fe80::/10 link-local
    (first & 0xff00) === 0xff00 // ff00::/8 multicast
  );
}

function isBlockedV4(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number) as [number, number];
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

/**
 * Returns a human-readable refusal reason, or null if the URL may be fetched.
 * Never includes the URL (it may carry a token) — only the host class.
 * shortcut: fetch re-resolves DNS itself, so a rebind between this check and the
 * connect is still possible; closing it needs an undici dispatcher with a pinned lookup.
 */
export async function checkOutboundUrl(
  rawUrl: string,
  lookup: LookupAll = defaultLookup
): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return 'Webhook URL is not a valid URL';
  }
  if (url.protocol !== 'https:') return 'Webhook URL must use https';
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(host)) {
    return isBlockedAddress(host) ? 'Webhook host is a private or internal address' : null;
  }
  if (
    !host.includes('.') ||
    host.endsWith('.localhost') ||
    host.endsWith('.internal') ||
    host.endsWith('.local')
  ) {
    return 'Webhook host is an internal hostname';
  }
  let addrs: Array<{ address: string }>;
  try {
    addrs = await lookup(host);
  } catch {
    return 'Webhook host could not be resolved';
  }
  if (addrs.length === 0) return 'Webhook host could not be resolved';
  if (addrs.some((a) => isBlockedAddress(a.address))) {
    return 'Webhook host resolves to a private or internal address';
  }
  return null;
}

/** Error class/code only — never message text, which can embed the URL. */
export function describeNetworkError(error: unknown): string {
  const e = error as { name?: string; code?: string; cause?: { code?: string } } | null;
  const code = e?.code ?? e?.cause?.code;
  const name = e?.name ?? 'Error';
  return code ? `${name} ${code}` : name;
}
