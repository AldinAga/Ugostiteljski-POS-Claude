import type Database from 'better-sqlite3';
import type { Logger } from '../core/logger.js';
import { CLEAR_EMPLOYEE_ASSERTION_SQL } from './outbox-bearer.js';
import { inFlightWork } from '../core/in-flight.js';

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
  /**
   * Called once when the cloud answered `snapshotRequired: true` for a row (the caller fetches
   * GET /sync/orders/:orderId/snapshot, aggregateId is the order). There is no snapshot fetch
   * in the gateway yet (snapshot-worker.ts is the SQLite backup), so this is the hook for it.
   * A throwing hook is logged and never undoes the delivery.
   */
  onSnapshotRequired?: (ctx: SyncAnswerContext) => void | Promise<void>;
  /** Called once per parsed answer, e.g. to write kds_bump_log.sync_result. Same error rule. */
  onSyncAnswer?: (ctx: SyncAnswerContext) => void | Promise<void>;
}

export type FetchLike = typeof fetch;

/** The event types of the KDS offline sync contract (#314). */
export const KDS_SYNC_EVENT_TYPES: readonly string[] = [
  'kds.item.bumped.offline',
  'order.status_changed.offline',
];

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

/** The contract answers a lapsed licence as rejected/licence_blocked; `licence` is accepted too. */
function isLicenceHold(answer: SyncAnswer): boolean {
  return (
    answer.status === 'licence' ||
    (answer.status === 'rejected' &&
      (answer.reason === 'licence_blocked' || answer.reason === 'licence'))
  );
}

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
};

export class OutboxWorker {
  private db: Database.Database;
  private logger: Logger;
  private cfg: Required<Omit<OutboxWorkerConfig, 'bodyContractEventTypes'>>;
  private bodyContractTypes: ReadonlySet<string>;
  private fetchFn: FetchLike;
  private running = false;
  private intervalId: NodeJS.Timeout | null = null;
  private polling = false;
  /** So the "not paired" error below is loud but logged once per process, not once per row. */
  private warnedMissingCredential = false;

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
      onSnapshotRequired: config.onSnapshotRequired ?? (() => undefined),
      onSyncAnswer: config.onSyncAnswer ?? (() => undefined),
    };
    this.bodyContractTypes = new Set(config.bodyContractEventTypes ?? KDS_SYNC_EVENT_TYPES);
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
              SELECT 1 FROM outbox earlier
              WHERE earlier.aggregate_type = o.aggregate_type
                AND earlier.aggregate_id = o.aggregate_id
                AND earlier.processed_at IS NULL
                AND earlier.dead_lettered_at IS NULL
                AND earlier.rowid < o.rowid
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
        const text = await response.text().catch(() => '');
        throw new DeliveryError(
          `Cloud sync endpoint returned ${response.status}: ${text}`,
          response.status,
          text
        );
      }

      let answer: SyncAnswer | null = null;
      if (this.bodyContractTypes.has(message.event_type)) {
        const text = await response.text().catch(() => '');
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
          // Status 200 classifies as retryable, so the row backs off and is tried again.
          throw new DeliveryError(
            `Cloud answered 200 without a recognised sync status: ${boundText(text)}`,
            200,
            text
          );
        }
        if (isLicenceHold(answer)) return this.holdForLicence(message, payload, answer);
        if (answer.status === 'rejected')
          return this.rejectPermanently(message, payload, answer, nowIso);
      }

      // 2xx (including a replayed/already-applied 200 "duplicate" ack) => delivered.
      // Conditional on processed_at IS NULL so a row already marked delivered by a
      // previous (e.g. concurrent) attempt is never double-processed.
      const result = this.db
        .prepare(
          `UPDATE outbox SET processed_at = ?, last_error = NULL, ${CLEAR_EMPLOYEE_ASSERTION_SQL}
           WHERE id = ? AND processed_at IS NULL`
        )
        .run(nowIso, message.id);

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
   * after licenceHoldMs, when the licence may have been renewed. Rows behind it for the same
   * aggregate wait (the FIFO query); other aggregates are unaffected.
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
        `UPDATE outbox SET retry_count = retry_count + 1, last_error = ?, next_attempt_at = ?
         WHERE id = ? AND processed_at IS NULL`
      )
      .run(
        `Held: the cloud refused while the licence is not valid (${answer.reason ?? answer.status}); will be sent again`,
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
      nowIso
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
      if (answer.snapshotRequired && outcome !== 'held-licence') {
        await this.cfg.onSnapshotRequired(ctx);
      }
    } catch (error) {
      this.logger.error({ err: error, messageId: message.id }, 'Sync answer hook failed');
    }
  }

  private recordFailure(
    message: OutboxRow,
    errorMessage: string,
    failureClass: DeliveryFailureClass
  ): DeliveryOutcome {
    const nextRetryCount = message.retry_count + 1;
    const nextRejectionCount = message.rejection_count + (failureClass === 'rejected' ? 1 : 0);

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

  private deadLetter(message: OutboxRow, reason: string, nowIso: string): void {
    this.db
      .prepare(
        `UPDATE outbox SET last_error = ?, dead_lettered_at = ?, ${CLEAR_EMPLOYEE_ASSERTION_SQL}
         WHERE id = ? AND processed_at IS NULL`
      )
      .run(reason, nowIso, message.id);
    this.logger.error(
      { messageId: message.id, eventType: message.event_type },
      `Outbox message dead-lettered: ${reason}`
    );
  }
}
