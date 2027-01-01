/**
 * Reverse proxy from the gateway's LAN origin to the cloud API.
 *
 * The till and the kitchen screen are served by this gateway (api/app-hosting.ts), so the only
 * origin their browser talks to is the gateway's. Their `/api/backend/*` calls and the KDS
 * WebSocket come here and are forwarded to the cloud authenticated as "this gateway plus this
 * terminal" (the principal cloud-api's GatewayTerminalGuard builds from `x-device-id`,
 * `x-device-credential` and `x-terminal-id`).
 *
 * THE RULES THAT MATTER
 * ---------------------
 * 1. Identity comes from the gateway, never from the browser. The gateway credential and the
 *    gateway's own id are added here; `x-terminal-id` is the terminal that the default-deny hook
 *    in core/device-auth.ts just authenticated. Every header that could carry an identity,
 *    a tenant or a trust claim is removed from the client's request first. (A request that reaches
 *    the cloud with the gateway credential but WITHOUT `x-terminal-id` would be treated by the
 *    cloud as the bare gateway, so a missing terminal fails closed here instead of forwarding.)
 * 2. Origin is enforced here, because the cloud does not do it for terminal requests: it trusts
 *    the gateway-terminal principal and skips its CSRF check. A browser on the LAN that is
 *    tricked into sending a request to the gateway must therefore be stopped at the gateway.
 *    Unsafe methods must carry an Origin equal to the gateway's own address; anything else that
 *    carries an Origin must match too.
 * 3. Cookies set by the cloud are rewritten for plain http (no `Secure`, no `Domain`), or the
 *    browser would silently drop the session cookie on the LAN origin.
 *
 * A browser cannot put custom headers on a WebSocket handshake, so the kitchen socket does not
 * carry the terminal's credential from the browser: the gateway adds its own identity headers to
 * the upstream handshake (see wsClientOptions below) and the app sends its `auth` frame after the
 * upgrade. kds-socket-through-gateway.test.ts proves this against a fake cloud; it has not been
 * run against the real cloud and a real kitchen screen.
 */

import net from 'node:net';
import httpProxy from '@fastify/http-proxy';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { OFFLINE_LINK_MAX_MISSES } from '../components/terminal-report.js';
import { registerLocalKdsRoutes, type LocalKdsRouteDeps } from './kds-local-routes.js';

export interface CloudProxyOptions {
  /** Cloud API origin without a path, e.g. `https://api.example.com`. */
  cloudApiUrl: string;
  /** The gateway's own device id and credential, as paired with the cloud. */
  deviceId: string;
  deviceCredential: string;
  /** Extra hostnames (GATEWAY_HOSTNAMES) accepted as the gateway's own address, lower-case. */
  allowedHostnames?: string[];
  /**
   * Whether an offline-added terminal can still be linked: a heartbeat worker is running and the
   * gateway's link is not revoked. Absent means no (the honest default).
   */
  offlineLinkPossible?: () => boolean;
  /** Heartbeats that reported this terminal without the cloud listing it. Absent means 0. */
  offlineLinkMisses?: (deviceId: string) => number;
  /**
   * The cloud revoked this gateway (it was replaced, "Zameni gateway"). Its credential is dead,
   * so nothing is forwarded; every call is answered here. Absent means not revoked.
   */
  linkRevoked?: () => boolean;
  /** Longest wait for the cloud on a GET, HEAD or OPTIONS before a 504. Default 20 s. */
  cloudReadTimeoutMs?: number;
  /** Longest wait on a POST, PUT, PATCH or DELETE before a 504. Default 28 s; see DEFAULT_CLOUD_WRITE_TIMEOUT_MS. */
  cloudWriteTimeoutMs?: number;
  /**
   * The gateway's own kitchen board and bump (api/kds-local-routes.ts). Absent means the kitchen
   * routes go to the cloud like every other `/api/backend/*` call.
   */
  localKds?: Omit<
    LocalKdsRouteDeps,
    | 'fetchCloudBoard'
    | 'forwardCloudBump'
    | 'fetchCloudStations'
    | 'fetchCloudExpo'
    | 'forwardCloudRecall'
  > & {
    /** How long the cloud may take to answer a board request before the local one is served. */
    cloudBoardTimeoutMs?: number;
    /**
     * How long a forwarded bump may take. Longer than the board's: the cloud may well apply a bump
     * slowly, and a gateway that gives up first can only say "result unknown" for a bump that did
     * happen. The timeout is never reported as a refusal. Default 8 s: kds-web gives the gateway 10 s
     * (gatewayClient.ts), so the gateway must answer first or the screen sees its own timeout.
     */
    cloudBumpTimeoutMs?: number;
  };
}

/** Said to every till and kitchen screen of a gateway the cloud has unlinked. */
export const GATEWAY_UNLINKED_MESSAGE =
  'Ovaj gateway je odvezan od lokala. Povežite gateway, pa na uređaju zatražite odobrenje ponovo.';

/** Headers a browser must never be able to use to speak for a terminal, tenant or app. */
const STRIPPED_CLIENT_HEADERS = [
  'x-device-id',
  'x-device-credential',
  'x-terminal-id',
  'x-proxy-identity',
  'x-client-cookie-capable',
  'x-tenant-id',
  'x-location-id',
  'x-gateway-admin-token',
  // The browser's Origin was already checked against the gateway; the cloud has no use for it.
  'origin',
];

/** An offline-added terminal's id is a UUID (see DevicePairingService.mintLocalTerminal). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * A DNS name as Host is how DNS rebinding works: the attacker's page and the gateway then share
 * a "same origin" of `http://evil.example:3100`. A gateway is reached by LAN address, so only an
 * IP literal, `localhost`, a single-label name, a name under a reserved local-network suffix
 * (`.local`, `.home.arpa`, `.lan`, `.internal`), or a name the operator listed in GATEWAY_HOSTNAMES is
 * accepted as its own origin.
 */
const LOCAL_SUFFIXES = ['.local', '.home.arpa', '.lan', '.internal'];

function isLanHost(hostHeader: string, allowedHostnames: readonly string[]): boolean {
  let hostname: string;
  try {
    hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  const bare = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(bare)) return true;
  if (bare === 'localhost') return true;
  if (allowedHostnames.includes(bare)) return true;
  return !bare.includes('.') || LOCAL_SUFFIXES.some((suffix) => bare.endsWith(suffix));
}

export type OriginVerdict = 'ok' | 'forbidden';

/** Pure decision, exported so the rule is stated once and tested without a server. */
export function judgeOrigin(
  method: string,
  host: unknown,
  origin: unknown,
  allowedHostnames: readonly string[] = []
): OriginVerdict {
  if (typeof host !== 'string' || host.length === 0 || !isLanHost(host, allowedHostnames))
    return 'forbidden';
  const unsafe = UNSAFE_METHODS.has(method.toUpperCase());
  if (origin === undefined) return unsafe ? 'forbidden' : 'ok';
  if (typeof origin !== 'string') return 'forbidden';
  return origin.toLowerCase() === `http://${host.toLowerCase()}` ? 'ok' : 'forbidden';
}

const TIMEOUT_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ETIMEDOUT',
  'FST_REPLY_FROM_TIMEOUT',
  'FST_REPLY_FROM_GATEWAY_TIMEOUT',
  'FST_REPLY_FROM_HTTP_REQUEST_TIMEOUT',
]);
const RESET_CODES = new Set(['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE']);
const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
]);

/**
 * A failure of the connection to the cloud, as opposed to anything the gateway's own code threw.
 * A request WITH a body (the PIN login is one) is piped to the cloud, and a transport error on that
 * pipe reaches Fastify's error handler raw instead of reply-from's onError, so both need this.
 */
function isUpstreamTransportError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== 'string') return false;
  return (
    TIMEOUT_CODES.has(code) ||
    RESET_CODES.has(code) ||
    UNREACHABLE_CODES.has(code) ||
    code.startsWith('UND_ERR_') ||
    code.startsWith('FST_REPLY_FROM_')
  );
}

/**
 * The status for a forward that never got an answer from the cloud. @fastify/reply-from answers 500
 * for a refused connection, a reset socket and an unreachable network, and a till reads a 500 as
 * "the cloud broke" (a PIN that failed) instead of "no internet" (work offline). 504 = no answer in
 * time, 502 = the connection broke, 503 = nothing to connect to (refused, DNS, no route). Exported
 * so the rule is stated once.
 */
export function upstreamFailureStatus(error: unknown): 502 | 503 | 504 {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  for (const code of [e?.cause?.code, e?.code]) {
    if (typeof code !== 'string') continue;
    if (TIMEOUT_CODES.has(code)) return 504;
    if (RESET_CODES.has(code)) return 502;
  }
  return 503;
}

/** Answers a forward that failed in transport. The body names no address and no internal error. */
function replyUpstreamUnreachable(reply: FastifyReply, { error }: { error: unknown }) {
  const status = upstreamFailureStatus(error);
  reply.log.warn?.({ err: error }, 'Forwarded call did not reach the cloud');
  return reply.status(status).send({
    error: {
      code: 'CLOUD_UNREACHABLE',
      message: 'Veza sa oblakom trenutno ne radi.',
    },
  });
}

function refuseOrigin(reply: FastifyReply) {
  return reply.status(403).send({
    error: {
      code: 'ORIGIN_NOT_ALLOWED',
      message: 'Zahtev je odbijen: ne dolazi sa adrese ovog uređaja.',
    },
  });
}

/** Drops `Secure` and `Domain` so a browser on plain http keeps the cookie. */
export function rewriteSetCookie(cookie: string): string {
  return cookie
    .split(/;\s*/)
    .filter((part) => !/^secure$/i.test(part) && !/^domain=/i.test(part))
    .join('; ');
}

/**
 * How long a forwarded call may wait for the cloud before the till is told "no answer" (a 504,
 * CLOUD_UNREACHABLE). Without a value undici waits five minutes, while the till gives up on its own
 * after 30 s (pos-web utils/config.ts), so the cashier saw an anonymous client timeout and the
 * gateway kept a socket and a half-piped request open for minutes.
 *
 * Both stay below the till's 30 s, so the structured 504 arrives first. Giving up earlier changes
 * nothing for the cloud: a request it is already working on is not cancelled by this, a payment can
 * still be captured after the till was told 504 (the till has the same ambiguity at its own 30 s
 * today). That is why retries after a 504 must carry the same idempotency key, which pos-web does for
 * payments and orders (stores/cart.ts, features/payment/usePaymentSummary.ts) and cloud-api enforces
 * with @Idempotent on payment.capture, cash_shift.close, order.create and order.send. Writes get the
 * longer limit because a capture or a shift close can legitimately be slow.
 */
export const DEFAULT_CLOUD_READ_TIMEOUT_MS = 20_000;
export const DEFAULT_CLOUD_WRITE_TIMEOUT_MS = 28_000;

export interface TerminalLinkChecks {
  linkRevoked: () => boolean;
  offlineLinkPossible: () => boolean;
  offlineLinkMisses: (deviceId: string) => number;
}

export interface TerminalLinkRefusal {
  status: 401 | 503;
  code: 'DEVICE_UNAUTHORIZED' | 'TERMINAL_NOT_LINKED' | 'TERMINAL_PENDING';
  message: string;
}

/**
 * Whether this terminal may use the cloud-bound routes right now, or why not. The proxy's onRequest
 * hook and the kitchen socket (api/kds-local-socket.ts) both call it, so a screen the REST routes
 * refuse (gateway replaced, terminal still pending or never linked) gets no socket either.
 * The order matters: a revoked gateway answers before anything else.
 */
export function judgeTerminalLink(
  device: FastifyRequest['device'],
  checks: TerminalLinkChecks
): TerminalLinkRefusal | null {
  if (checks.linkRevoked()) {
    // First, before anything else: forwarding would send the dead gateway credential to the
    // cloud on every poll, where it only counts as a failure. TERMINAL_NOT_LINKED makes a
    // till and a kitchen screen drop their credential and show the approval screen.
    return { status: 503, code: 'TERMINAL_NOT_LINKED', message: GATEWAY_UNLINKED_MESSAGE };
  }
  if (!device) {
    return {
      status: 401,
      code: 'DEVICE_UNAUTHORIZED',
      message: 'Valid X-Device-ID and X-Device-Credential headers are required',
    };
  }
  if (
    !device.cloudDeviceId &&
    device.origin === 'local' &&
    (device.deviceType === 'pos' || device.deviceType === 'kds') &&
    UUID.test(device.id)
  ) {
    // Approved on a till while the internet was down. It is only "pending" while a link
    // can still come: a heartbeat worker that is running and not revoked will report the row,
    // and the cloud lists it. Otherwise the wait would be a promise nobody can keep.
    if (!checks.offlineLinkPossible()) {
      return {
        status: 503,
        code: 'TERMINAL_NOT_LINKED',
        message:
          'Ovaj uređaj ne može da se poveže sa oblakom jer gateway nije povezan sa oblakom. Povežite gateway, pa zatražite odobrenje ponovo.',
      };
    }
    if (checks.offlineLinkMisses(device.id) >= OFFLINE_LINK_MAX_MISSES) {
      // The cloud answered several heartbeats without listing it (an id it already holds is
      // never taken over). Treated as a rejection, so the screen goes back to asking for approval.
      return {
        status: 503,
        code: 'TERMINAL_NOT_LINKED',
        message:
          'Oblak nije prihvatio ovaj uređaj. Zatražite odobrenje ponovo i odobrite ga u Upravljanju lokalom → Povezivanje restorana.',
      };
    }
    // Not a dead terminal, so the code differs from TERMINAL_NOT_LINKED (which makes a till
    // drop its credential).
    return {
      status: 503,
      code: 'TERMINAL_PENDING',
      message: 'Uređaj se još povezuje sa oblakom. Sačekajte malo.',
    };
  }
  if (!device.cloudDeviceId) {
    // Paired on this gateway only (before cloud pairing existed): the cloud has no such
    // terminal, so forwarding would be refused there with a confusing error. Say so here.
    return {
      status: 503,
      code: 'TERMINAL_NOT_LINKED',
      message:
        'Ovaj uređaj nije povezan sa oblakom. Zatražite odobrenje ponovo; vlasnik ili menadžer ga odobri u Upravljanju lokalom → Povezivanje restorana.',
    };
  }
  return null;
}

export async function registerCloudProxy(
  gateway: FastifyInstance,
  options: CloudProxyOptions
): Promise<void> {
  const { cloudApiUrl, deviceId, deviceCredential } = options;
  const cloudReadTimeoutMs = options.cloudReadTimeoutMs ?? DEFAULT_CLOUD_READ_TIMEOUT_MS;
  const cloudWriteTimeoutMs = options.cloudWriteTimeoutMs ?? DEFAULT_CLOUD_WRITE_TIMEOUT_MS;
  const allowedHostnames = (options.allowedHostnames ?? []).map((h) => h.trim().toLowerCase());
  const offlineLinkPossible = (): boolean => {
    try {
      return options.offlineLinkPossible?.() ?? false;
    } catch {
      return false;
    }
  };
  const offlineLinkMisses = (id: string): number => {
    try {
      return options.offlineLinkMisses?.(id) ?? 0;
    } catch {
      return 0;
    }
  };

  const identityHeaders = (request: FastifyRequest): Record<string, string> => {
    // Fail closed: see rule 1 in the file header.
    if (!request.device) throw new Error('cloud proxy reached without an authenticated terminal');
    // The cloud knows a terminal by ITS id (`cloud_device_id`), never by the gateway-local one.
    // The onRequest hook below already refuses a terminal without one; this is the backstop for a
    // request that reaches here some other way, and it must never fall back to the local id.
    const terminalId = request.device.cloudDeviceId;
    if (!terminalId) throw new Error('cloud proxy reached by a terminal the cloud does not know');
    return {
      'x-device-id': deviceId,
      'x-device-credential': deviceCredential,
      'x-terminal-id': terminalId,
    };
  };

  const linkRevoked = (): boolean => {
    try {
      return options.linkRevoked?.() ?? false;
    } catch {
      // Unknown state: refusing locally is the safe side, the dead credential stays here.
      return true;
    }
  };

  await gateway.register(async (scope) => {
    scope.setErrorHandler((error, _request, reply) => {
      if (isUpstreamTransportError(error)) return replyUpstreamUnreachable(reply, { error });
      // Anything else is not the connection's fault: Fastify's own handler answers it as before.
      return reply.send(error);
    });
    scope.addHook('onRequest', async (request, reply) => {
      const refusal = judgeTerminalLink(request.device, {
        linkRevoked,
        offlineLinkPossible,
        offlineLinkMisses,
      });
      if (refusal) {
        return reply
          .status(refusal.status)
          .send({ error: { code: refusal.code, message: refusal.message } });
      }
      if (
        judgeOrigin(
          request.method,
          request.headers.host,
          request.headers.origin,
          allowedHostnames
        ) !== 'ok'
      ) {
        request.log.warn?.('Refused a proxied request whose Origin is not this gateway');
        return refuseOrigin(reply);
      }
    });

    // Static routes next to the wildcard below: the router prefers them, so only these two kitchen
    // calls are answered here and every other `/api/backend/*` call is still forwarded.
    if (options.localKds) {
      const {
        cloudBoardTimeoutMs = 2500,
        cloudBumpTimeoutMs = 8_000,
        ...kdsDeps
      } = options.localKds;
      const callCloud = async (
        request: FastifyRequest,
        path: string,
        init: { method: string; body?: string },
        timeoutMs: number
      ) => {
        const forwarded: Record<string, string> = { accept: 'application/json' };
        if (init.body !== undefined) forwarded['content-type'] = 'application/json';
        // As the proxy does: the kitchen session travels on, the terminal identity is replaced.
        for (const name of ['cookie', 'authorization'] as const) {
          const value = request.headers[name];
          if (typeof value === 'string') forwarded[name] = value;
        }
        const response = await fetch(`${cloudApiUrl}${path}`, {
          ...init,
          headers: { ...forwarded, ...identityHeaders(request) },
          signal: AbortSignal.timeout(timeoutMs),
        });
        return {
          status: response.status,
          contentType: response.headers.get('content-type'),
          body: await response.text(),
        };
      };
      registerLocalKdsRoutes(scope, {
        ...kdsDeps,
        fetchCloudBoard: (request) => {
          const query = request.url.includes('?')
            ? request.url.slice(request.url.indexOf('?'))
            : '';
          return callCloud(
            request,
            `/api/v1/kds/board${query}`,
            { method: 'GET' },
            cloudBoardTimeoutMs
          );
        },
        fetchCloudStations: (request) => {
          const query = request.url.includes('?')
            ? request.url.slice(request.url.indexOf('?'))
            : '';
          return callCloud(
            request,
            `/api/v1/kds/stations${query}`,
            { method: 'GET' },
            cloudBoardTimeoutMs
          );
        },
        fetchCloudExpo: (request) => {
          const query = request.url.includes('?')
            ? request.url.slice(request.url.indexOf('?'))
            : '';
          return callCloud(
            request,
            `/api/v1/kds/expo${query}`,
            { method: 'GET' },
            cloudBoardTimeoutMs
          );
        },
        forwardCloudRecall: (request, itemId, body) =>
          callCloud(
            request,
            `/api/v1/kds/items/${encodeURIComponent(itemId)}/recall`,
            { method: 'PATCH', body: JSON.stringify(body ?? {}) },
            cloudBumpTimeoutMs
          ),
        forwardCloudBump: (request, itemId, body) =>
          callCloud(
            request,
            `/api/v1/kds/items/${encodeURIComponent(itemId)}/bump`,
            { method: 'PATCH', body: JSON.stringify(body ?? {}) },
            cloudBumpTimeoutMs
          ),
      });
    }

    const forwardTo = (httpMethods: string[], timeout: number) =>
      scope.register(httpProxy, {
        upstream: cloudApiUrl,
        prefix: '/api/backend',
        rewritePrefix: '/api/v1',
        httpMethods,
        replyOptions: {
          timeout,
          // reply-from types the reply for any server (http2 too); this gateway's is plain http.
          onError: (reply, ctx) => void replyUpstreamUnreachable(reply as FastifyReply, ctx),
          rewriteRequestHeaders: (request, headers) => {
            const forwarded: Record<string, string | string[] | undefined> = { ...headers };
            for (const name of STRIPPED_CLIENT_HEADERS) delete forwarded[name];
            return { ...forwarded, ...identityHeaders(request as FastifyRequest) };
          },
          rewriteHeaders: (headers) => {
            const setCookie = headers['set-cookie'];
            if (!setCookie) return headers;
            const list = Array.isArray(setCookie) ? setCookie : [setCookie];
            return { ...headers, 'set-cookie': list.map(rewriteSetCookie) };
          },
        },
      });

    // Two registrations of the same proxy that differ in their timeout only: a call the cloud does not
    // answer in time gets a 504 here (see CloudProxyOptions.cloudReadTimeoutMs) instead of waiting out
    // undici's five minutes. A method can belong to one of them only, so no route is registered twice.
    await forwardTo(['GET', 'HEAD', 'OPTIONS'], cloudReadTimeoutMs);
    await forwardTo(['POST', 'PUT', 'PATCH', 'DELETE'], cloudWriteTimeoutMs);

    await scope.register(httpProxy, {
      upstream: cloudApiUrl,
      prefix: '/ws/kds',
      rewritePrefix: '/ws/kds',
      websocket: true,
      // The library builds the upstream handshake from this object (plus the browser's cookie),
      // not from the browser's own headers, so nothing else the client sent travels on. Its
      // typings do not list `rewriteRequestHeaders`, which the runtime reads (see index.js).
      wsClientOptions: {
        rewriteRequestHeaders: (
          headers: Record<string, string>,
          request: FastifyRequest
        ): Record<string, string> => ({
          ...headers,
          ...(request.headers.cookie ? { cookie: request.headers.cookie } : {}),
          ...identityHeaders(request),
        }),
      } as never,
    });
  });
}
