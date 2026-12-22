import type Database from 'better-sqlite3';
import type { Logger } from '../core/logger.js';
import { CLEAR_EMPLOYEE_ASSERTION_SQL } from './outbox-bearer.js';
import { inFlightWork } from '../core/in-flight.js';
import {
  HELD_PREFIX,
  KDS_SYNC_EVENT_TYPES,
  QUARANTINE_PREFIX,
  earlierBlocksSql,
} from './outbox-lanes.js';

/**
 * Real transactional-outbox delivery worker.
 *
 * Pattern (Phase 0 §21/§24): a business-domain write and its outbox row are committed
 * in the same local SQLite transaction elsewhere in the codebase; this worker's only job
 * is to reliably drain that outbox to the cloud, tolerating WAN outages indefinitely:
 *
 *   - never delete a row, delivered or not (audit trail + replay);
 *   - never mark a row delivered unless the cloud actually accepted it;
 *   - never re-mark an already-delivered row (conditional UPDATE ... WHERE processed_at IS NULL);
 *   - back off exponentially between attempts (capped, jittered) instead of hot-looping
 *     against a dead endpoint;
 *   - `event_id` (== outbox.id, generated at write time) is sent as the idempotency key, so a
 *     retried delivery that the cloud already applied is a no-op there too (see cloud-api's
 *     `sync` module), not a duplicate.
 *
 * GIVING UP — only on the event, never on the network. A failure is classified by the
 * response (classifyDeliveryFailure):
 *   - no response at all (WAN down, DNS, timeout), 5xx, and the 4xx codes that describe the
 *     gateway's situation rather than the event (401/403 unpaired or misconfigured gateway,
 *     404 an earlier event not landed yet, 408/425/429) are RETRIED FOREVER. These rows hold
 *     offline orders and payments; giving up on them after a fixed budget used to strand every
 *     event of an outage longer than ~4 minutes until someone intervened by hand.
 *   - any other 4xx (400 malformed, 409 conflict, 422, 413...) answered in cloud-api's own
 *     error envelope is the cloud refusing the event itself. It is retried only up to
 *     `deadLetterAfterRejections` times, then DEAD-LETTERED: `dead_lettered_at` is set, the
 *     reason stays in `last_error`, the row is never sent again on its own and never deleted,
 *     and the gateway admin page lists it for requeueing (outbox-status.ts). The same codes
 *     without the envelope come from a proxy or a wrong URL and are retried like a 5xx.
 *   - a row whose stored payload is not JSON can never be sent, so it dead-letters at once.
 *
 * ORDERING. The cloud tolerates out-of-order arrival (sync.service.ts: an event whose order
 * is missing gets 404 and is retried), but with per-row backoff a newer event of an order
 * easily overtakes an older one that is waiting out a 5-minute backoff — "attempt order, not
 * success order". So a row is only sent when no EARLIER-INSERTED undelivered, non-dead-lettered
 * row of the same aggregate exists: per-aggregate FIFO by rowid. Rows are never deleted, so
 * rowid is exact insertion order; created_at is the wall clock, which an NTP correction can
 * step backwards, and is only for display. Other aggregates are unaffected. A dead-lettered
 * row does not block its aggregate — its followers would otherwise wait forever on a person.
 * The KDS events (KDS_SYNC_EVENT_TYPES) form their own lane inside the aggregate, see
 * outbox-lanes.ts: a held bump never blocks a payment of the same order.
 *
 * STUCK HEADS. The flip side of FIFO: a head retried forever (a cloud 500 that never heals, a
 * 404 whose prerequisite was dead-lettered) holds every later event of its order, payments
 * included. The worker never drops it by itself; outbox-status.ts reports such heads as stuck
 * (admin page, outbox_stuck_count) and the operator can skip one, which dead-letters it.
 *
 * AUTHENTICATION: every delivery carries this gateway's own device credential
 * (`X-Device-ID` + `X-Device-Credential`) — the same credential HeartbeatWorker sends to
 * `POST /devices/:id/heartbeat`, issued once at pairing-code redemption and held in config
 * as DEVICE_ID/DEVICE_CREDENTIAL. cloud-api's `POST /sync/events` derives the tenant events
 * are applied under from that authenticated device (SyncDeviceAuthGuard) and rejects an
 * uncredentialed delivery with 401 before any effect is applied, so an un-paired gateway
 * cannot sync at all. The credential is only ever put in a request header — never logged,
 * never written to the outbox row, never included in an error message.
 */

export interface OutboxWorkerConfig {
  syncEndpointUrl: string;
  gatewayId?: string;
  tenantId?: string;
  /** Paired device id (config DEVICE_ID). Required by cloud-api's /sync/events. */
  deviceId?: string;
  /** Plaintext device credential (config DEVICE_CREDENTIAL). Never logged. */
  deviceCredential?: string;
  pollIntervalMs?: number;
  batchSize?: number;
  /** Cloud refusals (non-retryable 4xx) an event may collect before it is dead-lettered. */
  deadLetterAfterRejections?: number;
  retryBaseMs?: number;
  /** Backoff cap. With jitter a capped row waits between half of this and all of it. */
  retryMaxMs?: number;
  requestTimeoutMs?: number;
  /** Jitter source in [0, 1). A seam for tests; Math.random in production. */
  random?: () => number;
  /**
   * Event types whose 200 answer carries the body contract {status, reason, snapshotRequired}
   * (docs/superpowers/specs/2026-12-22-kds-offline-sync-cloud-contract.md). Every other event
   * type keeps "any 2xx is delivered" and its body is never read. Default: the KDS events.
   */
  bodyContractEventTypes?: Iterable<string>;
  /** How long a licence-held event waits before it is sent again (jittered to 50-100%). */
  licenceHoldMs?: number;
  /** Unknown 200 answers a body-contract event may collect before it is quarantined. */
  unknownStatusQuarantineAfter?: number;
  /**
   * Runs for a row the cloud answered with `snapshotRequired: true` (the caller fetches
   * GET /sync/orders/:orderId/snapshot, aggregateId is the order). There is no snapshot fetch
   * in the gateway yet (snapshot-worker.ts is the SQLite backup), so this is the hook for it,
   * and NOTHING WIRES IT IN THIS PR (main.ts is untouched; the KDS board branch does).
   *
   * The request is persisted in table outbox_snapshot_requests in the same transaction that
   * settles the row, then the hook runs from the stored request and the request is marked done
   * when it returns. A throwing hook is logged, never undoes the delivery, and leaves the
   * request pending: it runs again on the first poll after a restart and then every minute.
   * With no hook configured the requests just wait in the table. The hook may therefore run
   * more than once for one request (crash after it returned, before done_at): make it idempotent.
   */
  onSnapshotRequired?: (ctx: SyncAnswerContext) => void | Promise<void>;
  /** Called once per parsed answer, e.g. to write kds_bump_log.sync_result. Same error rule. */
  onSyncAnswer?: (ctx: SyncAnswerContext) => void | Promise<void>;
}

export type FetchLike = typeof fetch;

export { KDS_SYNC_EVENT_TYPES };

export interface SyncAnswerContext {
  eventId: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: unknown;
  status: string;
  reason?: string;
  snapshotRequired: boolean;
  /** What the worker did with the row. */
  outcome: 'delivered' | 'held-licence' | 'rejected';
}

interface SyncAnswer {
  status: string;
  reason?: string;
  snapshotRequired: boolean;
}

/** Statuses the contract defines as "the cloud is done with this event, nothing to resend". */
const DELIVERED_STATUSES = new Set(['accepted', 'duplicate', 'already_applied', 'ignored']);

const MAX_ERROR_BODY_CHARS = 200;

/** Bounded, single-line copy of cloud text for last_error (cloud bodies carry no secrets). */
function boundText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f]+/g, ' ').slice(0, MAX_ERROR_BODY_CHARS);
}

/** Null when the body is not the contract's JSON object with a string `status`. */
export function parseSyncAnswer(text: string): SyncAnswer | null {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.status !== 'string') return null;
    return {
      status: parsed.status,
      reason: typeof parsed.reason === 'string' ? boundText(parsed.reason) : undefined,
      snapshotRequired: parsed.snapshotRequired === true,
    };
  } catch {
    return null;
  }
}

/**
 * Why the cloud refuses while the licence is not valid. `licence_blocked` is the contract's
 * form (and the new 402 body code, #341); the other two are the LicenceGuard's older 402 codes.
 * Accepted in a 200 body's `reason` and in a 402 body's `code` or `reason`.
 */
const LICENCE_REASONS = new Set([
  'licence_blocked',
  'subscription_expired',
  'no_entitlement',
  'licence',
]);

/** A 200 answer that only says "not while the licence is invalid": hold, never reject. */
function isLicenceHold(answer: SyncAnswer): boolean {
  if (answer.status === 'licence') return true;
  if (DELIVERED_STATUSES.has(answer.status)) return false;
  return answer.reason !== undefined && LICENCE_REASONS.has(answer.reason);
}

/**
 * HOLD for an HTTP error answer of a KDS event: LicenceGuard's 402 with a licence code (old
 * body {statusCode, message, code} or new {code:'licence_blocked', reason}), or 423 Locked.
 * Without this the 402 envelope would count as a cloud refusal and dead-letter the event after
 * three tries, which is exactly the loss a hold exists to prevent.
 */
function licenceHoldFromHttp(httpStatus: number, body: string): SyncAnswer | null {
  if (httpStatus !== 402 && httpStatus !== 423) return null;
  let candidates: unknown[] = [];
  try {
    const parsed = JSON.parse(body) as { code?: unknown; reason?: unknown } | null;
    if (parsed && typeof parsed === 'object') candidates = [parsed.code, parsed.reason];
  } catch {
    // not JSON: only the status can speak
  }
  const known = candidates.find(
    (c): c is string => typeof c === 'string' && LICENCE_REASONS.has(c)
  );
  if (httpStatus === 402 && !known) return null; // some other 402: today's classification
  return { status: 'rejected', reason: known ?? 'licence_blocked', snapshotRequired: false };
}

/** Largest response body the worker reads; the rest is dropped (a runaway proxy page, say). */
const MAX_BODY_BYTES = 16 * 1024;

async function readBoundedText(response: Response): Promise<string> {
  try {
    if (!response.body) return (await response.text()).slice(0, MAX_BODY_BYTES);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (total < MAX_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
    await reader.cancel().catch(() => undefined);
    // A multibyte character cut at the limit decodes to U+FFFD, never throws.
    return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, MAX_BODY_BYTES));
  } catch {
    return '';
  }
}

/**
 * `rejected` reasons that say "not yet" rather than "never": the order or its base revision
 * has not reached the cloud, like a 404. Retried with ordinary backoff, never lost.
 */
const RETRYABLE_REJECTION_REASONS = new Set(['order_not_found', 'stale_base_revision']);

interface OutboxRow {
  id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  payload: string;
  created_at: string;
  processed_at: string | null;
  retry_count: number;
  last_error: string | null;
  next_attempt_at: string | null;
  last_attempt_at: string | null;
  rejection_count: number;
  dead_lettered_at: string | null;
}

/** `retryable`: try again later, forever. `rejected`: counts toward dead-lettering. */
export type DeliveryFailureClass = 'retryable' | 'rejected';

/**
 * 4xx codes that say something about the gateway's situation, not about the event, so
 * waiting can fix them:
 *   401/403 — gateway not paired / credential or tenant misconfigured. Every event fails the
 *             same way and the operator's fix (pairing) must not find them all dead-lettered;
 *             SyncController's doc relies on events queueing until the device is paired.
 *   404     — the order (or item, or payment) the event refers to has not landed yet:
 *             sync.service.ts deliberately rethrows NotFound so the event retries until the
 *             earlier event arrives. It is the cloud's ordering mechanism.
 *   408/425/429 — timeout, too early, rate limited.
 *
 * 409 is NOT here. With strict per-aggregate order a conflict can no longer be an event of the
 * same order overtaking another, so it is a real disagreement between gateway and cloud (an
 * item reaching an order the cloud already closed, a payment id collision). Retrying it forever
 * would also deadlock the order: the event that could resolve it (say, a void that reopens the
 * order) queues behind it and is never sent. It dead-letters like any other refusal.
 */
const RETRYABLE_4XX = new Set([401, 403, 404, 408, 425, 429]);

/**
 * True when a body is cloud-api's own error answer (ErrorFilter / ValidationPipe:
 * `{ statusCode, message, ... }` with the response's status). Only that is a verdict on the
 * event. A 400/405/413/421 from a captive portal, a reverse proxy or a mistyped
 * SYNC_ENDPOINT_URL says nothing about the event, and dead-lettering on it would empty the
 * whole outbox into the dead-letter list within seconds.
 */
function isCloudErrorEnvelope(httpStatus: number, body: string | undefined): boolean {
  if (!body) return false;
  try {
    const parsed = JSON.parse(body) as unknown;
    return (
      !!parsed &&
      typeof parsed === 'object' &&
      (parsed as { statusCode?: unknown }).statusCode === httpStatus &&
      'message' in parsed
    );
  } catch {
    return false;
  }
}

/**
 * @param httpStatus the response status, or null when there was no response at all
 *   (network error, DNS failure, timeout/abort).
 * @param body the response body, when there was one.
 */
export function classifyDeliveryFailure(
  httpStatus: number | null,
  body?: string
): DeliveryFailureClass {
  if (httpStatus === null) return 'retryable';
  if (httpStatus >= 500) return 'retryable';
  if (RETRYABLE_4XX.has(httpStatus)) return 'retryable';
  if (httpStatus >= 400) return isCloudErrorEnvelope(httpStatus, body) ? 'rejected' : 'retryable';
  // A 1xx/3xx reaching here (fetch follows redirects) is unexpected; not the event's fault.
  return 'retryable';
}

/** What one attempt did to a row; anything but `retry` lets its aggregate move on. */
type DeliveryOutcome = 'delivered' | 'dead-lettered' | 'retry';

/** A failed delivery, carrying the status the classification needs. */
class DeliveryError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number | null,
    readonly body?: string
  ) {
    super(message);
  }
}

interface SnapshotRequestRow {
  event_id: string;
  order_id: string;
  event_type: string;
  aggregate_type: string;
  payload: string;
  status: string;
  reason: string | null;
  outcome: string;
}

/** Pending snapshot requests are replayed on the first poll and then at most this often. */
const SNAPSHOT_REPLAY_EVERY_MS = 60_000;

/** Upper bound on poll rounds per pollOnce, so one call cannot monopolise the worker. */
const MAX_DRAIN_ROUNDS = 25;

const DEFAULTS = {
  pollIntervalMs: 1000,
  batchSize: 20,
  deadLetterAfterRejections: 3,
  retryBaseMs: 2000,
  retryMaxMs: 300000,
  requestTimeoutMs: 10000,
  licenceHoldMs: 60000,
  unknownStatusQuarantineAfter: 10,
};

export class OutboxWorker {
  private db: Database.Database;
  private logger: Logger;
  private cfg: Required<Omit<OutboxWorkerConfig, 'bodyContractEventTypes' | 'onSnapshotRequired'>>;
  private bodyContractTypes: ReadonlySet<string>;
  private fetchFn: FetchLike;
  private running = false;
  private intervalId: NodeJS.Timeout | null = null;
  private polling = false;
  /** So the "not paired" error below is loud but logged once per process, not once per row. */
  private warnedMissingCredential = false;
  private snapshotHook: ((ctx: SyncAnswerContext) => void | Promise<void>) | undefined;
  private nextSnapshotReplayAt = 0;

  constructor(
    db: Database.Database,
    logger: Logger,
    config: OutboxWorkerConfig,
    fetchFn: FetchLike = fetch
  ) {
    this.db = db;
    this.logger = logger;
    this.fetchFn = fetchFn;
    this.cfg = {
      syncEndpointUrl: config.syncEndpointUrl,
      gatewayId: config.gatewayId ?? 'unknown',
      tenantId: config.tenantId ?? '',
      deviceId: config.deviceId ?? '',
      deviceCredential: config.deviceCredential ?? '',
      pollIntervalMs: config.pollIntervalMs ?? DEFAULTS.pollIntervalMs,
      batchSize: config.batchSize ?? DEFAULTS.batchSize,
      deadLetterAfterRejections: Math.max(
        1,
        config.deadLetterAfterRejections ?? DEFAULTS.deadLetterAfterRejections
      ),
      retryBaseMs: config.retryBaseMs ?? DEFAULTS.retryBaseMs,
      retryMaxMs: config.retryMaxMs ?? DEFAULTS.retryMaxMs,
      requestTimeoutMs: config.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs,
      random: config.random ?? Math.random,
      licenceHoldMs: config.licenceHoldMs ?? DEFAULTS.licenceHoldMs,
      unknownStatusQuarantineAfter: Math.max(
        1,
        config.unknownStatusQuarantineAfter ?? DEFAULTS.unknownStatusQuarantineAfter
      ),
      onSyncAnswer: config.onSyncAnswer ?? (() => undefined),
    };
    this.snapshotHook = config.onSnapshotRequired;
    this.bodyContractTypes = new Set(config.bodyContractEventTypes ?? KDS_SYNC_EVENT_TYPES);
    // Created here, not in schema.sql: schema.sql only runs on a SCHEMA_VERSION bump, and this
    // branch must not take a version number another branch (the KDS board, v29) already holds.
    // IF NOT EXISTS makes it idempotent on every start, old databases included.
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS outbox_snapshot_requests (
         event_id TEXT PRIMARY KEY,
         order_id TEXT NOT NULL,
         event_type TEXT NOT NULL,
         aggregate_type TEXT NOT NULL,
         payload TEXT NOT NULL,
         status TEXT NOT NULL,
         reason TEXT,
         outcome TEXT NOT NULL,
         requested_at TEXT NOT NULL,
         done_at TEXT
       )`
    );
  }

  start(): void {
    if (this.running) return;

    this.running = true;
    this.logger.info({ endpoint: this.cfg.syncEndpointUrl }, 'Outbox worker started');

    this.intervalId = setInterval(() => {
      void inFlightWork.track('outbox-worker', this.pollOnce()).catch((error) => {
        this.logger.error({ err: error }, 'Outbox poll cycle threw unexpectedly');
      });
    }, this.cfg.pollIntervalMs);
    if (typeof this.intervalId.unref === 'function') {
      this.intervalId.unref();
    }
  }

  stop(): void {
    if (!this.running) return;

    this.running = false;
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.logger.info('Outbox worker stopped');
  }

  /**
   * Public, awaitable poll — used by start()'s timer and directly by tests. Keeps draining
   * while rounds settle something (delivered or dead-lettered): per-aggregate ordering
   * releases an aggregate's next event only once the previous one is settled, so a single
   * round would move each order by one event per poll interval. Each row is attempted at most
   * once per poll: a row that failed in an earlier round waits for the next poll even when its
   * backoff has already run out, so landing rows elsewhere cannot turn one poll into a hot loop.
   */
  async pollOnce(): Promise<void> {
    if (this.polling) return; // guard against overlapping runs if a delivery is slow
    this.polling = true;
    const attempted = new Set<string>();
    try {
      // First poll after a start, then at most once a minute: pending snapshot requests whose
      // hook failed or never ran (a crash after processed_at) are run again.
      if (this.snapshotHook && Date.now() >= this.nextSnapshotReplayAt) {
        this.nextSnapshotReplayAt = Date.now() + SNAPSHOT_REPLAY_EVERY_MS;
        await this.replaySnapshotRequests();
      }
      for (let round = 0; round < MAX_DRAIN_ROUNDS; round++) {
        const settled = await this.processBatch(attempted);
        if (settled === 0) break;
      }
    } finally {
      this.polling = false;
    }
  }

  /** @returns how many rows this round settled (delivered or dead-lettered). */
  private async processBatch(attempted: Set<string>): Promise<number> {
    let messages: OutboxRow[];
    try {
      const nowIso = new Date().toISOString();
      messages = this.db
        .prepare(
          `
          SELECT o.* FROM outbox o
          WHERE o.processed_at IS NULL
            AND o.dead_lettered_at IS NULL
            AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= ?)
            AND NOT EXISTS (
              SELECT 1 FROM outbox earlier WHERE ${earlierBlocksSql('o', 'earlier')}
            )
          ORDER BY o.rowid ASC
          LIMIT ?
        `
        )
        // Over-fetch by what this poll already tried, so excluding those still fills a batch.
        .all(nowIso, this.cfg.batchSize + attempted.size) as OutboxRow[];
    } catch (error) {
      this.logger.error({ err: error }, 'Failed to read outbox batch');
      return 0;
    }

    let settled = 0;
    const fresh = messages.filter((m) => !attempted.has(m.id)).slice(0, this.cfg.batchSize);
    for (const message of fresh) {
      attempted.add(message.id);
      if ((await this.deliverMessage(message)) !== 'retry') settled++;
    }
    return settled;
  }

  private hasDeviceCredential(): boolean {
    return this.cfg.deviceId.length > 0 && this.cfg.deviceCredential.length > 0;
  }

  private async deliverMessage(message: OutboxRow): Promise<DeliveryOutcome> {
    this.logger.debug(
      { messageId: message.id, eventType: message.event_type },
      'Delivering outbox message'
    );

    const nowIso = new Date().toISOString();
    this.db.prepare('UPDATE outbox SET last_attempt_at = ? WHERE id = ?').run(nowIso, message.id);

    let payload: unknown;
    try {
      payload = JSON.parse(message.payload);
    } catch {
      // Nothing the cloud or the network could ever change: the row is unreadable here.
      this.deadLetter(
        message,
        'Stored outbox payload is not valid JSON; it cannot be sent',
        nowIso
      );
      return 'dead-lettered';
    }

    if (!this.hasDeviceCredential() && !this.warnedMissingCredential) {
      // Loud, once: cloud-api rejects uncredentialed /sync/events with 401 (no
      // warn-only/transitional mode exists there, by design — see SyncController).
      // The attempt is still made rather than skipped, so the failure shows up as a
      // real HTTP rejection in last_error instead of a silent local no-op; nothing is
      // lost either way because 401 is retried indefinitely and rows are never deleted.
      this.warnedMissingCredential = true;
      this.logger.error(
        { endpoint: this.cfg.syncEndpointUrl },
        'Gateway has no DEVICE_ID/DEVICE_CREDENTIAL configured — cloud-api will reject every ' +
          'outbox delivery with 401 until this device is paired (POST /devices/pairing-codes/redeem)'
      );
    }

    try {
      const envelope = {
        eventId: message.id,
        aggregateType: message.aggregate_type,
        aggregateId: message.aggregate_id,
        eventType: message.event_type,
        occurredAt: message.created_at,
        tenantId: this.cfg.tenantId || undefined,
        gatewayId: this.cfg.gatewayId,
        payload,
      };

      let response: Response;
      try {
        response = await this.fetchFn(this.cfg.syncEndpointUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-Idempotency-Key': message.id,
            'X-Gateway-ID': this.cfg.gatewayId,
            ...(this.cfg.tenantId ? { 'X-Tenant-ID': this.cfg.tenantId } : {}),
            // Device credential — what actually authenticates this delivery and
            // determines the tenant the event is applied under on the cloud side.
            ...(this.hasDeviceCredential()
              ? {
                  'X-Device-ID': this.cfg.deviceId,
                  'X-Device-Credential': this.cfg.deviceCredential,
                }
              : {}),
          },
          body: JSON.stringify(envelope),
          signal: AbortSignal.timeout(this.cfg.requestTimeoutMs),
        });
      } catch (error) {
        throw new DeliveryError(error instanceof Error ? error.message : 'Network error', null);
      }

      if (!response.ok) {
        const text = await readBoundedText(response);
        if (this.bodyContractTypes.has(message.event_type)) {
          const hold = licenceHoldFromHttp(response.status, text);
          if (hold) return this.holdForLicence(message, payload, hold);
        }
        throw new DeliveryError(
          `Cloud sync endpoint returned ${response.status}: ${text}`,
          response.status,
          text
        );
      }

      let answer: SyncAnswer | null = null;
      if (this.bodyContractTypes.has(message.event_type)) {
        const text = await readBoundedText(response);
        answer = parseSyncAnswer(text);
        if (
          !answer ||
          !(
            DELIVERED_STATUSES.has(answer.status) ||
            answer.status === 'rejected' ||
            isLicenceHold(answer)
          )
        ) {
          // Never read an unknown or missing verdict as success: keep the row, say why.
          return this.recordUnknownAnswer(message, text);
        }
        if (isLicenceHold(answer)) return this.holdForLicence(message, payload, answer);
        if (answer.status === 'rejected') {
          if (!answer.reason) {
            return this.quarantine(
              message,
              payload,
              answer,
              'the cloud rejected the event without saying why',
              nowIso
            );
          }
          if (RETRYABLE_REJECTION_REASONS.has(answer.reason)) {
            return this.recordFailure(
              message,
              `Cloud rejected the event for now (${answer.reason}); will be sent again`,
              'retryable'
            );
          }
          return this.rejectPermanently(message, payload, answer, nowIso);
        }
      }

      // 2xx (including a replayed/already-applied 200 "duplicate" ack) => delivered.
      // Conditional on processed_at IS NULL so a row already marked delivered by a
      // previous (e.g. concurrent) attempt is never double-processed. A snapshot request the
      // answer carries is stored in the same transaction, so no crash can lose it.
      const result = this.db.transaction(() => {
        const r = this.db
          .prepare(
            `UPDATE outbox SET processed_at = ?, last_error = NULL, ${CLEAR_EMPLOYEE_ASSERTION_SQL}
             WHERE id = ? AND processed_at IS NULL`
          )
          .run(nowIso, message.id);
        if (r.changes > 0 && answer?.snapshotRequired) {
          this.saveSnapshotRequest(message, answer, 'delivered', nowIso);
        }
        return r;
      })();

      if (result.changes > 0) {
        this.logger.info({ messageId: message.id }, 'Outbox message delivered');
      } else {
        this.logger.debug(
          { messageId: message.id },
          'Outbox message already marked delivered (race-safe no-op)'
        );
      }
      if (answer) await this.notify(message, payload, answer, 'delivered');
      return 'delivered';
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      const httpStatus = error instanceof DeliveryError ? error.httpStatus : null;
      const body = error instanceof DeliveryError ? error.body : undefined;
      return this.recordFailure(message, errorMessage, classifyDeliveryFailure(httpStatus, body));
    }
  }

  /**
   * The cloud refused only because the licence is not valid right now. Not delivered, not
   * failed, not dead-lettered: the row stays queued with a visible reason and is sent again
   * after licenceHoldMs, when the licence may have been renewed. Only later rows of the same
   * KDS lane wait (outbox-lanes.ts); payments of the order and other aggregates are unaffected.
   *
   * A hold is not a failure: retry_count and rejection_count stay untouched, so a long expiry
   * never trips the stuck alarm or inflates the backoff that applies once the licence is back.
   * The hold itself is the `Held: ` prefix of last_error plus next_attempt_at, which survive a
   * restart; outbox-status reports such rows as `held`, separately from stuck.
   */
  private async holdForLicence(
    message: OutboxRow,
    payload: unknown,
    answer: SyncAnswer
  ): Promise<DeliveryOutcome> {
    const wait = (this.cfg.licenceHoldMs / 2) * (1 + this.cfg.random());
    const nextAttemptAt = new Date(Date.now() + wait).toISOString();
    this.db
      .prepare(
        `UPDATE outbox SET last_error = ?, next_attempt_at = ?
         WHERE id = ? AND processed_at IS NULL`
      )
      .run(
        `${HELD_PREFIX}the cloud refused while the licence is not valid (${answer.reason ?? answer.status}); will be sent again`,
        nextAttemptAt,
        message.id
      );
    this.logger.warn(
      { messageId: message.id, eventType: message.event_type, nextAttemptAt },
      'Outbox message held by the cloud licence check; stays queued'
    );
    await this.notify(message, payload, answer, 'held-licence');
    return 'retry';
  }

  /**
   * An answer the contract does not define. Retried with backoff (a proxy page or a newer cloud
   * may heal), but each one counts as a refusal; at unknownStatusQuarantineAfter the row is
   * quarantined: dead-lettered with a `Quarantine: ` reason so the admin page shows it, instead
   * of being retried forever. Only this row leaves the queue; its lane followers move on.
   */
  private recordUnknownAnswer(message: OutboxRow, text: string): DeliveryOutcome {
    const nextRejections = message.rejection_count + 1;
    if (nextRejections >= this.cfg.unknownStatusQuarantineAfter) {
      this.db
        .prepare(
          `UPDATE outbox
           SET retry_count = ?, rejection_count = ?, last_error = ?, dead_lettered_at = ?,
               ${CLEAR_EMPLOYEE_ASSERTION_SQL}
           WHERE id = ? AND processed_at IS NULL`
        )
        .run(
          message.retry_count + 1,
          nextRejections,
          `${QUARANTINE_PREFIX}Unknown status from the cloud after ${nextRejections} answers: ${boundText(text)}`,
          new Date().toISOString(),
          message.id
        );
      this.logger.error(
        { messageId: message.id, eventType: message.event_type },
        'Outbox message quarantined: the cloud keeps answering with an unknown status'
      );
      return 'dead-lettered';
    }
    return this.recordFailure(
      message,
      `Cloud answered 200 without a recognised sync status: ${boundText(text)}`,
      'retryable',
      1
    );
  }

  /** Dead-letter with an alarm: the reason starts with `Quarantine: ` (outbox-status counts it). */
  private async quarantine(
    message: OutboxRow,
    payload: unknown,
    answer: SyncAnswer,
    reason: string,
    nowIso: string
  ): Promise<DeliveryOutcome> {
    this.deadLetter(message, `${QUARANTINE_PREFIX}${reason}`, nowIso, answer);
    await this.notify(message, payload, answer, 'rejected');
    return 'dead-lettered';
  }

  /** A final "no" about the event itself: terminal, reason kept, never sent again, never deleted. */
  private async rejectPermanently(
    message: OutboxRow,
    payload: unknown,
    answer: SyncAnswer,
    nowIso: string
  ): Promise<DeliveryOutcome> {
    this.deadLetter(
      message,
      `Rejected by the cloud: ${answer.reason ?? 'no reason given'}`,
      nowIso,
      answer
    );
    await this.notify(message, payload, answer, 'rejected');
    return 'dead-lettered';
  }

  private async notify(
    message: OutboxRow,
    payload: unknown,
    answer: SyncAnswer,
    outcome: SyncAnswerContext['outcome']
  ): Promise<void> {
    const ctx: SyncAnswerContext = {
      eventId: message.id,
      eventType: message.event_type,
      aggregateType: message.aggregate_type,
      aggregateId: message.aggregate_id,
      payload,
      status: answer.status,
      reason: answer.reason,
      snapshotRequired: answer.snapshotRequired,
      outcome,
    };
    try {
      await this.cfg.onSyncAnswer(ctx);
    } catch (error) {
      this.logger.error({ err: error, messageId: message.id }, 'Sync answer hook failed');
    }
    // After the answer hook, so a hook that throws never skips the snapshot.
    if (answer.snapshotRequired && outcome !== 'held-licence') {
      await this.runSnapshotRequest(message.id);
    }
  }

  /**
   * The snapshot request is written down BEFORE anyone is told (same transaction as the
   * settled row), then the hook runs from the stored request and marks it done. A crash or a
   * failing hook leaves it pending; replaySnapshotRequests runs it again at the next poll
   * window or start. Without a configured hook requests simply wait in the table.
   */
  private saveSnapshotRequest(
    message: OutboxRow,
    answer: SyncAnswer,
    outcome: SyncAnswerContext['outcome'],
    nowIso: string
  ): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO outbox_snapshot_requests
           (event_id, order_id, event_type, aggregate_type, payload, status, reason, outcome, requested_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        message.id,
        message.aggregate_id,
        message.event_type,
        message.aggregate_type,
        message.payload,
        answer.status,
        answer.reason ?? null,
        outcome,
        nowIso
      );
  }

  private async runSnapshotRequest(eventId: string): Promise<void> {
    const hook = this.snapshotHook;
    if (!hook) return;
    try {
      const req = this.db
        .prepare('SELECT * FROM outbox_snapshot_requests WHERE event_id = ? AND done_at IS NULL')
        .get(eventId) as SnapshotRequestRow | undefined;
      if (!req) return;
      let payload: unknown = null;
      try {
        payload = JSON.parse(req.payload);
      } catch {
        // the hook gets null; the request is about the order id
      }
      await hook({
        eventId: req.event_id,
        eventType: req.event_type,
        aggregateType: req.aggregate_type,
        aggregateId: req.order_id,
        payload,
        status: req.status,
        reason: req.reason ?? undefined,
        snapshotRequired: true,
        outcome: req.outcome as SyncAnswerContext['outcome'],
      });
      this.db
        .prepare(
          'UPDATE outbox_snapshot_requests SET done_at = ? WHERE event_id = ? AND done_at IS NULL'
        )
        .run(new Date().toISOString(), eventId);
    } catch (error) {
      this.logger.error(
        { err: error, eventId },
        'Snapshot request hook failed; the request stays pending and is retried'
      );
    }
  }

  /** Runs every pending snapshot request again, oldest first (start, and after a failed hook). */
  async replaySnapshotRequests(): Promise<void> {
    if (!this.snapshotHook) return;
    let ids: Array<{ event_id: string }>;
    try {
      ids = this.db
        .prepare(
          'SELECT event_id FROM outbox_snapshot_requests WHERE done_at IS NULL ORDER BY requested_at, rowid'
        )
        .all() as Array<{ event_id: string }>;
    } catch (error) {
      this.logger.error({ err: error }, 'Failed to read pending snapshot requests');
      return;
    }
    for (const { event_id } of ids) await this.runSnapshotRequest(event_id);
  }

  private recordFailure(
    message: OutboxRow,
    errorMessage: string,
    failureClass: DeliveryFailureClass,
    /** Refusals to count although the class is retryable (unknown 200 answers). */
    extraRejections = 0
  ): DeliveryOutcome {
    const nextRetryCount = message.retry_count + 1;
    const nextRejectionCount =
      message.rejection_count + (failureClass === 'rejected' ? 1 : extraRejections);

    if (failureClass === 'rejected' && nextRejectionCount >= this.cfg.deadLetterAfterRejections) {
      this.db
        .prepare(
          `UPDATE outbox
           SET retry_count = ?, rejection_count = ?, last_error = ?, dead_lettered_at = ?,
               ${CLEAR_EMPLOYEE_ASSERTION_SQL}
           WHERE id = ? AND processed_at IS NULL`
        )
        .run(
          nextRetryCount,
          nextRejectionCount,
          errorMessage,
          new Date().toISOString(),
          message.id
        );
      this.logger.error(
        { messageId: message.id, eventType: message.event_type, rejections: nextRejectionCount },
        'Outbox message refused by the cloud; dead-lettered for an operator to requeue (not deleted)'
      );
      return 'dead-lettered';
    }

    const nextAttemptAt = new Date(Date.now() + this.backoffMs(message.retry_count)).toISOString();
    // Row is never deleted and never marked processed on failure — it stays pending and is
    // picked up again once next_attempt_at passes, however long the outage lasts.
    this.db
      .prepare(
        `UPDATE outbox
         SET retry_count = ?, rejection_count = ?, last_error = ?, next_attempt_at = ?
         WHERE id = ? AND processed_at IS NULL`
      )
      .run(nextRetryCount, nextRejectionCount, errorMessage, nextAttemptAt, message.id);

    this.logger.warn(
      { messageId: message.id, retryCount: nextRetryCount, failureClass, nextAttemptAt },
      'Failed to deliver outbox message; will retry with backoff'
    );
    return 'retry';
  }

  /**
   * Exponential from retryBaseMs, capped at retryMaxMs, with "equal jitter": the wait is
   * between half and all of the capped value. The jitter spreads a backlog's retries after an
   * outage instead of firing them in one burst; the half floor keeps a capped row from
   * collapsing back to a near-zero wait. The exponent is clamped so 2**n never overflows for
   * a row that has been retrying for weeks.
   */
  private backoffMs(previousFailures: number): number {
    const exponent = Math.min(previousFailures, 30);
    const capped = Math.min(this.cfg.retryBaseMs * 2 ** exponent, this.cfg.retryMaxMs);
    return capped / 2 + (capped / 2) * this.cfg.random();
  }

  private deadLetter(
    message: OutboxRow,
    reason: string,
    nowIso: string,
    /** The cloud's answer, when it asked for a snapshot: stored in the same transaction. */
    answer?: SyncAnswer
  ): void {
    this.db.transaction(() => {
      const r = this.db
        .prepare(
          `UPDATE outbox SET last_error = ?, dead_lettered_at = ?, ${CLEAR_EMPLOYEE_ASSERTION_SQL}
           WHERE id = ? AND processed_at IS NULL`
        )
        .run(reason, nowIso, message.id);
      if (r.changes > 0 && answer?.snapshotRequired) {
        this.saveSnapshotRequest(message, answer, 'rejected', nowIso);
      }
    })();
    this.logger.error(
      { messageId: message.id, eventType: message.event_type },
      `Outbox message dead-lettered: ${reason}`
    );
  }
}
