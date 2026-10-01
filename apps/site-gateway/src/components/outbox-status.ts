import type Database from 'better-sqlite3';

/**
 * Shared outbox-lag query logic.
 *
 * Single source of truth for "how far behind is this gateway's sync to cloud" --
 * consumed by both `GET /api/outbox/status` (routes.ts) and the Prometheus
 * `outbox_pending_count` / `outbox_oldest_pending_age_seconds` gauges
 * (metrics.service.ts), so the two never drift out of sync with each other.
 */
export interface OutboxStatus {
  /**
   * Rows not yet accepted by cloud (processed_at IS NULL), dead-lettered ones included: a
   * dead-lettered payment is still money the cloud does not have, so the sync-lag signal
   * must not go quiet just because the worker stopped sending it.
   */
  pending: number;
  /**
   * Dead-lettered rows: the cloud refused them on their merits (see OutboxWorker's
   * classification) and they wait for an operator to fix the cause and requeue them.
   */
  failed: number;
  /**
   * Rows still being retried (pending, not dead-lettered) that have already failed at least
   * RETRYING_THRESHOLD times — a WAN outage, or a cloud fault on one event. They are never
   * given up on; this count is what makes a long one visible.
   */
  retrying: number;
  /** created_at of the oldest still-pending row, or null if nothing is pending. */
  oldestPendingCreatedAt: string | null;
  /** Age in seconds of the oldest still-pending row (0 if none pending) -- the sync-lag signal. */
  oldestPendingAgeSeconds: number;
}

const RETRYING_THRESHOLD = 5;

/**
 * Parses a timestamp written by SQLite's `datetime('now')`.
 *
 * SQLite emits UTC in the space-separated form 'YYYY-MM-DD HH:MM:SS' -- no 'T', no 'Z'.
 * Per ECMA-262's Date Time String Format, `new Date()` treats that shape as LOCAL time,
 * so on any gateway box not running UTC (entirely plausible for an on-prem restaurant
 * device) the computed sync-lag would be off by the local UTC offset -- either hiding a
 * real WAN outage or firing false staleness alerts. Normalise to an explicit UTC instant
 * before parsing. Values that already carry an offset/'Z' (ISO strings written by the
 * application layer rather than by SQLite) are passed through untouched.
 */
export function parseSqliteUtcMs(value: string): number {
  const trimmed = value.trim();
  const sqliteNaive = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;
  const normalized = sqliteNaive.test(trimmed) ? `${trimmed.replace(' ', 'T')}Z` : trimmed;
  return new Date(normalized).getTime();
}

export function getOutboxStatus(db: Database.Database): OutboxStatus {
  const pending = db
    .prepare('SELECT COUNT(*) as count FROM outbox WHERE processed_at IS NULL')
    .get() as { count: number };
  const failed = db
    .prepare(
      'SELECT COUNT(*) as count FROM outbox WHERE processed_at IS NULL AND dead_lettered_at IS NOT NULL'
    )
    .get() as { count: number };
  // `processed_at IS NULL` is load-bearing: a row that failed 5 times and then SUCCEEDED on
  // the 6th attempt keeps retry_count = 5 forever, and without this filter it would inflate
  // the retrying count permanently even though the message was delivered.
  const retrying = db
    .prepare(
      `SELECT COUNT(*) as count FROM outbox
       WHERE processed_at IS NULL AND dead_lettered_at IS NULL AND retry_count >= ?`
    )
    .get(RETRYING_THRESHOLD) as { count: number };
  const oldest = db
    .prepare(
      'SELECT created_at FROM outbox WHERE processed_at IS NULL ORDER BY created_at ASC LIMIT 1'
    )
    .get() as { created_at: string } | undefined;

  const oldestPendingCreatedAt = oldest?.created_at ?? null;
  const oldestCreatedMs = oldestPendingCreatedAt ? parseSqliteUtcMs(oldestPendingCreatedAt) : NaN;
  const oldestPendingAgeSeconds = Number.isNaN(oldestCreatedMs)
    ? 0
    : Math.max(0, (Date.now() - oldestCreatedMs) / 1000);

  return {
    pending: pending.count,
    failed: failed.count,
    retrying: retrying.count,
    oldestPendingCreatedAt,
    oldestPendingAgeSeconds,
  };
}

/** One dead-lettered row as the operator sees it — metadata and reason, never the payload. */
export interface FailedOutboxEvent {
  id: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  createdAt: string;
  deadLetteredAt: string;
  rejectionCount: number;
  lastError: string | null;
}

export function listFailedOutbox(db: Database.Database, limit = 100): FailedOutboxEvent[] {
  return db
    .prepare(
      `SELECT id, event_type AS eventType, aggregate_type AS aggregateType,
              aggregate_id AS aggregateId, created_at AS createdAt,
              dead_lettered_at AS deadLetteredAt, rejection_count AS rejectionCount,
              last_error AS lastError
         FROM outbox
        WHERE processed_at IS NULL AND dead_lettered_at IS NOT NULL
        ORDER BY created_at ASC, rowid ASC
        LIMIT ?`
    )
    .all(limit) as FailedOutboxEvent[];
}

/**
 * Puts dead-lettered rows back in line: due immediately, with a fresh rejection budget. Meant
 * for after the cause was fixed on the cloud side (a missing location, a deactivated product);
 * an unfixed event simply dead-letters again. `last_error` is kept so the reason stays visible
 * until the next attempt replaces it. Only dead-lettered, undelivered rows are touched, so
 * `ids` naming a delivered or still-retrying row is a no-op for that row.
 *
 * @returns how many rows were requeued.
 */
export function requeueFailedOutbox(db: Database.Database, ids?: string[]): number {
  const base = `UPDATE outbox
                   SET dead_lettered_at = NULL, rejection_count = 0, next_attempt_at = NULL
                 WHERE processed_at IS NULL AND dead_lettered_at IS NOT NULL`;
  if (ids === undefined) {
    return db.prepare(base).run().changes;
  }
  if (ids.length === 0) return 0;
  const placeholders = ids.map(() => '?').join(', ');
  return db.prepare(`${base} AND id IN (${placeholders})`).run(...ids).changes;
}
