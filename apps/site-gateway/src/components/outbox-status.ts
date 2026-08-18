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
  /** Pending rows that have exhausted the "still worth showing as healthy" retry threshold. */
  failed: number;
  /** created_at of the oldest still-pending row, or null if nothing is pending. */
  oldestPendingCreatedAt: string | null;
  /** Age in seconds of the oldest still-pending row (0 if none pending) -- the sync-lag signal. */
  oldestPendingAgeSeconds: number;
}

const FAILED_RETRY_THRESHOLD = 5;

export function getOutboxStatus(db: Database.Database): OutboxStatus {
  const pending = db
    .prepare('SELECT COUNT(*) as count FROM outbox WHERE processed_at IS NULL')
    .get() as { count: number };
  const failed = db
    .prepare('SELECT COUNT(*) as count FROM outbox WHERE retry_count >= ?')
    .get(FAILED_RETRY_THRESHOLD) as { count: number };
  const oldest = db
    .prepare('SELECT created_at FROM outbox WHERE processed_at IS NULL ORDER BY created_at ASC LIMIT 1')
    .get() as { created_at: string } | undefined;

  const oldestPendingCreatedAt = oldest?.created_at ?? null;
  const oldestPendingAgeSeconds = oldestPendingCreatedAt
    ? Math.max(0, (Date.now() - new Date(oldestPendingCreatedAt).getTime()) / 1000)
    : 0;

  return {
    pending: pending.count,
    failed: failed.count,
    oldestPendingCreatedAt,
    oldestPendingAgeSeconds,
  };
}
