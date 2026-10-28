import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type Database from 'better-sqlite3';
import { Type } from '@sinclair/typebox';
import type { Logger } from '../core/logger.js';
import type { LicenceSnapshot } from '../licensing/licence-manager.js';
import type { HardLockManager } from '../components/hard-lock.js';
import {
  INVALID_CODE_OUTCOME,
  PairingCodeLimitError,
  type CloudRedeemOutcome,
  type DevicePairingService,
} from '../components/device-pairing.js';
import type { ModuleAccessResolver } from '../components/module-access-resolver.js';
import {
  getOutboxStatus,
  listFailedOutbox,
  listStuckOutboxHeads,
  requeueFailedOutbox,
  skipOutboxEvent,
} from '../components/outbox-status.js';
import { PairingAttemptLimiter } from '../core/pairing-rate-limit.js';
import { PairingRequestStore } from '../components/pairing-requests.js';
import { requireEmployee, type EmployeeAssertionVerifier } from '../core/employee-assertion.js';

/**
 * Every route below is protected by the default-deny device-auth hook (core/device-auth.ts),
 * except `POST /api/pairing/verify` (a not-yet-paired device holds no credential; its control
 * is the one-time code plus the rate limiter here) and `POST /api/pairing/generate` (device
 * credential OR operator admin token). The other pairing routes a credential-less device uses
 * (redeem, adopt, and asking to be approved: `/api/pairing/requests`) carry their own controls,
 * described at each route.
 *
 * Every route that takes a body / params / query declares a typebox `schema`, so a malformed
 * request is rejected by Fastify's validator BEFORE any handler -- and before any database
 * write. `additionalProperties: false` on bodies is deliberate: an unknown field is far more
 * likely to be an attempt to smuggle a field a handler once trusted (`tenantId`) than a
 * forward-compatible client.
 */

const KeyParams = Type.Object(
  { key: Type.String({ minLength: 1, maxLength: 128 }) },
  { additionalProperties: false }
);

/**
 * What a person typed -> the code to send, or null when it cannot be a code. Strips spaces and
 * hyphens and uppercases, then accepts only 8 letters/digits. This is a SHAPE check, not the
 * code alphabet: the alphabet lives in @pos/contracts (isWellFormedCode) and the cloud applies it
 * when it hashes; copying it here would let the two drift apart and refuse a valid code.
 */
export function normaliseTypedCode(input: string): string | null {
  if (input.length > 64) return null;
  const code = input.replace(/[\s-]+/g, '').toUpperCase();
  return /^[A-Z0-9]{8}$/.test(code) ? code : null;
}

export interface ApiRouteDeps {
  pairingLimiter?: PairingAttemptLimiter;
  refreshThrottle?: RefreshThrottle;
  pairingRequests?: PairingRequestStore;
  /**
   * Whether the gateway can reach the owner through the cloud. Without it nobody can approve a
   * request, so asking is refused honestly. Defaults to "not linked": an unwired gateway must not
   * hand out requests that can never be decided.
   */
  isCloudLinked?: () => boolean;
  /**
   * Whether the relay's last cloud call succeeded (PairingRequestRelay.cloudReachable). A till
   * may approve a waiting device only while it is false: with the cloud answering, the owner
   * approves in Upravljanje lokalom, where the terminal is registered at once. Defaults to
   * "reachable", so an unwired gateway never mints terminals on a till's word.
   */
  isCloudReachable?: () => boolean;
  /** Verifies the till's employee for a local approval. Without one, every approval is refused. */
  employeeVerifier?: EmployeeAssertionVerifier;
}

/** The permission a local approval needs; cloud-api puts it into the employee assertion. */
const APPROVE_PERMISSION = 'settings.manage';

/**
 * True for an address on the restaurant's own network: 10/8, 172.16/12, 192.168/16, 127/8, ::1
 * and fc00::/7 (an IPv4 address may arrive IPv4-mapped, `::ffff:192.168.1.20`). Asking to be
 * approved is a LAN act -- the owner compares a number shown on a screen in the room -- so a
 * request from anywhere else is refused before anything is stored.
 */
export function isPrivateLanAddress(ip: string): boolean {
  const lower = ip.trim().toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  const v4 = mapped ? mapped[1]! : lower;
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
  if (octets) {
    const [a, b] = [Number(octets[1]), Number(octets[2])];
    if (octets.slice(1).some((o) => Number(o) > 255)) return false;
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (lower === '::1') return true;
  // fc00::/7: the first byte is fc or fd. Require a colon so 'fdx' or a hostname cannot match.
  return /^f[cd][0-9a-f]{0,2}:/.test(lower);
}

const PAIRING_REQUEST_NOT_FOUND_BODY = {
  error: {
    code: 'PAIRING_REQUEST_NOT_FOUND',
    message: 'Zahtev nije pronađen ili je istekao. Zatražite ponovo.',
  },
};

/**
 * Sliding one-minute window per caller. In memory, like PairingAttemptLimiter: the window is
 * a minute and a restart that resets it needs host access anyway.
 */
export class RefreshThrottle {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit = 6,
    private readonly windowMs = 60_000,
    private readonly now: () => number = () => Date.now()
  ) {}

  take(key: string): boolean {
    const t = this.now();
    const recent = (this.hits.get(key) ?? []).filter((h) => t - h < this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(t);
    this.hits.set(key, recent);
    return true;
  }
}

/** The slice of LicenceManager the licence routes use. */
export interface LicenceRouteSource {
  evaluate(): LicenceSnapshot;
  refreshLicence(): Promise<void>;
}

export function registerApiRoutes(
  gateway: FastifyInstance,
  db: Database.Database,
  logger: Logger,
  licence: LicenceRouteSource,
  hardLockManager: HardLockManager,
  devicePairing: DevicePairingService,
  moduleAccess: ModuleAccessResolver,
  deps: ApiRouteDeps = {}
): void {
  const pairingLimiter = deps.pairingLimiter ?? new PairingAttemptLimiter();
  const refreshThrottle = deps.refreshThrottle ?? new RefreshThrottle();
  const pairingRequests = deps.pairingRequests ?? new PairingRequestStore(db);
  const isCloudLinked = deps.isCloudLinked ?? (() => false);
  const isCloudReachable = deps.isCloudReachable ?? (() => true);

  /**
   * The two approve-on-a-till routes: a till (never a kitchen screen, which has no staff session)
   * with a manager logged in. True when the caller may go on; otherwise the 403 is already sent.
   */
  function requireManagerAtTill(request: FastifyRequest, reply: FastifyReply): boolean {
    if (request.device?.deviceType !== 'pos') {
      reply.status(403).send({
        error: {
          code: 'PAIRING_NOT_ALLOWED',
          message: 'Uređaje koji čekaju može da odobri samo kasa.',
        },
      });
      return false;
    }
    const managerRequired = () =>
      reply.status(403).send({
        error: { code: 'MANAGER_REQUIRED', message: 'Odobriti može samo vlasnik ili menadžer.' },
      });
    if (!deps.employeeVerifier) {
      managerRequired();
      return false;
    }
    const employee = requireEmployee(request, reply, deps.employeeVerifier);
    if (!employee) return false;
    if (!employee.permissions.has(APPROVE_PERMISSION)) {
      managerRequired();
      return false;
    }
    return true;
  }

  // Device identity (legacy single-row helpers)
  gateway.get('/api/device', async (_request, reply) => {
    const device = db
      .prepare(
        'SELECT id, site_id, name, tenant_id, location_id, status, created_at, updated_at FROM device LIMIT 1'
      )
      .get() as Record<string, unknown> | undefined;

    if (!device) {
      return reply.status(404).send({ error: 'Device not configured' });
    }

    return reply.send({ device });
  });

  gateway.post(
    '/api/device',
    {
      schema: {
        body: Type.Object(
          {
            id: Type.String({ minLength: 1, maxLength: 128 }),
            siteId: Type.String({ minLength: 1, maxLength: 128 }),
            name: Type.Optional(Type.String({ maxLength: 200 })),
          },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const { id, siteId, name } = request.body as {
        id: string;
        siteId: string;
        name?: string;
      };

      db.prepare(
        `INSERT INTO device (id, site_id, name)
       VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         site_id = excluded.site_id,
         name = excluded.name,
         updated_at = datetime('now')`
      ).run(id, siteId, name || null);

      logger.info({ deviceId: id, siteId }, 'Device registered');

      return reply.send({ id, siteId, name });
    }
  );

  // Local config management
  gateway.get('/api/config/:key', { schema: { params: KeyParams } }, async (request, reply) => {
    const { key } = request.params as { key: string };
    const config = db.prepare('SELECT * FROM local_config WHERE key = ?').get(key) as
      { value: string } | undefined;

    if (!config) {
      return reply.status(404).send({ error: 'Config not found' });
    }

    try {
      return reply.send({ key, value: JSON.parse(config.value) });
    } catch {
      return reply.send({ key, value: config.value });
    }
  });

  gateway.put(
    '/api/config/:key',
    {
      schema: {
        params: KeyParams,
        body: Type.Object({ value: Type.Unknown() }, { additionalProperties: false }),
      },
    },
    async (request, reply) => {
      const { key } = request.params as { key: string };
      const { value } = request.body as { value: unknown };

      db.prepare(
        `INSERT INTO local_config (key, value)
       VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = datetime('now')`
      ).run(key, JSON.stringify(value));

      return reply.send({ key, value });
    }
  );

  // Outbox status
  gateway.get('/api/outbox/status', async (_request, reply) => {
    const status = getOutboxStatus(db);

    return reply.send({
      pending: status.pending,
      failed: status.failed,
      retrying: status.retrying,
      oldestPendingCreatedAt: status.oldestPendingCreatedAt,
      oldestPendingAgeSeconds: status.oldestPendingAgeSeconds,
    });
  });

  // Dead-lettered and stuck sync events, for the operator page. Admin token ONLY
  // (core/device-auth.ts ADMIN_ONLY_ROUTES): a paired till's credential does not open these.
  gateway.get('/api/outbox/failed', async (_request, reply) => {
    return reply.send({
      status: getOutboxStatus(db),
      failed: listFailedOutbox(db),
      stuck: listStuckOutboxHeads(db),
    });
  });

  // Escape hatch for a stuck head: dead-letters that one event so its order's later events
  // (payments included) can flow. Never deletes it; it stays requeueable.
  gateway.post(
    '/api/outbox/skip',
    {
      schema: {
        body: Type.Object(
          { id: Type.String({ minLength: 1, maxLength: 128 }) },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const { id } = request.body as { id: string };
      if (!skipOutboxEvent(db, id)) {
        return reply.status(404).send({ error: 'Event is not pending' });
      }
      logger.warn({ eventId: id }, 'Operator skipped (dead-lettered) a stuck outbox event');
      return reply.send({ skipped: true });
    }
  );

  gateway.post(
    '/api/outbox/requeue',
    {
      schema: {
        body: Type.Object(
          {
            ids: Type.Optional(
              Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 500 })
            ),
          },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const { ids } = (request.body ?? {}) as { ids?: string[] };
      const requeued = requeueFailedOutbox(db, ids);
      logger.warn(
        { requeued, scoped: ids !== undefined },
        'Operator requeued dead-lettered outbox events'
      );
      return reply.send({ requeued });
    }
  );

  // Inbox status
  gateway.get('/api/inbox/status', async (_request, reply) => {
    const unprocessed = db
      .prepare('SELECT COUNT(*) as count FROM inbox WHERE processed_at IS NULL')
      .get() as { count: number };

    return reply.send({
      unprocessed: unprocessed.count,
    });
  });

  // Licence routes (the paths keep their historical "entitlement" name; POS clients and the
  // hard-lock allow-list's `refresh_entitlement` know them). The licence is this gateway's own
  // Centralni admin installation licence, verified offline; nothing here is per-tenant input,
  // and nothing secret (the installation key) is ever part of the answer.
  gateway.get('/api/entitlement/status', async (_request, reply) => {
    const hl = await hardLockManager.getStatus();
    const licence = hl.licence;
    return reply.send({
      licence: licence && {
        state: licence.state,
        reason: licence.reason ?? null,
        modules: licence.modules,
        installationId: licence.installationId,
        revision: licence.revision,
        subscriptionStatus: licence.subscriptionStatus,
        validUntil: licence.validUntil,
        graceUntil: licence.graceUntil,
        activated: licence.activated,
        revoked: licence.revoked,
        activationError: licence.activationError,
        lastRefreshAt: licence.lastRefreshAt,
        lastRefreshError: licence.lastRefreshError,
      },
      hardLock: {
        isLocked: hl.isLocked,
        reason: hl.reason,
        reasonCode: hl.reasonCode,
      },
      lastActivatedRevision: hl.lastActivatedRevision,
      lastTrustedCentralTime: hl.lastTrustedCentralTime,
    });
  });

  gateway.post('/api/entitlement/refresh', async (request, reply) => {
    // Exempt from hard lock, so always reachable by a paired till, and each call is a signed
    // request to Centralni admin: a stuck client must not turn it into a flood.
    const key = request.device?.id ?? request.ip;
    if (!refreshThrottle.take(key)) {
      return reply.status(429).send({
        error: {
          code: 'TOO_MANY_REFRESHES',
          message: 'Previše zahteva za osvežavanje licence. Sačekajte minut pa pokušajte ponovo.',
        },
      });
    }
    await licence.refreshLicence();
    const state = await hardLockManager.forceRefresh();
    const snapshot = licence.evaluate();
    return reply.send({
      state: snapshot.state,
      reason: snapshot.reason ?? null,
      revision: snapshot.revision,
      error: snapshot.lastRefreshError,
      hardLock: { isLocked: state.isLocked, reason: state.reason, reasonCode: state.reasonCode },
    });
  });

  gateway.get(
    '/api/entitlement/module/:moduleId',
    {
      schema: {
        params: Type.Object(
          { moduleId: Type.String({ minLength: 1, maxLength: 128 }) },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const params = request.params as { moduleId: string };
      const access = moduleAccess.resolve({
        tenantId: request.tenantId ?? '',
        moduleKey: params.moduleId,
      });
      return reply.send({
        moduleId: params.moduleId,
        enabled: access.enabled,
        reason: access.reason,
        config: access.config,
      });
    }
  );

  // Hard-lock routes
  gateway.get('/api/hard-lock/status', async (_request, reply) => {
    const status = await hardLockManager.getStatus();
    return reply.send(status);
  });

  gateway.post('/api/hard-lock/refresh', async (_request, reply) => {
    const state = await hardLockManager.forceRefresh();
    return reply.send(state);
  });

  // Device pairing routes.
  //
  // MINT: authorised by an already-paired device credential OR the operator's
  // GATEWAY_ADMIN_TOKEN (see core/device-auth.ts ADMIN_TOKEN_ROUTES). Previously this was open
  // to anyone on the LAN, which made the whole pairing scheme decorative.
  gateway.post(
    '/api/pairing/generate',
    {
      schema: {
        body: Type.Optional(
          Type.Object(
            {
              deviceType: Type.Optional(
                Type.Union([Type.Literal('pos'), Type.Literal('kds'), Type.Literal('mobile')])
              ),
              name: Type.Optional(Type.String({ maxLength: 200 })),
            },
            { additionalProperties: false }
          )
        ),
      },
    },
    async (request, reply) => {
      const body = request.body as
        { deviceType?: 'pos' | 'kds' | 'mobile'; name?: string } | undefined;
      const deviceType = body?.deviceType ?? 'pos';

      // A code made here becomes a permanent cloud-linked device on the next heartbeat, so who may
      // make one matters: the operator (service token), or a till. A kitchen screen, an older
      // untyped pairing or a mobile device holds a credential that must not buy new tills (and
      // revoking it would not revoke what it made). A till may also not make a mobile code.
      if (!request.isGatewayAdmin) {
        if (request.device?.deviceType !== 'pos') {
          return reply.status(403).send({
            error: {
              code: 'PAIRING_NOT_ALLOWED',
              message: 'Kod za novi uređaj može da napravi samo kasa.',
            },
          });
        }
        if (deviceType === 'mobile') {
          return reply.status(403).send({
            error: {
              code: 'PAIRING_TYPE_NOT_ALLOWED',
              message: 'Sa kase može da se napravi kod samo za kasu ili kuhinjski ekran.',
            },
          });
        }
      }

      let code;
      try {
        code = await devicePairing.generatePairingCode(deviceType, body?.name);
      } catch (err) {
        if (err instanceof PairingCodeLimitError) {
          return reply.status(403).send({
            error: {
              code: 'TOO_MANY_LIVE_CODES',
              message:
                'Već postoji 5 važećih kodova. Iskoristite ih ili sačekajte da isteknu, pa pokušajte ponovo.',
            },
          });
        }
        throw err;
      }
      return reply.send({
        code: code.code,
        expiresAt: code.expiresAt,
        deviceType: code.deviceType,
        siteId: devicePairing.getSiteId(),
      });
    }
  );

  // REDEEM: the one unauthenticated write route (see core/device-auth.ts EXEMPT_ROUTES).
  // Rate limited because a 6-digit code is otherwise enumerable inside its own 5-minute TTL.
  gateway.post(
    '/api/pairing/verify',
    {
      schema: {
        body: Type.Object(
          {
            code: Type.String({ minLength: 6, maxLength: 6, pattern: '^[0-9]{6}$' }),
            name: Type.Optional(Type.String({ maxLength: 200 })),
            // The kind of screen typing the code, so a kitchen code is refused on a till before
            // anything is stored. Optional: older bundles send none.
            deviceType: Type.Optional(Type.Union([Type.Literal('pos'), Type.Literal('kds')])),
          },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const body = request.body as { code: string; name?: string; deviceType?: 'pos' | 'kds' };
      const clientKey = request.ip ?? 'unknown';

      if (pairingLimiter.isBlocked(clientKey)) {
        logger.warn({ clientKey }, 'Pairing redemption rate limit hit');
        return reply
          .status(429)
          .header('retry-after', String(pairingLimiter.retryAfterSeconds()))
          .send({ error: 'Too many pairing attempts. Try again later.' });
      }

      const result = await devicePairing.verifyPairingCode(body.code, body.name, body.deviceType);
      if (!result.success) {
        // A type mismatch counts too: it proves the code is live, which is what a guesser wants.
        pairingLimiter.recordFailure(clientKey);
        if (result.errorCode) {
          return reply
            .status(400)
            .send({ error: { code: result.errorCode, message: result.errorMessage } });
        }
        return reply.status(400).send({ error: result.error });
      }

      // The plaintext credential is returned HERE and only here. The terminal must persist it
      // and present it as X-Device-Credential from now on; the gateway keeps only the digest.
      return reply.send({
        device: result.device,
        credential: result.credential,
        deviceType: result.deviceType,
      });
    }
  );

  // REDEEM THROUGH THE CLOUD: a till or kitchen screen types the code the manager made in
  // Upravljanje lokalom. Also unauthenticated by necessity (the device holds no credential yet),
  // so the code is the only control and this is a guessing target. In order:
  //   1. the throttle, before anything else: a blocked client costs no hashing and no cloud call;
  //   2. the shape check, before any cloud call: a malformed code is answered EXACTLY like an
  //      unknown one (same status, same body) and counted the same, so the response never tells a
  //      guesser which part of the code was wrong. The gateway only checks what a person typed
  //      against 8 letters/digits; whether it is a real code is the cloud's single-use claim;
  //   3. the claim. Only refusals that say "this code is wrong" count as failures; the cloud being
  //      down does not lock a restaurant out of pairing.
  // The body schema is deliberately loose: a strict one would answer a malformed code with a
  // validation error that looks different from an unknown code.
  gateway.post(
    '/api/pairing/redeem',
    {
      schema: {
        body: Type.Object({
          code: Type.Optional(Type.Any()),
          name: Type.Optional(Type.Any()),
        }),
      },
    },
    async (request, reply) => {
      const body = (request.body ?? {}) as { code?: unknown; name?: unknown };
      const clientKey = request.ip ?? 'unknown';

      // Take the slot NOW, in the same synchronous step as the check: the cloud call below is
      // slow, and a check-then-record-after pattern lets a parallel burst all pass the check.
      const slot = pairingLimiter.reserve(clientKey);
      if (slot === null) {
        logger.warn({ clientKey }, 'Pairing redemption rate limit hit');
        return reply
          .status(429)
          .header('retry-after', String(pairingLimiter.retryAfterSeconds()))
          .send({
            error: {
              code: 'TOO_MANY_ATTEMPTS',
              message: 'Previše pokušaja. Sačekajte nekoliko minuta i pokušajte ponovo.',
            },
          });
      }

      const code = typeof body.code === 'string' ? normaliseTypedCode(body.code) : null;
      const sendOutcome = (outcome: Extract<CloudRedeemOutcome, { ok: false }>) => {
        if (outcome.retryAfterSeconds)
          reply.header('retry-after', String(outcome.retryAfterSeconds));
        return reply
          .status(outcome.status)
          .send({ error: { code: outcome.code, message: outcome.message } });
      };

      if (code === null) {
        // The reserved slot stays taken: a malformed code is a failed guess.
        return sendOutcome(INVALID_CODE_OUTCOME);
      }

      const name =
        typeof body.name === 'string' && body.name.trim()
          ? body.name.trim().slice(0, 150)
          : undefined;
      const result = await devicePairing.redeemFromCloud({ code, name });
      // Only a refusal that says "this code is wrong" keeps its slot; success and every fault of
      // the cloud or the gateway give it back, so they cannot lock a restaurant out of pairing.
      if (!result.ok && !result.countsAsFailure) pairingLimiter.release(clientKey, slot);
      if (!result.ok) return sendOutcome(result);
      pairingLimiter.release(clientKey, slot);

      // The plaintext credential is returned HERE and only here, after the row holding its
      // digest is stored. The gateway keeps only the digest.
      return reply.send({
        device: result.device,
        credential: result.credential,
        locatorToken: result.locatorToken,
        deviceType: result.deviceType,
        kitchenStationId: result.kitchenStationId,
      });
    }
  );

  // ADOPT: a terminal paired through the cloud code, opened on this gateway's NEW address (DHCP
  // gave it another one), has no credential on this origin. It proves who it is with its locator
  // token and gets a fresh credential; the old one stops working. Unauthenticated for the same
  // reason as redeem, so it shares redeem's limiter: the slot is taken first, kept on a refusal
  // and given back on a success. The token is a 256-bit secret, so the limiter is defence in
  // depth, not the control. The body schema is loose so every malformed body is answered like an
  // unknown token.
  gateway.post(
    '/api/pairing/adopt',
    {
      schema: {
        body: Type.Object({
          locatorToken: Type.Optional(Type.Any()),
          expectedType: Type.Optional(Type.Any()),
        }),
      },
    },
    async (request, reply) => {
      const body = (request.body ?? {}) as { locatorToken?: unknown; expectedType?: unknown };
      const clientKey = request.ip ?? 'unknown';

      const slot = pairingLimiter.reserve(clientKey);
      if (slot === null) {
        logger.warn({ clientKey }, 'Terminal adoption rate limit hit');
        return reply
          .status(429)
          .header('retry-after', String(pairingLimiter.retryAfterSeconds()))
          .send({
            error: {
              code: 'TOO_MANY_ATTEMPTS',
              message: 'Previše pokušaja. Sačekajte nekoliko minuta i pokušajte ponovo.',
            },
          });
      }

      const result = devicePairing.adoptByLocator(body.locatorToken, body.expectedType);
      if (!result.ok) {
        return reply
          .status(result.status)
          .send({ error: { code: result.code, message: result.message } });
      }
      pairingLimiter.release(clientKey, slot);
      return reply.send({
        device: result.device,
        credential: result.credential,
        deviceType: result.deviceType,
        kitchenStationId: result.kitchenStationId,
      });
    }
  );

  // ASK TO BE APPROVED: a new till or kitchen screen, holding no credential, asks the owner to
  // approve it (see core/device-auth.ts EXEMPT_ROUTES). In order:
  //   1. LAN only: the owner compares a number on a screen in the room, so a request from outside
  //      the restaurant's network is refused before anything is stored or counted;
  //   2. a gateway without a cloud link cannot reach the owner, so it says so instead of handing
  //      out a request nobody can ever decide;
  //   3. the shared pairing limiter: every created request keeps its slot (a flood of requests is
  //      what it guards against); a refusal for a full list gives it back, since that is not
  //      something the device did wrong.
  gateway.post(
    '/api/pairing/requests',
    {
      schema: {
        body: Type.Object(
          { deviceType: Type.Union([Type.Literal('pos'), Type.Literal('kds')]) },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const { deviceType } = request.body as { deviceType: 'pos' | 'kds' };
      const clientIp = request.ip ?? '';

      if (!isPrivateLanAddress(clientIp)) {
        logger.warn({ clientIp }, 'Pairing request from outside the LAN refused');
        return reply.status(403).send({
          error: {
            code: 'PAIRING_LAN_ONLY',
            message: 'Novi uređaj može da zatraži odobrenje samo iz lokalne mreže lokala.',
          },
        });
      }

      if (!isCloudLinked()) {
        return reply.status(503).send({
          error: {
            code: 'GATEWAY_NOT_LINKED',
            message:
              'Gateway još nije povezan sa oblakom, pa vlasnik ne može da odobri ovaj uređaj. Prvo povežite gateway.',
          },
        });
      }

      const slot = pairingLimiter.reserve(clientIp);
      if (slot === null) {
        logger.warn({ clientIp }, 'Pairing request rate limit hit');
        return reply
          .status(429)
          .header('retry-after', String(pairingLimiter.retryAfterSeconds()))
          .send({
            error: {
              code: 'TOO_MANY_ATTEMPTS',
              message: 'Previše pokušaja. Sačekajte nekoliko minuta i pokušajte ponovo.',
            },
          });
      }

      const created = pairingRequests.create({ deviceType, clientIp });
      if ('error' in created) {
        pairingLimiter.release(clientIp, slot);
        return reply.status(429).send({
          error: {
            code: 'TOO_MANY_PENDING',
            message:
              'Već 5 uređaja čeka odobrenje. Odobrite ili odbijte neki u Upravljanju lokalom, pa pokušajte ponovo.',
          },
        });
      }

      // The secret is in the answer and nowhere else: never logged, stored only as its digest.
      logger.info({ requestId: created.id, deviceType, clientIp }, 'Pairing request created');
      return reply.status(201).send({
        requestId: created.id,
        secret: created.secret,
        verificationCode: created.verificationCode,
        suggestedName: created.suggestedName,
        expiresAt: created.expiresAt,
      });
    }
  );

  // POLL: the device asks every 2 s whether the owner has decided. Its control is the request
  // secret in `x-pairing-secret` (a header, so it never lands in an access log's URL). Missing
  // secret, wrong secret and unknown request are one identical 404, so the route never confirms
  // that a request exists to somebody who does not hold its secret. Not rate limited: the secret
  // is 256 bits, and the legitimate poll rate would exhaust any limiter meant for guessing.
  gateway.get('/api/pairing/requests/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const secret = request.headers['x-pairing-secret'];
    // A request past its lifetime must answer 'expired', not 'pending', even between sweeps.
    pairingRequests.expireOld();
    const row = typeof secret === 'string' ? pairingRequests.findForDevice(id, secret) : null;
    if (!row) return reply.status(404).send(PAIRING_REQUEST_NOT_FOUND_BODY);

    if (row.status === 'approved') {
      // Take and mark in one synchronous step (no await between): two parallel polls cannot
      // both receive the credential.
      const outcome = pairingRequests.takeOutcome(row.id);
      if (!outcome) {
        // The gateway restarted between the approval and this poll, and the credential lived
        // only in memory. The cloud terminal exists but nobody holds its credential; say so to
        // the device and leave the id in the log for the owner to remove.
        logger.warn(
          { requestId: row.id, terminalDeviceId: row.terminal_device_id },
          'Approved pairing request lost its credential (gateway restarted); remove this terminal'
        );
        return reply.send({ status: 'approved_lost' });
      }
      pairingRequests.markCollected(row.id);
      return reply.send({
        status: 'approved',
        device: outcome.device,
        credential: outcome.credential,
        deviceType: outcome.deviceType,
        kitchenStationId: outcome.kitchenStationId,
        locatorToken: outcome.locatorToken,
      });
    }

    return reply.send({
      status: row.status,
      verificationCode: row.verification_code,
      expiresAt: row.expires_at,
    });
  });

  // WAITING DEVICES, ON A TILL: the list a manager compares against the number on the new
  // device's screen. Device-authenticated (not exempt like the device's own poll above), a till
  // only, with a manager's employee assertion; never the request secret or the asker's address.
  gateway.get('/api/pairing/requests', async (request, reply) => {
    if (!requireManagerAtTill(request, reply)) return reply;
    return reply.send(
      pairingRequests.listPending().map((row) => ({
        id: row.id,
        deviceType: row.device_type,
        suggestedName: row.suggested_name,
        verificationCode: row.verification_code,
        expiresAt: row.expires_at,
      }))
    );
  });

  // APPROVE ON A TILL, INTERNET DOWN: the owner normally approves in Upravljanje lokalom, which
  // registers the terminal in the cloud at once. While the cloud cannot be reached a manager may
  // approve here instead, and the terminal is minted the offline way (origin 'local', like a
  // 6-digit pairing); the heartbeat registers it with the cloud once the internet is back.
  //
  // The claim and the insert are one transaction (PairingRequestStore.approveLocally): a request
  // that expired, or that the relay or another till approved meanwhile, changes nothing and stores
  // no terminal. The same transaction records the withdraw owed to the cloud when it already holds
  // the request, so the owner stops being offered it once the internet is back. The new device
  // collects its credential with its own poll, exactly as after a cloud approval; the till's
  // answer never contains it.
  gateway.post(
    '/api/pairing/requests/:id/approve-local',
    {
      schema: {
        params: Type.Object(
          { id: Type.String({ minLength: 1, maxLength: 64 }) },
          { additionalProperties: false }
        ),
        body: Type.Object(
          { name: Type.String({ maxLength: 150 }) },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      if (!requireManagerAtTill(request, reply)) return reply;
      if (isCloudReachable()) {
        return reply.status(409).send({
          error: {
            code: 'USE_ADMIN',
            message: 'Internet radi. Odobrite uređaj u Upravljanju lokalom.',
          },
        });
      }

      const { id } = request.params as { id: string };
      const notWaiting = () =>
        reply.status(404).send({
          error: {
            code: 'PAIRING_REQUEST_NOT_FOUND',
            message: 'Ovaj uređaj više ne čeka odobrenje. Osvežite spisak.',
          },
        });
      // Read only for the type and the suggested name; whether it is still waiting is decided
      // by the claim below, not by this read.
      const row = pairingRequests.findForRelay(id);
      if (!row) return notWaiting();

      const name = (request.body as { name: string }).name.trim() || row.suggested_name;
      const deviceId = randomUUID();
      const approval = pairingRequests.approveLocally(id, deviceId, () => ({
        ok: true as const,
        ...devicePairing.mintLocalTerminal({ deviceId, deviceType: row.device_type, name }),
      }));
      if (approval.kind !== 'stored') return notWaiting();

      const { device, credential } = approval.result;
      pairingRequests.attachOutcome(id, {
        device,
        credential,
        deviceType: row.device_type,
        // No station: stations are cloud data the gateway holds no copy of, and a kitchen screen
        // without one picks it on its own start page, from the cloud its board needs anyway.
        kitchenStationId: null,
      });
      logger.info(
        { requestId: id, deviceId, deviceType: row.device_type, tillId: request.device?.id },
        'Pairing request approved on a till while the cloud was unreachable; terminal stored'
      );
      return reply.status(201).send({
        requestId: id,
        deviceId,
        name: device.name,
        deviceType: row.device_type,
      });
    }
  );

  gateway.get('/api/pairing/devices', async (_request, reply) => {
    const devices = await devicePairing.getPairedDevices();
    return reply.send({ devices, siteId: devicePairing.getSiteId() });
  });

  gateway.delete(
    '/api/pairing/devices/:deviceId',
    {
      schema: {
        params: Type.Object(
          { deviceId: Type.String({ minLength: 1, maxLength: 128 }) },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const params = request.params as { deviceId: string };
      const success = await devicePairing.removeDevice(params.deviceId);
      if (!success) {
        return reply.status(404).send({ error: 'Device not found' });
      }
      return reply.send({ success: true });
    }
  );

  gateway.patch(
    '/api/pairing/devices/:deviceId',
    {
      schema: {
        params: Type.Object(
          { deviceId: Type.String({ minLength: 1, maxLength: 128 }) },
          { additionalProperties: false }
        ),
        body: Type.Object(
          { name: Type.String({ minLength: 1, maxLength: 200 }) },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const params = request.params as { deviceId: string };
      const body = request.body as { name: string };

      const device = await devicePairing.updateDevice(params.deviceId, body.name);
      if (!device) {
        return reply.status(404).send({ error: 'Device not found' });
      }
      return reply.send({ device });
    }
  );
}
