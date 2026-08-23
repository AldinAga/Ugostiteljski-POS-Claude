import type Database from 'better-sqlite3';
import type { Logger } from '../core/logger.js';
import type { SignedEntitlement } from './entitlement-cache.js';

const POLL_INTERVAL_MS = 1000;
const MAX_RETRY_COUNT = 8;

interface InboxRow {
  id: string;
  message_type: string;
  source: string;
  payload: string;
  revision: number | null;
  received_at: string;
  processed_at: string | null;
  retry_count: number;
  last_error: string | null;
}

/** Minimal surface of EntitlementCacheService this processor depends on (kept narrow for testability). */
export interface EntitlementCacheLike {
  verifySignature(signed: SignedEntitlement): { valid: boolean; reason?: string };
  store(signed: SignedEntitlement): void;
  getLastActivatedRevision(): number;
}

export interface InboxProcessorOptions {
  entitlementCache?: EntitlementCacheLike;
  maxRetryCount?: number;
}

/**
 * Real idempotent processing of inbound Cloud -> Gateway events (Phase 0 §22/§25/§26).
 *
 * Dedup is a DB-level guarantee, not an in-memory cache: `inbox.id` is the stable,
 * cloud-issued event_id and is the table's PRIMARY KEY, so `enqueue()` uses
 * `INSERT OR IGNORE` — a redelivered event with the same id is dropped at insertion
 * time and never reaches processing twice, even across a Gateway restart.
 *
 * Out-of-order / stale handling: revision-bearing messages (currently: entitlement
 * snapshot updates) are routed through EntitlementCacheService, which already
 * enforces "reject revision < last activated revision" (Phase 0 §26). A stale
 * revision is acknowledged (marked processed) rather than retried forever, because
 * it is a legitimate old duplicate, not a transient failure.
 */
export class InboxProcessor {
  private db: Database.Database;
  private logger: Logger;
  private running = false;
  private intervalId: NodeJS.Timeout | null = null;
  private polling = false;
  private entitlementCache?: EntitlementCacheLike;
  private maxRetryCount: number;

  constructor(db: Database.Database, logger: Logger, options: InboxProcessorOptions = {}) {
    this.db = db;
    this.logger = logger;
    this.entitlementCache = options.entitlementCache;
    this.maxRetryCount = options.maxRetryCount ?? MAX_RETRY_COUNT;
  }

  start(): void {
    if (this.running) return;

    this.running = true;
    this.logger.info('Inbox processor started');

    this.intervalId = setInterval(() => {
      void this.pollOnce().catch((error) => {
        this.logger.error({ err: error }, 'Inbox poll cycle threw unexpectedly');
      });
    }, POLL_INTERVAL_MS);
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
    this.logger.info('Inbox processor stopped');
  }

  /** Public, awaitable single poll cycle — used by start()'s timer and directly by tests. */
  async pollOnce(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await this.processBatch();
    } finally {
      this.polling = false;
    }
  }

  /**
   * Enqueue an inbound message from the cloud (push via WebSocket, or a pulled batch).
   * `INSERT OR IGNORE` on the id (== event_id) PK is the real, restart-durable dedup boundary.
   * Returns true if a new row was inserted, false if it was a duplicate (already known).
   */
  enqueue(message: {
    id: string;
    messageType: string;
    source: string;
    payload: unknown;
    revision?: number | null;
  }): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO inbox (id, message_type, source, payload, revision)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(
        message.id,
        message.messageType,
        message.source,
        JSON.stringify(message.payload),
        message.revision ?? null
      );
    return result.changes > 0;
  }

  private async processBatch(): Promise<void> {
    let messages: InboxRow[];
    try {
      messages = this.db
        .prepare(
          `
          SELECT * FROM inbox
          WHERE processed_at IS NULL AND retry_count < ?
          ORDER BY received_at ASC
          LIMIT 10
        `
        )
        .all(this.maxRetryCount) as InboxRow[];
    } catch (error) {
      this.logger.error({ err: error }, 'Failed to read inbox batch');
      return;
    }

    for (const message of messages) {
      await this.processMessage(message);
    }
  }

  private async processMessage(message: InboxRow): Promise<void> {
    this.logger.debug(
      { messageId: message.id, messageType: message.message_type },
      'Processing inbox message'
    );

    try {
      const outcome = await this.dispatch(message);

      // Conditional UPDATE: never re-mark, and never process twice even if two poll
      // cycles somehow overlapped (processed_at IS NULL guard).
      const result = this.db
        .prepare(
          `UPDATE inbox SET processed_at = datetime('now'), last_error = NULL
           WHERE id = ? AND processed_at IS NULL`
        )
        .run(message.id);

      if (result.changes > 0) {
        this.logger.info({ messageId: message.id, outcome }, 'Inbox message processed');
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(
        { err: error, messageId: message.id },
        'Failed to process inbox message; will retry'
      );

      // Left unprocessed on purpose so it is retried on the next poll (subject to
      // retry_count < maxRetryCount) — inbound events are durable until applied.
      this.db
        .prepare(
          `UPDATE inbox SET retry_count = retry_count + 1, last_error = ?
           WHERE id = ?`
        )
        .run(errorMessage, message.id);
    }
  }

  /**
   * Route a message to the real handler for its type. Returns a short outcome string
   * for logging. Throws only for genuinely retryable failures (e.g. malformed cache
   * state); invalid-signature / stale-revision are terminal-but-not-errors and resolve
   * as 'rejected' / 'stale' so the message is still marked processed (acknowledged).
   */
  private async dispatch(message: InboxRow): Promise<string> {
    switch (message.message_type) {
      case 'entitlement.revision':
      case 'entitlement.snapshot':
        return this.applyEntitlementRevision(message);
      default:
        this.logger.warn(
          { messageId: message.id, messageType: message.message_type },
          'Inbox message has no registered handler; acknowledging without applying'
        );
        return 'unhandled_type';
    }
  }

  private applyEntitlementRevision(message: InboxRow): string {
    if (!this.entitlementCache) {
      this.logger.warn(
        { messageId: message.id },
        'Received entitlement revision but no EntitlementCacheService is wired; acknowledging without applying'
      );
      return 'no_entitlement_cache';
    }

    let signed: SignedEntitlement;
    try {
      signed = JSON.parse(message.payload) as SignedEntitlement;
    } catch {
      this.logger.error(
        { messageId: message.id },
        'Entitlement inbox payload is not valid JSON; rejecting'
      );
      return 'malformed_payload';
    }

    const verification = this.entitlementCache.verifySignature(signed);
    if (!verification.valid) {
      this.logger.warn(
        { messageId: message.id, reason: verification.reason },
        'Entitlement inbox message failed signature verification; rejecting'
      );
      return 'invalid_signature';
    }

    const revision = signed.payload?.revision ?? message.revision ?? 0;
    const lastActivated = this.entitlementCache.getLastActivatedRevision();
    if (revision < lastActivated) {
      // Out-of-order delivery: an older revision arriving after a newer one was
      // already applied does not corrupt state (Phase 0 §26). Acknowledge, don't apply.
      this.logger.info(
        { messageId: message.id, revision, lastActivated },
        'Stale entitlement revision received; not applying (already have a newer revision)'
      );
      return 'stale_revision';
    }

    this.entitlementCache.store(signed);
    return 'applied';
  }
}
