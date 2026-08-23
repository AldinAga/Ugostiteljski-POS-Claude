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
  /** Rows not yet accepted by cloud (processed_at IS NULL). */
  pending: number;
  /**
   * Rows still pending (processed_at IS NULL) that have exhausted the
   * "still worth showing as healthy" retry threshold. Rows that eventually succeeded are
   * excluded even though their retry_count is still high.
   */
  failed: number;
  /** created_at of the oldest still-pending row, or null if nothing is pending. */
  oldestPendingCreatedAt: string | null;
  /** Age in seconds of the oldest still-pending row (0 if none pending) -- the sync-lag signal. */
  oldestPendingAgeSeconds: number;
}

const FAILED_RETRY_THRESHOLD = 5;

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
  // `processed_at IS NULL` is load-bearing: a row that failed 5 times and then SUCCEEDED on
  // the 6th attempt keeps retry_count = 5 forever, and without this filter it would inflate
  // the failed gauge permanently even though the message was delivered.
  const failed = db
    .prepare('SELECT COUNT(*) as count FROM outbox WHERE processed_at IS NULL AND retry_count >= ?')
    .get(FAILED_RETRY_THRESHOLD) as { count: number };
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
    oldestPendingCreatedAt,
    oldestPendingAgeSeconds,
  };
}
