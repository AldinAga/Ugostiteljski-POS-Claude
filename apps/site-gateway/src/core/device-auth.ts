/**
 * INBOUND device authentication for the Site Gateway.
 *
 * WHY THIS EXISTS
 * ---------------
 * The Gateway is the box physically sitting in the restaurant, on the same LAN as guest
 * Wi-Fi, bound to 0.0.0.0:3100. Until this module existed, EVERY route was reachable by
 * anyone who knew the IP: mint a pairing code, unpair a terminal, rewrite gateway config,
 * create orders and cash payments under any tenant id they typed into the body, issue fiscal
 * invoices, and re-point a location's fiscal provider at 'mock' so the gateway printed fake
 * MOCK- invoice numbers.
 *
 * docs/architecture/deployment-topology.md §5.1 states the requirement verbatim:
 *   "LAN nije trusted" / "Gost na Wi-Fi mreži ne sme moći koristiti Gateway API samo zato što
 *   zna IP adresu" / "POS/KDS moraju imati device/session authorization."
 *
 * MECHANISM (deliberately identical to cloud-api's SyncDeviceAuthGuard)
 * --------------------------------------------------------------------
 * `X-Device-ID` + `X-Device-Credential`. The credential is a high-entropy random secret minted
 * exactly once when a terminal is stored (DevicePairingService.storeCloudTerminal / mintLocalTerminal) and stored
 * only as a SHA-256 hex digest in `device.credential_hash`. Comparison is
 * `crypto.timingSafeEqual` over the digests. Unknown device / revoked device / wrong credential
 * all produce ONE uniform 401 so the endpoint is not a device-id enumeration oracle. The
 * plaintext credential (and its digest) is never logged, on success or on failure.
 *
 * No parallel secret scheme is introduced -- this is the same credential shape the gateway
 * itself already presents OUTBOUND to cloud-api (`config.DEVICE_CREDENTIAL`, used by
 * HeartbeatWorker and OutboxWorker). The gap was only ever that the gateway issued credentials
 * and then never checked them on the way in.
 *
 * DEFAULT-DENY
 * ------------
 * Enforcement is a single root `onRequest` hook, so a route is protected by DEFAULT and a new
 * route added tomorrow is protected without anyone remembering to opt in. Exemption is an
 * explicit, enumerated allowlist (see EXEMPT_ROUTES) -- the opposite of a per-route
 * `preHandler`, which fails open on the route someone forgets.
 *
 * NO TRANSITIONAL / WARN-ONLY MODE
 * --------------------------------
 * Same call as cloud-api's /sync/events work, for a stronger reason. A time-boxed "log but
 * allow" mode is a bypass in production for as long as the box lasts, on the least trusted
 * network in the system. And there is no population of clients it could protect: no terminal
 * has ever been issued a gateway credential, because the redeem route never minted one. Every
 * deployed POS/KDS has to re-pair to obtain a credential regardless of what this hook does, and
 * re-pairing is a ~60-second, fully offline operator action per terminal. A transitional mode
 * would therefore buy nothing and cost the whole fix.
 */

import * as crypto from 'node:crypto';
import { mintCredential, verifyCredential } from '@platform/onboarding/pairing/node';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type Database from 'better-sqlite3';
import type { Logger } from './logger.js';
import type { WsTicketStore } from './ws-ticket.js';

export const DEVICE_ID_HEADER = 'x-device-id';
export const DEVICE_CREDENTIAL_HEADER = 'x-device-credential';
/** Optional: the build a terminal runs; stored so the cloud can show it. */
export const APP_VERSION_HEADER = 'x-app-version';
/** A terminal's last_seen_at is refreshed at most this often, so a busy till does not write per request. */
const LAST_SEEN_THROTTLE_MS = 60_000;
const MAX_APP_VERSION = 50;
/** Operator/bootstrap token for the pairing-mint route -- see registerDeviceAuth. */
export const ADMIN_TOKEN_HEADER = 'x-gateway-admin-token';

export interface AuthenticatedDevice {
  id: string;
  siteId: string;
  name: string | null;
  tenantId: string;
  locationId: string | null;
  /** The id the cloud knows this terminal by; null when it was never claimed there. */
  cloudDeviceId: string | null;
  /** 'pos' or 'kds' once the terminal has been redeemed with a typed code; null for older rows. */
  deviceType?: string | null;
  /** 'local' for a row this gateway created itself (6-digit code), 'cloud' for a cloud claim. */
  origin?: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the device-auth hook. Undefined only on exempt routes. */
    device?: AuthenticatedDevice;
    /** Authenticated tenant. THE only tenant source for handlers -- never `body.tenantId`. */
    tenantId?: string;
    /** Authenticated device's location, when the gateway was configured with one. */
    locationId?: string;
    /** True when the request authenticated with the operator admin token, not a device. */
    isGatewayAdmin?: boolean;
  }
}

/**
 * SHA-256 hex of a high-entropy secret that is not a device credential: the operator token, a
 * pairing request's secret, a locator token. Device credentials go through the shared package's
 * hashCredential / verifyCredential, which compute the same digest.
 */
export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * Mints the plaintext credential handed to a terminal exactly once, at pairing redemption. The
 * shared package's mintCredential (32 random bytes, hex), kept under this name for its callers.
 */
export const generateDeviceCredential: () => string = mintCredential;

/**
 * Constant-time comparison of two hex digests. `crypto.timingSafeEqual` throws on unequal-length
 * buffers rather than returning false, so length is checked first -- mirrors cloud-api's
 * SyncDeviceAuthGuard.timingSafeEqualHex.
 */
export function timingSafeEqualHex(expectedHex: string, providedHex: string): boolean {
  const expected = Buffer.from(expectedHex, 'utf8');
  const provided = Buffer.from(providedHex, 'utf8');
  if (expected.length !== provided.length) return false;
  return crypto.timingSafeEqual(expected, provided);
}

interface DeviceRow {
  id: string;
  site_id: string;
  name: string | null;
  credential_hash: string | null;
  tenant_id: string | null;
  location_id: string | null;
  status: string | null;
  cloud_device_id: string | null;
  device_type: string | null;
  origin: string | null;
}

export type DeviceAuthFailure =
  'MISSING_CREDENTIAL' | 'INVALID_CREDENTIAL' | 'DEVICE_NOT_PROVISIONED';

export type DeviceAuthResult =
  { ok: true; device: AuthenticatedDevice } | { ok: false; reason: DeviceAuthFailure };

export class DeviceAuthService {
  constructor(
    private readonly db: Database.Database,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now
  ) {}

  authenticate(
    deviceId: string | undefined,
    credential: string | undefined,
    appVersion?: string
  ): DeviceAuthResult {
    if (!deviceId || !credential) {
      return { ok: false, reason: 'MISSING_CREDENTIAL' };
    }

    const row = this.db
      .prepare(
        `SELECT id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id,
                device_type, origin
           FROM device WHERE id = ?`
      )
      .get(deviceId) as DeviceRow | undefined;

    // The shared check runs first, for every request: it digests the presented value before any
    // early return, so an unknown, revoked or credential-less id costs the same work as a wrong
    // credential and its timing cannot tell them apart. Constant time, false (never a throw).
    const verified = verifyCredential(row?.credential_hash ?? null, credential);

    // ONE uniform failure for unknown / revoked / never-issued-a-credential / wrong-credential.
    // Anything more specific turns this into a device-id enumeration oracle.
    if (!row || row.status === 'revoked' || !row.credential_hash) {
      this.logger.warn(
        { deviceId },
        'Rejected gateway request for an unknown, revoked or un-provisioned device'
      );
      return { ok: false, reason: 'INVALID_CREDENTIAL' };
    }

    if (!verified) {
      this.logger.warn({ deviceId }, 'Rejected gateway request with an invalid device credential');
      return { ok: false, reason: 'INVALID_CREDENTIAL' };
    }

    // A device with no tenant cannot scope a write, and every route past this point writes or
    // reads tenant-scoped data. Reported distinctly ONLY in logs -- the wire response is the
    // same 401 (this branch is reachable only with a VALID credential, so it leaks nothing to
    // an attacker, but an operator needs to see it to fix TENANT_ID on the gateway host).
    if (!row.tenant_id) {
      this.logger.error(
        { deviceId },
        'Device authenticated but has no tenant_id (gateway paired without TENANT_ID configured); re-pair after setting TENANT_ID'
      );
      return { ok: false, reason: 'DEVICE_NOT_PROVISIONED' };
    }

    this.recordUse(row.id, appVersion);

    return {
      ok: true,
      device: {
        id: row.id,
        siteId: row.site_id,
        name: row.name,
        tenantId: row.tenant_id,
        locationId: row.location_id,
        cloudDeviceId: row.cloud_device_id ?? null,
        deviceType: row.device_type ?? null,
        origin: row.origin ?? null,
      },
    };
  }

  /**
   * Resolves the terminal a consumed WebSocket ticket was issued to. The ticket proved the
   * credential a moment ago, but the terminal may have been revoked since (up to 30 s), so the
   * row is read again instead of trusting a snapshot taken at issue time.
   */
  authenticateById(deviceId: string): AuthenticatedDevice | null {
    const row = this.db
      .prepare(
        `SELECT id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id,
                device_type, origin
           FROM device WHERE id = ?`
      )
      .get(deviceId) as DeviceRow | undefined;
    if (!row || row.status === 'revoked' || !row.credential_hash || !row.tenant_id) return null;
    return {
      id: row.id,
      siteId: row.site_id,
      name: row.name,
      tenantId: row.tenant_id,
      locationId: row.location_id,
      cloudDeviceId: row.cloud_device_id ?? null,
      deviceType: row.device_type ?? null,
      origin: row.origin ?? null,
    };
  }

  /**
   * Notes that a terminal just authenticated (its last_seen_at / app_version feed the heartbeat
   * report). The throttle is the UPDATE's own WHERE clause, so it survives a restart and needs no
   * in-memory state. Bookkeeping only: a failure here must never reject a valid request.
   */
  private recordUse(deviceId: string, appVersion: string | undefined): void {
    try {
      const now = this.now();
      this.db
        .prepare(
          `UPDATE device SET last_seen_at = ?, app_version = COALESCE(?, app_version)
             WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at <= ?)`
        )
        .run(
          new Date(now).toISOString(),
          appVersion ? appVersion.slice(0, MAX_APP_VERSION) : null,
          deviceId,
          new Date(now - LAST_SEEN_THROTTLE_MS).toISOString()
        );
    } catch (err) {
      this.logger.warn({ err, deviceId }, 'Could not record terminal use');
    }
  }
}

/** `${METHOD} ${path}` pairs that bypass device auth, each with its own justification. */
const EXEMPT_ROUTES = new Set<string>([
  // Liveness/readiness/health probes: consumed by the Windows service wrapper and by ops
  // monitoring, which have no pairing identity. They expose no tenant business data and
  // perform no writes.
  'GET /live',
  'GET /ready',
  'GET /health',
  // Prometheus scrape. The scraper is infrastructure, not a paired terminal, so it cannot hold
  // a device credential. The body is aggregate counters only (queue depths, status counts) --
  // no order contents, no money amounts, no tenant identifiers. RESIDUAL RISK, accepted and
  // recorded here: a guest on the LAN can read those counters. The mitigation is network-level
  // (deployment-topology.md §5.2's separate operational LAN), not another secret in this app.
  'GET /metrics',
  // (The typed-code routes -- 6-digit verify, cloud-code redeem -- were exempt here until tills
  // and kitchen screens moved to approval. They are deleted, so they are no longer listed: an
  // exemption for a route that does not exist would quietly exempt whatever reuses the path.)
  //
  // A terminal the cloud registered, on the gateway's NEW address, holds no credential on that
  // origin. Its control is the 256-bit locator token (stored here only as SHA-256) plus the
  // pairing limiter; success rotates the credential. See the route in api/routes.ts.
  'POST /api/pairing/adopt',
  // A new till or kitchen screen asking to be approved by the owner, and polling for the answer.
  // It holds no credential yet. Asking is allowed only from a private LAN address and counts
  // against the same limiter; polling is controlled by the 256-bit request secret (stored here
  // only as SHA-256), and the credential an approval produces is handed out once. See the routes
  // in api/routes.ts and components/pairing-requests.ts.
  'POST /api/pairing/requests',
  'GET /api/pairing/requests/:id',
  // The local service page (api/admin-page.ts): static markup and its script, no data and no
  // secret. Everything the page DOES goes through the protected API with the service token.
  'GET /admin',
  'GET /admin/app.js',
  // The setup page an owner opens at the gateway's bare address, and its script: static, no data
  // and no secret. What it shows comes from GET /api/setup-status below.
  'GET /',
  'GET /setup.js',
  // The printable A6 sticker (api/sticker-page.ts) the installer opens on the gateway PC, and its
  // print script. It shows only this gateway's LAN address, a QR of it and the hostname -- the
  // same address a guest on the LAN already reached it by. Never the claim code or anything
  // from the cloud link: the route is given only the address and hostname, nothing else.
  'GET /nalepnica',
  'GET /nalepnica.js',
  // The shared "Nazad na vrh" script of the three pages above: static, no data and no secret.
  'GET /to-top.js',
  // The Geist font files of the same pages (api/fonts.ts): two exact, fixed routes serving two
  // public woff2 files. No path parameter, no directory serving.
  'GET /fonts/geist-latin-wght-normal.woff2',
  'GET /fonts/geist-latin-ext-wght-normal.woff2',
  // What the setup page needs to say who this gateway belongs to. By design it carries only
  // names, the licence yes/no and a 4-character fingerprint: no ids, no credential. RESIDUAL RISK,
  // accepted: a guest on the LAN can read the restaurant's name.
  'GET /api/setup-status',
]);

/**
 * Routes that accept EITHER an authenticated device OR the operator's `GATEWAY_ADMIN_TOKEN`
 * (compared timing-safe): what the operator page reads before or besides any paired till.
 */
const ADMIN_TOKEN_ROUTES = new Set<string>([
  // Read-only list of paired devices for the operator page.
  'GET /api/pairing/devices',
]);

/**
 * Routes that need no credential at all while this gateway is NOT linked, and the admin token
 * once it is. An unlinked gateway has no paired devices and nothing to protect: the only way to
 * make it useful is for its owner to type the pairing code on its setup page, and requiring a
 * token nobody has yet would defeat the point. The pairing code is the control (single-use, ten
 * minutes, bound at the cloud to the announcement the wizard picked). Once linked, replacing the
 * link decides which tenant money is written into, so it falls back to the admin token.
 */
const UNLINKED_ONLY_ROUTES = new Set<string>(['POST /api/cloud-link']);

/**
 * Routes for the OPERATOR alone: the admin token is the only way in, and there is no fallback
 * to a device credential. Dead-lettered sync events carry order/payment metadata and
 * requeueing them re-sends money events to the cloud; that is a decision for whoever holds the
 * gateway's admin token, not for any till that happens to be paired.
 */
const ADMIN_ONLY_ROUTES = new Set<string>([
  'GET /api/outbox/failed',
  // Read-only summary of the same rows (reasons grouped, never a payload); same audience.
  'GET /api/outbox/overview',
  'POST /api/outbox/requeue',
  'POST /api/outbox/skip',
  // Copies the whole database to disk: operator only.
  'POST /api/backup/run',
  // A paired till must never be able to read or re-point the link.
  'GET /api/cloud-link',
]);

/**
 * The till and kitchen-screen bundles (api/app-hosting.ts). They are public files: the same
 * build anyone can download from the cloud, with no data in it, and a browser cannot attach a
 * credential header to the page load or to a <script> tag that fetches them. Exempt for GET only
 * (HEAD is judged as GET by routeKey); everything the apps then DO goes through the protected API.
 */
const APP_STATIC_PREFIXES = ['/kasa', '/kuhinja'];
const APP_STATIC_ROUTES = new Set(APP_STATIC_PREFIXES.flatMap((p) => [p, `${p}/`, `${p}/*`]));

function isAppStaticRequest(request: FastifyRequest, key: string): boolean {
  if (!key.startsWith('GET ')) return false;
  const routed = request.routeOptions?.url;
  if (routed) return APP_STATIC_ROUTES.has(routed);
  // Unrouted: a client-side deep link answered by the app's not-found handler. Judged on the
  // decoded path with every dot-segment refused, so '/kasa/%2e%2e/api/...' cannot ride the
  // exemption into a protected route's neighbourhood.
  const path = key.slice(4);
  if (path.split('/').some((segment) => segment === '..' || segment === '.')) return false;
  return APP_STATIC_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`));
}

function readHeader(value: unknown): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * The key the allow/deny sets are matched against. It must name the route that will actually
 * RUN, not the raw URL: the router percent-decodes the path, so `GET /api/outbox/%66ailed`
 * reaches the `/api/outbox/failed` handler while the raw URL is not in ADMIN_ONLY_ROUTES — which
 * turned "admin token only" into "any paired device". The matched route pattern is exact for
 * every routed request; for an unrouted one (a 404 in the making) the decoded path is used.
 */
function routeKey(request: FastifyRequest): string {
  // Fastify answers HEAD with the GET handler (exposeHeadRoutes), so it is judged as GET.
  const raw = (request.method ?? 'GET').toUpperCase();
  const method = raw === 'HEAD' ? 'GET' : raw;
  const routed = request.routeOptions?.url;
  if (routed) return `${method} ${routed}`;

  let path = (request.url ?? '').split('?')[0] ?? '';
  try {
    path = decodeURIComponent(path);
  } catch {
    // Malformed escapes: keep the raw path; it matches no allowlist entry and so fails closed.
  }
  // Normalise a single trailing slash so '/health/' cannot be used to dodge (or to falsely
  // match) the allowlist.
  const normalised = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  return `${method} ${normalised}`;
}

export interface DeviceAuthHookOptions {
  /** Raw operator token; when unset the admin-token path is unavailable (fail closed). */
  adminToken?: string;
  /**
   * Whether this gateway already belongs to a restaurant (or is configured by hand). Decides
   * UNLINKED_ONLY_ROUTES. When omitted the gateway counts as linked: failing closed.
   */
  isLinked?: () => boolean;
  /**
   * Tickets for the kitchen screen's WebSocket. The /ws/kds upgrade is authenticated by a ticket
   * ALONE (a browser cannot send the credential headers on a handshake); without a store that
   * path is refused outright.
   */
  wsTickets?: WsTicketStore;
}

/** The kitchen socket's route keys (the proxy mounts the bare path and a wildcard under it). */
function isKdsSocketKey(key: string): boolean {
  return (
    key === 'GET /ws/kds' ||
    key.startsWith('GET /ws/kds/') ||
    // The kitchen socket served by the gateway itself, without the cloud (api/kds-local-socket.ts).
    key === 'GET /ws/kds-local'
  );
}

const UNAUTHORIZED_BODY = {
  error: {
    code: 'DEVICE_UNAUTHORIZED',
    message: 'Valid X-Device-ID and X-Device-Credential headers are required',
  },
};

/**
 * Installs the default-deny inbound auth hook. MUST be registered before the routes it
 * protects (Fastify applies root hooks to routes in the same encapsulation context).
 */
export function registerDeviceAuth(
  gateway: FastifyInstance,
  auth: DeviceAuthService,
  logger: Logger,
  options: DeviceAuthHookOptions = {}
): void {
  const adminTokenDigest = options.adminToken ? sha256Hex(options.adminToken) : null;
  const linked = (): boolean => {
    try {
      return (options.isLinked ?? (() => true))();
    } catch {
      // Cannot tell: keep the door shut.
      return true;
    }
  };

  gateway.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    // CORS preflight carries no credentials by design and is answered by @fastify/cors.
    if ((request.method ?? '').toUpperCase() === 'OPTIONS') return;

    const key = routeKey(request);
    if (EXEMPT_ROUTES.has(key)) return;
    if (isAppStaticRequest(request, key)) return;

    if (isKdsSocketKey(key)) {
      // Ticket only: the credential headers are deliberately not accepted here, so there is one
      // way onto this socket and it is single-use.
      const url = new URL(request.raw.url ?? '', 'http://gateway.invalid');
      const tickets = url.searchParams.getAll('ticket');
      const store = options.wsTickets;
      const deviceId = store && tickets.length === 1 ? store.consume(tickets[0]!) : null;
      const device = deviceId ? auth.authenticateById(deviceId) : null;
      if (!device) return reply.status(401).send(UNAUTHORIZED_BODY);
      // The ticket is the gateway's business: the cloud never sees it. The proxy builds the
      // upstream URL from the request URL, so it is removed here, before the proxy runs.
      url.searchParams.delete('ticket');
      request.raw.url = `${url.pathname}${url.search}`;
      request.device = device;
      request.tenantId = device.tenantId;
      request.locationId = device.locationId ?? undefined;
      return;
    }

    // Only an unlinked gateway lets the owner in with the code alone; every other case is the
    // same as an admin-only route.
    if (UNLINKED_ONLY_ROUTES.has(key) && !linked()) {
      // No credential needed, but a caller who does present the service token is still the
      // operator: the route lets only the operator choose the cloud address and the names.
      const presented = readHeader(request.headers[ADMIN_TOKEN_HEADER]);
      if (
        presented &&
        adminTokenDigest &&
        timingSafeEqualHex(adminTokenDigest, sha256Hex(presented))
      ) {
        request.isGatewayAdmin = true;
      }
      return;
    }

    const adminOnly = ADMIN_ONLY_ROUTES.has(key) || UNLINKED_ONLY_ROUTES.has(key);
    if (adminOnly || ADMIN_TOKEN_ROUTES.has(key)) {
      const presented = readHeader(request.headers[ADMIN_TOKEN_HEADER]);
      if (
        presented &&
        adminTokenDigest &&
        timingSafeEqualHex(adminTokenDigest, sha256Hex(presented))
      ) {
        request.isGatewayAdmin = true;
        return;
      }
      if (adminOnly) {
        // Same uniform body as every other auth failure.
        return reply.status(401).send({
          error: {
            code: 'DEVICE_UNAUTHORIZED',
            message: 'Valid X-Device-ID and X-Device-Credential headers are required',
          },
        });
      }
      // Fall through: an already-paired terminal may also mint a code for the next one.
    }

    const result = auth.authenticate(
      readHeader(request.headers[DEVICE_ID_HEADER]),
      readHeader(request.headers[DEVICE_CREDENTIAL_HEADER]),
      readHeader(request.headers[APP_VERSION_HEADER])
    );

    if (!result.ok) {
      // Uniform body for every failure reason, matching the uniform 401 in cloud-api.
      return reply.status(401).send({
        error: {
          code: 'DEVICE_UNAUTHORIZED',
          message: 'Valid X-Device-ID and X-Device-Credential headers are required',
        },
      });
    }

    request.device = result.device;
    request.tenantId = result.device.tenantId;
    request.locationId = result.device.locationId ?? undefined;
  });

  if (!adminTokenDigest) {
    logger.warn(
      'GATEWAY_ADMIN_TOKEN is not set: the operator page (/admin) cannot read the device list ' +
        'or the sync dead letters until the operator sets GATEWAY_ADMIN_TOKEN.'
    );
  }
}

/**
 * Resolves the tenant a handler must write under. The authenticated device is the ONLY source.
 * A body/query-supplied `tenantId` that DISAGREES is treated as an attack signal and rejected,
 * not silently overridden -- same rule cloud-api's SyncDeviceAuthGuard applies to `x-tenant-id`.
 *
 * Returns `null` after having already sent the reply, so callers `if (!scope) return;`.
 */
export function resolveTenantScope(
  request: FastifyRequest,
  reply: FastifyReply,
  claimed?: { tenantId?: string; locationId?: string }
): { tenantId: string; locationId: string } | null {
  const tenantId = request.tenantId;
  if (!tenantId) {
    // Unreachable through the hook; a defensive stop rather than an implicit '' tenant.
    reply.status(401).send({
      error: { code: 'DEVICE_UNAUTHORIZED', message: 'No authenticated device tenant' },
    });
    return null;
  }

  if (claimed?.tenantId && claimed.tenantId !== tenantId) {
    request.log?.warn?.(
      'Rejected request whose body tenantId disagrees with the authenticated device'
    );
    reply.status(403).send({
      error: {
        code: 'TENANT_MISMATCH',
        message: 'tenantId does not match the authenticated device',
      },
    });
    return null;
  }

  const deviceLocation = request.locationId;
  if (deviceLocation && claimed?.locationId && claimed.locationId !== deviceLocation) {
    reply.status(403).send({
      error: {
        code: 'LOCATION_MISMATCH',
        message: 'locationId does not match the authenticated device',
      },
    });
    return null;
  }

  // A gateway configured without LOCATION_ID has no location to bind to, so the caller's value
  // is accepted in that case only -- it can never override a location the device HAS.
  return { tenantId, locationId: deviceLocation ?? claimed?.locationId ?? '' };
}
