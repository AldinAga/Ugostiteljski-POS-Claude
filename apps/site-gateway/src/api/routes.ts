import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type Database from 'better-sqlite3';
import { Type } from '@sinclair/typebox';
import type { Logger } from '../core/logger.js';
import type { LicenceSnapshot } from '../licensing/licence-manager.js';
import { isHardLockOwnedKey, type HardLockManager } from '../components/hard-lock.js';
import type { DevicePairingService } from '../components/device-pairing.js';
import type { ModuleAccessResolver } from '../components/module-access-resolver.js';
import {
  getOutboxStatus,
  listFailedOutbox,
  listHeldOutbox,
  listPendingSnapshotRequests,
  listStuckOutboxHeads,
  requeueFailedOutbox,
  skipOutboxEvent,
} from '../components/outbox-status.js';
import { getOutboxOverview } from '../components/outbox-overview.js';
import { PairingAttemptLimiter } from '../core/pairing-rate-limit.js';
import { PROTECTED_CONFIG_KEYS } from '../licensing/licence-store.js';
import type { PairingRequestStore } from '../components/pairing-requests.js';
import { requireEmployee, type EmployeeAssertionVerifier } from '../core/employee-assertion.js';

/**
 * Every route below is protected by the default-deny device-auth hook (core/device-auth.ts),
 * except the pairing routes a credential-less device uses: asking to be approved
 * (`/api/pairing/requests`) and adopting a new gateway address (`/api/pairing/adopt`). Each
 * carries its own controls, described at the route. Tills and kitchen screens no longer type
 * codes: the code routes (generate, verify, redeem) are gone, not merely unused, because a
 * registered credential-free route is a door on the LAN whether or not anything calls it.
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

export interface ApiRouteDeps {
  pairingLimiter?: PairingAttemptLimiter;
  refreshThrottle?: RefreshThrottle;
  /**
   * The ONE store main.ts shares with the relay. Required: a second store would hold its own
   * in-memory outcomes, so a device would never collect what the relay approved.
   */
  pairingRequests: PairingRequestStore;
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
  deps: ApiRouteDeps
): void {
  const pairingLimiter = deps.pairingLimiter ?? new PairingAttemptLimiter();
  const refreshThrottle = deps.refreshThrottle ?? new RefreshThrottle();
  const pairingRequests = deps.pairingRequests;
  const isCloudLinked = deps.isCloudLinked ?? (() => false);
  const isCloudReachable = deps.isCloudReachable ?? (() => true);

  /**
   * The two approve-on-a-till routes: a till (never a kitchen screen, which has no staff session)
   * with a manager logged in. The verified employee's id when the caller may go on (it is the one
   * to record as the approver); otherwise null, and the 403 is already sent.
   */
  function requireManagerAtTill(request: FastifyRequest, reply: FastifyReply): string | null {
    if (request.device?.deviceType !== 'pos') {
      reply.status(403).send({
        error: {
          code: 'PAIRING_NOT_ALLOWED',
          message: 'Uređaje koji čekaju može da odobri samo kasa.',
        },
      });
      return null;
    }
    const managerRequired = () =>
      reply.status(403).send({
        error: { code: 'MANAGER_REQUIRED', message: 'Odobriti može samo vlasnik ili menadžer.' },
      });
    if (!deps.employeeVerifier) {
      managerRequired();
      return null;
    }
    const employee = requireEmployee(request, reply, deps.employeeVerifier);
    if (!employee) return null;
    if (!employee.permissions.has(APPROVE_PERMISSION)) {
      managerRequired();
      return null;
    }
    return employee.employeeId;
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

      // Keys the gateway itself maintains (e.g. the revocation-verdict counter) are not for tills.
      if (PROTECTED_CONFIG_KEYS.includes(key)) {
        return reply.status(403).send({ error: 'This config key is managed by the gateway' });
      }
      // The hard lock owns these rows: writing one while unlocked would plant a lockedAt for later.
      if (isHardLockOwnedKey(key)) {
        return reply.status(403).send({ error: 'This key is managed by the gateway' });
      }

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
    // Unfinished snapshot requests block re-pairing like an undelivered row (hasUnsyncedEvents),
    // so the count and the order ids (never payloads or tokens) are reported here too.
    const snapshots = listPendingSnapshotRequests(db, 50);

    return reply.send({
      pending: status.pending,
      failed: status.failed,
      retrying: status.retrying,
      stuck: status.stuck,
      held: status.held,
      quarantined: status.quarantined,
      oldestPendingCreatedAt: status.oldestPendingCreatedAt,
      oldestPendingAgeSeconds: status.oldestPendingAgeSeconds,
      pendingSnapshotRequests: snapshots.count,
      pendingSnapshotOrderIds: [...new Set(snapshots.requests.map((r) => r.orderId))],
    });
  });

  // Dead-lettered and stuck sync events, for the operator page. Admin token ONLY
  // (core/device-auth.ts ADMIN_ONLY_ROUTES): a paired till's credential does not open these.
  gateway.get('/api/outbox/failed', async (_request, reply) => {
    return reply.send({
      status: getOutboxStatus(db),
      failed: listFailedOutbox(db),
      stuck: listStuckOutboxHeads(db),
      held: listHeldOutbox(db),
      snapshotRequests: listPendingSnapshotRequests(db),
    });
  });

  // What is stuck and why, grouped (counts by state, reasons, oldest ages). Read-only, no
  // payloads. Admin token ONLY, like /failed. Not on the blocked-lock read list: 423 when blocked.
  gateway.get('/api/outbox/overview', async (_request, reply) => {
    return reply.send(getOutboxOverview(db));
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
        clockWrong: licence.clockWrong,
        clockSkewSeconds: licence.clockSkewSeconds,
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

  // Device pairing routes. A new till or kitchen screen asks to be approved (below); the typed
  // code routes it once used (generate, verify, redeem) were removed with the codes themselves.
  //
  // ADOPT: a terminal the cloud registered (an owner's approval), opened on this gateway's NEW
  // address (DHCP gave it another one), has no credential on this origin. It proves who it is with
  // its locator token and gets a fresh credential; the old one stops working. Unauthenticated by
  // necessity, so it shares the pairing limiter: the slot is taken first, kept on a refusal and
  // given back on a success. The token is a 256-bit secret, so the limiter is defence in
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
              'Već 5 uređaja čeka odobrenje. Odobrite ili odbijte neki u Upravljanju lokalom → Povezivanje restorana, pa pokušajte ponovo.',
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
        // only in memory. The terminal row exists here, but nobody holds its credential and
        // nobody ever will: it is revoked locally now, and the cloud is owed a "lost" report so
        // its copy is revoked too (the relay sends it, on disk until it lands). Both steps are
        // idempotent, so the device polling again changes nothing and logs nothing new.
        const terminalId = row.terminal_device_id;
        if (terminalId) await devicePairing.removeDevice(terminalId);
        if (pairingRequests.oweUnapplied(row.id, 'lost', terminalId)) {
          logger.warn(
            { requestId: row.id, terminalDeviceId: terminalId },
            'Approved pairing request lost its credential (gateway restarted); the terminal is revoked here and reported to the cloud'
          );
        }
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
    if (requireManagerAtTill(request, reply) === null) return reply;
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
          // 60, the cap the owner's approval in the cloud has (ApproveTerminalRequestDto.name).
          { name: Type.String({ maxLength: 60 }) },
          { additionalProperties: false }
        ),
      },
    },
    async (request, reply) => {
      const approverId = requireManagerAtTill(request, reply);
      if (approverId === null) return reply;
      if (isCloudReachable()) {
        return reply.status(409).send({
          error: {
            code: 'USE_ADMIN',
            message:
              'Internet radi. Odobrite uređaj u Upravljanju lokalom → Povezivanje restorana.',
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
      if (hardLockManager.refuseLocalApprovalIfLocked(reply)) return reply;
      const approval = pairingRequests.approveLocally(id, deviceId, () => ({
        ok: true as const,
        ...devicePairing.mintLocalTerminal({
          deviceId,
          deviceType: row.device_type,
          name,
          approvedByEmployeeId: approverId,
        }),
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
        {
          requestId: id,
          deviceId,
          deviceType: row.device_type,
          tillId: request.device?.id,
          approvedByEmployeeId: approverId,
        },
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
