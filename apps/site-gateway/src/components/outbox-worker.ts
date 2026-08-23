import type Database from 'better-sqlite3';
import type { Logger } from '../core/logger.js';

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
 *   - back off exponentially between attempts instead of hot-looping against a dead endpoint;
 *   - `event_id` (== outbox.id, generated at write time) is sent as the idempotency key, so a
 *     retried delivery that the cloud already applied is a no-op there too (see cloud-api's
 *     `sync` module), not a duplicate.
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
  maxRetryCount?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  requestTimeoutMs?: number;
}

export type FetchLike = typeof fetch;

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
}

const DEFAULTS = {
  pollIntervalMs: 1000,
  batchSize: 20,
  maxRetryCount: 8,
  retryBaseMs: 2000,
  retryMaxMs: 300000,
  requestTimeoutMs: 10000,
};

export class OutboxWorker {
  private db: Database.Database;
  private logger: Logger;
  private cfg: Required<OutboxWorkerConfig>;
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
      maxRetryCount: config.maxRetryCount ?? DEFAULTS.maxRetryCount,
      retryBaseMs: config.retryBaseMs ?? DEFAULTS.retryBaseMs,
      retryMaxMs: config.retryMaxMs ?? DEFAULTS.retryMaxMs,
      requestTimeoutMs: config.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs,
    };
  }

  start(): void {
    if (this.running) return;

    this.running = true;
    this.logger.info({ endpoint: this.cfg.syncEndpointUrl }, 'Outbox worker started');

    this.intervalId = setInterval(() => {
      void this.pollOnce().catch((error) => {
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

  /** Public, awaitable single poll cycle — used by start()'s timer and directly by tests. */
  async pollOnce(): Promise<void> {
    if (this.polling) return; // guard against overlapping runs if a delivery is slow
    this.polling = true;
    try {
      await this.processBatch();
    } finally {
      this.polling = false;
    }
  }

  private async processBatch(): Promise<void> {
    let messages: OutboxRow[];
    try {
      const nowIso = new Date().toISOString();
      messages = this.db
        .prepare(
          `
          SELECT * FROM outbox
          WHERE processed_at IS NULL
            AND retry_count < ?
            AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
          ORDER BY created_at ASC
          LIMIT ?
        `
        )
        .all(this.cfg.maxRetryCount, nowIso, this.cfg.batchSize) as OutboxRow[];
    } catch (error) {
      this.logger.error({ err: error }, 'Failed to read outbox batch');
      return;
    }

    for (const message of messages) {
      await this.deliverMessage(message);
    }
  }

  private hasDeviceCredential(): boolean {
    return this.cfg.deviceId.length > 0 && this.cfg.deviceCredential.length > 0;
  }

  private async deliverMessage(message: OutboxRow): Promise<void> {
    this.logger.debug(
      { messageId: message.id, eventType: message.event_type },
      'Delivering outbox message'
    );

    const nowIso = new Date().toISOString();
    this.db.prepare('UPDATE outbox SET last_attempt_at = ? WHERE id = ?').run(nowIso, message.id);

    if (!this.hasDeviceCredential() && !this.warnedMissingCredential) {
      // Loud, once: cloud-api rejects uncredentialed /sync/events with 401 (no
      // warn-only/transitional mode exists there, by design — see SyncController).
      // The attempt is still made rather than skipped, so the failure shows up as a
      // real HTTP rejection in last_error instead of a silent local no-op; nothing is
      // lost either way because failed rows are retained, never deleted.
      this.warnedMissingCredential = true;
      this.logger.error(
        { endpoint: this.cfg.syncEndpointUrl },
        'Gateway has no DEVICE_ID/DEVICE_CREDENTIAL configured — cloud-api will reject every ' +
          'outbox delivery with 401 until this device is paired (POST /devices/pairing-codes/redeem)'
      );
    }

    try {
      const payload = JSON.parse(message.payload);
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

      const response = await this.fetchFn(this.cfg.syncEndpointUrl, {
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

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`Cloud sync endpoint returned ${response.status}: ${text}`);
      }

      // 2xx (including a replayed/already-applied 200 "duplicate" ack) => delivered.
      // Conditional on processed_at IS NULL so a row already marked delivered by a
      // previous (e.g. concurrent) attempt is never double-processed.
      const result = this.db
        .prepare(
          `UPDATE outbox SET processed_at = ?, last_error = NULL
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
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.logger.warn(
        { err: error, messageId: message.id },
        'Failed to deliver outbox message; will retry with backoff'
      );

      const nextRetryCount = message.retry_count + 1;
      const backoffMs = Math.min(
        this.cfg.retryBaseMs * 2 ** message.retry_count,
        this.cfg.retryMaxMs
      );
      const nextAttemptAt = new Date(Date.now() + backoffMs).toISOString();

      // Row is never deleted and never marked processed on failure — it stays pending
      // (subject to retry_count < maxRetryCount in the next poll's WHERE clause) so
      // WAN outages cannot silently drop events.
      this.db
        .prepare(
          `UPDATE outbox
           SET retry_count = ?,
               last_error = ?,
               next_attempt_at = ?
           WHERE id = ? AND processed_at IS NULL`
        )
        .run(nextRetryCount, errorMessage, nextAttemptAt, message.id);

      if (nextRetryCount >= this.cfg.maxRetryCount) {
        this.logger.error(
          { messageId: message.id, retryCount: nextRetryCount },
          'Outbox message exhausted retry budget; held for manual review (not deleted)'
        );
      }
    }
  }
}
