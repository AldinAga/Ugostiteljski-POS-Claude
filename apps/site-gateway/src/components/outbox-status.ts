import type Database from 'better-sqlite3';
import { CLEAR_EMPLOYEE_ASSERTION_SQL } from './outbox-bearer.js';
import {
  HELD_PREFIX,
  QUARANTINE_PREFIX,
  earlierBlocksSql,
  ensureUnknownAnswerColumn,
} from './outbox-lanes.js';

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
  /**
   * Stuck heads (listStuckOutboxHeads): the oldest undelivered event of an order that has been
   * failing past STUCK_AFTER_ATTEMPTS or STUCK_AFTER_MS. Each one holds every later event of
   * its order. An alert for a person, never an automatic drop.
   */
  stuck: number;
  /**
   * Rows waiting out a licence hold (last_error starts with `Held: `): not failing, not stuck,
   * and not counted in `retrying`. They go out by themselves once the licence is valid again.
   */
  held: number;
  /**
   * Dead-lettered rows whose reason starts with `Quarantine: ` (an unknown or blank cloud
   * answer): the cloud said something the gateway cannot act on, so a person must look.
   * Also counted in `failed`.
   */
  quarantined: number;
  /** created_at of the oldest still-pending row, or null if nothing is pending. */
  oldestPendingCreatedAt: string | null;
  /** Age in seconds of the oldest still-pending row (0 if none pending) -- the sync-lag signal. */
  oldestPendingAgeSeconds: number;
}

const RETRYING_THRESHOLD = 5;

/**
 * A head counts as stuck after this many failed attempts (about 17 minutes of backoff from the
 * 2s base) or once it is this old while still failing, whichever comes first. A WAN outage
 * past 30 minutes therefore shows as stuck too — correctly: nothing is syncing.
 */
export const STUCK_AFTER_ATTEMPTS = 10;
export const STUCK_AFTER_MS = 30 * 60 * 1000;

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

/**
 * True while any event is not yet accepted by the cloud, dead-lettered ones included: they are
 * still money the cloud does not have. Re-linking a gateway to another restaurant must not
 * happen while this is true. A snapshot request the cloud asked for and nobody has fulfilled yet
 * (outbox_snapshot_requests, created by OutboxWorker) is unfinished work for the old restaurant
 * too: its order id means nothing to another tenant.
 */
export function hasUnsyncedEvents(db: Database.Database): boolean {
  if (db.prepare('SELECT 1 FROM outbox WHERE processed_at IS NULL LIMIT 1').get() !== undefined) {
    return true;
  }
  return (
    hasSnapshotTable(db) &&
    db.prepare('SELECT 1 FROM outbox_snapshot_requests WHERE done_at IS NULL LIMIT 1').get() !==
      undefined
  );
}

/**
 * The table is created by the worker's constructor, so a database the worker never opened
 * (some tests, a gateway that has not started its workers yet) simply has none.
 */
function hasSnapshotTable(db: Database.Database): boolean {
  return (
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'outbox_snapshot_requests'"
      )
      .get() !== undefined
  );
}

/** A snapshot request the cloud asked for and nobody has fulfilled yet — ids only, no payload. */
export interface PendingSnapshotRequest {
  eventId: string;
  orderId: string;
  eventType: string;
  requestedAt: string;
  /** Hook calls that failed so far. */
  attempts: number;
}

/**
 * Unfinished snapshot requests (done_at IS NULL): they block re-pairing exactly like an
 * undelivered outbox row (hasUnsyncedEvents), so the operator must be able to see them.
 * `count` is the real total, `requests` is capped at `limit`, oldest first. The stored
 * payload and last_error are not exposed: the order id is all anyone needs to act.
 */
export function listPendingSnapshotRequests(
  db: Database.Database,
  limit = 100
): { count: number; requests: PendingSnapshotRequest[] } {
  if (!hasSnapshotTable(db)) return { count: 0, requests: [] };
  const { count } = db
    .prepare('SELECT COUNT(*) AS count FROM outbox_snapshot_requests WHERE done_at IS NULL')
    .get() as { count: number };
  const requests = db
    .prepare(
      `SELECT event_id AS eventId, order_id AS orderId, event_type AS eventType,
              requested_at AS requestedAt, attempts
         FROM outbox_snapshot_requests
        WHERE done_at IS NULL
        ORDER BY requested_at ASC, rowid ASC
        LIMIT ?`
    )
    .all(limit) as PendingSnapshotRequest[];
  return { count, requests };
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
       WHERE processed_at IS NULL AND dead_lettered_at IS NULL AND retry_count >= ?
         AND (last_error IS NULL OR last_error NOT LIKE '${HELD_PREFIX}%')`
    )
    .get(RETRYING_THRESHOLD) as { count: number };
  const held = db
    .prepare(
      `SELECT COUNT(*) as count FROM outbox
       WHERE processed_at IS NULL AND dead_lettered_at IS NULL AND last_error LIKE '${HELD_PREFIX}%'`
    )
    .get() as { count: number };
  const quarantined = db
    .prepare(
      `SELECT COUNT(*) as count FROM outbox
       WHERE processed_at IS NULL AND dead_lettered_at IS NOT NULL
         AND last_error LIKE '${QUARANTINE_PREFIX}%'`
    )
    .get() as { count: number };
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
    stuck: listStuckOutboxHeads(db).length,
    held: held.count,
    quarantined: quarantined.count,
    oldestPendingCreatedAt,
    oldestPendingAgeSeconds,
  };
}

/** One stuck head as the operator sees it — metadata and reason, never the payload. */
export interface StuckOutboxHead {
  id: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  createdAt: string;
  ageSeconds: number;
  retryCount: number;
  lastError: string | null;
  lastAttemptAt: string | null;
  /** Undelivered events of the same aggregate waiting behind this one. */
  blockedCount: number;
}

/**
 * Heads of the per-aggregate queue (same predicate OutboxWorker sends by: no earlier-inserted
 * undelivered, non-dead-lettered row of the aggregate) that have failed past the stuck
 * thresholds. A row that was never attempted is not stuck however old it is.
 */
export function listStuckOutboxHeads(db: Database.Database, now = Date.now()): StuckOutboxHead[] {
  const heads = db
    .prepare(
      `SELECT o.id, o.event_type AS eventType, o.aggregate_type AS aggregateType,
              o.aggregate_id AS aggregateId, o.created_at AS createdAt,
              o.retry_count AS retryCount, o.last_error AS lastError,
              o.last_attempt_at AS lastAttemptAt,
              (SELECT COUNT(*) FROM outbox later
                WHERE later.processed_at IS NULL
                  AND later.dead_lettered_at IS NULL
                  AND ${earlierBlocksSql('later', 'o')}) AS blockedCount
         FROM outbox o
        WHERE o.processed_at IS NULL
          AND o.dead_lettered_at IS NULL
          AND o.retry_count > 0
          AND (o.last_error IS NULL OR o.last_error NOT LIKE '${HELD_PREFIX}%')
          AND NOT EXISTS (
            SELECT 1 FROM outbox earlier WHERE ${earlierBlocksSql('o', 'earlier')})
        ORDER BY o.rowid ASC`
    )
    .all() as Array<Omit<StuckOutboxHead, 'ageSeconds'>>;

  return heads
    .map((h) => {
      const createdMs = parseSqliteUtcMs(h.createdAt);
      const ageSeconds = Number.isNaN(createdMs) ? 0 : Math.max(0, (now - createdMs) / 1000);
      return { ...h, ageSeconds };
    })
    .filter((h) => h.retryCount >= STUCK_AFTER_ATTEMPTS || h.ageSeconds * 1000 >= STUCK_AFTER_MS);
}

/**
 * Operator escape hatch for a stuck head: dead-letters ONE undelivered, not-yet-dead-lettered
 * event so the rest of its order can flow. It is not deleted and not marked delivered — it
 * lands in the failed list with its original reason kept, counts in `failed`, and can be
 * requeued once the cause is fixed (it will then be sent after the events that overtook it).
 * The UPDATE is the guard (claim, don't check-then-write).
 *
 * @returns false when the id is not a pending, non-dead-lettered event.
 */
export function skipOutboxEvent(db: Database.Database, id: string): boolean {
  return (
    db
      .prepare(
        `UPDATE outbox
            SET dead_lettered_at = ?,
                last_error = 'Preskočeno ručno; poslednja greška: ' ||
                             COALESCE(last_error, 'nema'),
                ${CLEAR_EMPLOYEE_ASSERTION_SQL}
          WHERE id = ? AND processed_at IS NULL AND dead_lettered_at IS NULL`
      )
      .run(new Date().toISOString(), id).changes > 0
  );
}

/** One row waiting out a licence hold, as the operator sees it — never the payload. */
export interface HeldOutboxEvent {
  id: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  createdAt: string;
  nextAttemptAt: string | null;
  lastError: string | null;
}

/** Rows the worker holds back because the cloud refuses while the licence is invalid. */
export function listHeldOutbox(db: Database.Database, limit = 100): HeldOutboxEvent[] {
  return db
    .prepare(
      `SELECT id, event_type AS eventType, aggregate_type AS aggregateType,
              aggregate_id AS aggregateId, created_at AS createdAt,
              next_attempt_at AS nextAttemptAt, last_error AS lastError
         FROM outbox
        WHERE processed_at IS NULL AND dead_lettered_at IS NULL
          AND last_error LIKE '${HELD_PREFIX}%'
        ORDER BY rowid ASC
        LIMIT ?`
    )
    .all(limit) as HeldOutboxEvent[];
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
  /** Dead-lettered with a `Quarantine: ` reason: an unknown or blank cloud answer. */
  quarantined: boolean;
}

export function listFailedOutbox(db: Database.Database, limit = 100): FailedOutboxEvent[] {
  const rows = db
    .prepare(
      `SELECT id, event_type AS eventType, aggregate_type AS aggregateType,
              aggregate_id AS aggregateId, created_at AS createdAt,
              dead_lettered_at AS deadLetteredAt, rejection_count AS rejectionCount,
              last_error AS lastError
         FROM outbox
        WHERE processed_at IS NULL AND dead_lettered_at IS NOT NULL
        ORDER BY rowid ASC
        LIMIT ?`
    )
    .all(limit) as Array<Omit<FailedOutboxEvent, 'quarantined'>>;
  return rows.map((r) => ({
    ...r,
    quarantined: r.lastError?.startsWith(QUARANTINE_PREFIX) ?? false,
  }));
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
  ensureUnknownAnswerColumn(db);
  const base = `UPDATE outbox
                   SET dead_lettered_at = NULL, rejection_count = 0, unknown_answer_count = 0,
                       next_attempt_at = NULL
                 WHERE processed_at IS NULL AND dead_lettered_at IS NOT NULL`;
  if (ids === undefined) {
    return db.prepare(base).run().changes;
  }
  if (ids.length === 0) return 0;
  const placeholders = ids.map(() => '?').join(', ');
  return db.prepare(`${base} AND id IN (${placeholders})`).run(...ids).changes;
}
