import { lookup as dnsLookup } from 'node:dns/promises';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';

export type LookupAll = (host: string) => Promise<Array<{ address: string; family: number }>>;

export const defaultLookup: LookupAll = (host) => dnsLookup(host, { all: true, verbatim: true });

/** True when the IP literal is loopback, private, link-local, CGNAT, multicast, unspecified or reserved. */
export function isBlockedAddress(ip: string): boolean {
  const v = ip.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(v) === 4) return isBlockedV4(v);
  if (isIP(v) !== 6) return true; // unparseable: fail closed
  const bytes = parseIPv6(v);
  if (!bytes) return true; // unparseable: fail closed
  const v4 = (o: number) => `${bytes[o]}.${bytes[o + 1]}.${bytes[o + 2]}.${bytes[o + 3]}`;
  const zeros = (from: number, to: number) => bytes.slice(from, to).every((x) => x === 0);
  // ::/96 (also :: and ::1) and ::ffff:0:0/96 (mapped): the embedded IPv4 decides.
  if (zeros(0, 12)) return isBlockedV4(v4(12));
  if (zeros(0, 10) && bytes[10] === 255 && bytes[11] === 255) return isBlockedV4(v4(12));
  // ::ffff:0:0:0/96 SIIT-translated: same idea as mapped, with the ffff in the other half.
  if (zeros(0, 8) && bytes[8] === 255 && bytes[9] === 255 && zeros(10, 12)) {
    return isBlockedV4(v4(12));
  }
  if (bytes[0] === 0 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) {
    // 64:ff9b::/96 NAT64 carries an IPv4 that decides; 64:ff9b:1::/48 is local-use
    // translation space with no public meaning, so it is refused outright.
    return zeros(4, 12) ? isBlockedV4(v4(12)) : true;
  }
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return isBlockedV4(v4(2)); // 6to4 2002::/16
  const first = (bytes[0]! << 8) | bytes[1]!;
  return (
    (first & 0xfe00) === 0xfc00 || // fc00::/7 ULA
    (first & 0xffc0) === 0xfe80 || // fe80::/10 link-local
    (first & 0xffc0) === 0xfec0 || // fec0::/10 deprecated site-local
    (first & 0xff00) === 0xff00 // ff00::/8 multicast
  );
}

/** Expands an IPv6 literal (incl. a trailing dotted IPv4) to 16 bytes, or null if malformed. */
function parseIPv6(v: string): number[] | null {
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
 * This is the early, readable refusal. The check that closes DNS rebinding is
 * createPinnedFetch: it validates the address the socket actually connects to.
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
  if (url.username || url.password) return 'Webhook URL must not contain credentials';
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

const MAX_RESPONSE_BYTES = 64 * 1024;

/**
 * Socket lookup that validates every address and connects to one of them. Node 20+
 * calls it with { all: true } (autoSelectFamily) and wants an array; older callers want
 * a single address — answering the wrong shape fails every connect.
 */
export function createPinnedLookup(lookup: LookupAll) {
  return (
    name: string,
    opts: { all?: boolean } | undefined,
    cb: (err: NodeJS.ErrnoException | null, address: any, family?: number) => void
  ): void => {
    const resolveAll = isIP(name)
      ? Promise.resolve([{ address: name, family: isIP(name) }])
      : lookup(name);
    resolveAll.then(
      (addrs) => {
        if (addrs.length === 0 || addrs.some((a) => isBlockedAddress(a.address))) {
          cb(Object.assign(new Error('blocked address'), { code: 'ESSRFBLOCKED' }), '', 0);
        } else if (opts?.all) {
          cb(
            null,
            addrs.map(({ address, family }) => ({ address, family }))
          );
        } else {
          cb(null, addrs[0]!.address, addrs[0]!.family);
        }
      },
      (e) => cb(e as NodeJS.ErrnoException, '', 0)
    );
  };
}

/**
 * fetch-compatible POST for webhook delivery that cannot be DNS-rebound.
 *
 * checkOutboundUrl resolves the host once and plain fetch resolves it again, so a
 * name that answers public first and 127.0.0.1 second passes the check and then
 * connects internally. Here the socket's own lookup does the validation, and the
 * address it returns is the address it connects to — there is no second resolution.
 * shortcut: handles only what the webhook provider sends (string body, headers
 * object, abort signal, no redirects); widen it before reusing it for anything else.
 */
export function createPinnedFetch(lookup: LookupAll = defaultLookup): typeof fetch {
  return (async (input: unknown, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.protocol !== 'https:') throw new Error('Pinned fetch requires https');
    if (url.username || url.password) throw new Error('Pinned fetch refuses URL credentials');
    // Node never calls `lookup` for an IP literal, so the connect-time hook cannot see it.
    const literal = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(literal) && isBlockedAddress(literal)) {
      throw Object.assign(new Error('blocked address'), { code: 'ESSRFBLOCKED' });
    }
    return new Promise<Response>((resolve, reject) => {
      const req = httpsRequest(
        url,
        {
          method: init.method ?? 'POST',
          headers: init.headers as Record<string, string>,
          signal: init.signal ?? undefined,
          lookup: createPinnedLookup(lookup),
          // Own agent: the global one can route through HTTPS_PROXY, and a proxy resolves the
          // target itself, which would skip the address check entirely.
          agent: new HttpsAgent(),
        } as Parameters<typeof httpsRequest>[1],
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          let settled = false;
          const status = res.statusCode ?? 0;
          const finish = () => {
            if (settled) return;
            settled = true;
            const noBody = status === 204 || status === 205 || status === 304;
            resolve(new Response(noBody ? null : Buffer.concat(chunks), { status }));
          };
          res.on('data', (c: Buffer) => {
            chunks.push(c);
            size += c.length;
            // The provider reads a few hundred characters; a hostile endpoint must not stream more.
            if (size > MAX_RESPONSE_BYTES) {
              finish();
              res.destroy();
            }
          });
          res.on('end', finish);
          res.on('close', () => {
            if (!settled)
              reject(Object.assign(new Error('response closed early'), { code: 'ECONNRESET' }));
          });
          res.on('error', (e) => {
            if (!settled) reject(e);
          });
        }
      );
      req.on('error', reject);
      if (init.body != null) {
        const body = init.body as string;
        req.setHeader('content-length', Buffer.byteLength(body));
        req.write(body);
      }
      req.end();
    });
  }) as typeof fetch;
}
