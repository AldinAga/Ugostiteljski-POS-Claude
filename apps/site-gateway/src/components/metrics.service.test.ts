import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { MetricsService } from './metrics.service.js';
import { getOutboxStatus, parseSqliteUtcMs } from './outbox-status.js';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

function insertOutboxRow(
  db: Database.Database,
  overrides: Partial<{
    id: string;
    processedAt: string | null;
    createdAt: string;
    retryCount: number;
  }> = {}
) {
  const id = overrides.id ?? `evt-${Math.random().toString(36).slice(2)}`;
  db.prepare(
    `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload, created_at, processed_at, retry_count)
     VALUES (?, 'test_aggregate', 'agg-1', 'test.created', '{}', ?, ?, ?)`
  ).run(
    id,
    overrides.createdAt ?? new Date().toISOString(),
    overrides.processedAt ?? null,
    overrides.retryCount ?? 0
  );
  return id;
}

function insertPrintJob(db: Database.Database, status: string, idSuffix: string) {
  db.prepare(
    `INSERT INTO print_jobs (id, document_type, document_id, printer_id, payload, payload_hash, status)
     VALUES (?, 'internal_receipt', ?, 'printer-1', 'cGF5bG9hZA==', 'hash', ?)`
  ).run(`job-${idSuffix}`, `doc-${idSuffix}`, status);
}

function insertFiscalDocument(db: Database.Database, status: string, idSuffix: string) {
  db.prepare(
    `INSERT INTO fiscal_documents (id, order_id, invoice_type, transaction_type, total_amount_minor, status)
     VALUES (?, ?, 'Normal', 'Sale', 1000, ?)`
  ).run(`doc-${idSuffix}`, `order-${idSuffix}`, status);
}

describe('MetricsService', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeDb();
  });

  afterEach(() => {
    db.close();
  });

  describe('outbox gauges (derived from the shared getOutboxStatus query logic)', () => {
    it('reports zero pending / zero age when the outbox is empty', async () => {
      const metrics = new MetricsService(db);
      const text = await metrics.getMetricsText();

      expect(text).toMatch(/outbox_pending_count 0/);
      expect(text).toMatch(/outbox_oldest_pending_age_seconds 0/);
    });

    it('counts unsynced rows and reports the oldest pending row age', async () => {
      const oldCreatedAt = new Date(Date.now() - 120_000).toISOString(); // 2 minutes ago
      insertOutboxRow(db, { createdAt: oldCreatedAt });
      insertOutboxRow(db); // recent, still pending
      insertOutboxRow(db, { processedAt: new Date().toISOString() }); // already synced -> excluded

      const metrics = new MetricsService(db);
      const text = await metrics.getMetricsText();

      expect(text).toMatch(/outbox_pending_count 2/);
      const ageMatch = text.match(/outbox_oldest_pending_age_seconds ([\d.]+)/);
      expect(ageMatch).not.toBeNull();
      const age = Number(ageMatch![1]);
      expect(age).toBeGreaterThanOrEqual(100);
    });
  });

  describe('print_jobs_by_status gauge', () => {
    it('emits one series per status, correctly counted', async () => {
      insertPrintJob(db, 'queued', '1');
      insertPrintJob(db, 'queued', '2');
      insertPrintJob(db, 'printed', '3');
      insertPrintJob(db, 'failed_terminal', '4');

      const metrics = new MetricsService(db);
      const text = await metrics.getMetricsText();

      expect(text).toMatch(/print_jobs_by_status\{status="queued"\} 2/);
      expect(text).toMatch(/print_jobs_by_status\{status="printed"\} 1/);
      expect(text).toMatch(/print_jobs_by_status\{status="failed_terminal"\} 1/);
      expect(text).toMatch(/print_jobs_by_status\{status="printing"\} 0/);
      expect(text).toMatch(/print_jobs_by_status\{status="failed_retryable"\} 0/);
    });
  });

  describe('fiscal_documents_by_status gauge', () => {
    it('emits one series per status, correctly counted', async () => {
      insertFiscalDocument(db, 'succeeded', '1');
      insertFiscalDocument(db, 'succeeded', '2');
      insertFiscalDocument(db, 'pending', '3');
      insertFiscalDocument(db, 'failed_retryable', '4');

      const metrics = new MetricsService(db);
      const text = await metrics.getMetricsText();

      expect(text).toMatch(/fiscal_documents_by_status\{status="succeeded"\} 2/);
      expect(text).toMatch(/fiscal_documents_by_status\{status="pending"\} 1/);
      expect(text).toMatch(/fiscal_documents_by_status\{status="failed_retryable"\} 1/);
      expect(text).toMatch(/fiscal_documents_by_status\{status="failed_terminal"\} 0/);
    });
  });

  // `retrying` is what `failed` used to count (pending rows over a retry threshold). Since the
  // worker never gives up on a transient failure, those rows are not failed — `failed` now
  // means dead-lettered (see outbox-worker.test.ts for that half).
  describe('getOutboxStatus: retrying count', () => {
    it('excludes rows that were retried many times but eventually DELIVERED', () => {
      // Failed 5 times, then succeeded on the 6th attempt: processed_at is set but
      // retry_count stays 5 forever. It must NOT be reported as retrying.
      insertOutboxRow(db, {
        id: 'delivered-after-retries',
        retryCount: 5,
        processedAt: new Date().toISOString(),
      });
      // Still stuck: pending AND over the threshold -- this one IS retrying.
      insertOutboxRow(db, { id: 'stuck', retryCount: 5, processedAt: null });
      // Pending but still under the threshold -- not counted yet.
      insertOutboxRow(db, { id: 'young', retryCount: 1, processedAt: null });

      const status = getOutboxStatus(db);

      expect(status.retrying).toBe(1);
      expect(status.failed).toBe(0);
      expect(status.pending).toBe(2);
    });

    it('reports zero retrying once every over-threshold row has been delivered', () => {
      insertOutboxRow(db, { retryCount: 9, processedAt: new Date().toISOString() });
      insertOutboxRow(db, { retryCount: 7, processedAt: new Date().toISOString() });

      expect(getOutboxStatus(db).retrying).toBe(0);
    });
  });

  describe('outbox_stuck_count gauge', () => {
    it('exports heads that have been retrying past the stuck threshold', async () => {
      insertOutboxRow(db, { id: 'stuck-head', retryCount: 50 });
      insertOutboxRow(db, { id: 'healthy', retryCount: 0 });

      const text = await new MetricsService(db).getMetricsText();

      expect(text).toMatch(/^outbox_stuck_count 1$/m);
    });
  });

  describe('outbox_failed_count gauge', () => {
    it('exports dead-lettered rows, and only undelivered ones', async () => {
      insertOutboxRow(db, { id: 'dead' });
      insertOutboxRow(db, {
        id: 'dead-then-requeued-and-delivered',
        processedAt: new Date().toISOString(),
      });
      insertOutboxRow(db, { id: 'retrying', retryCount: 12 });
      db.prepare(
        "UPDATE outbox SET dead_lettered_at = datetime('now') WHERE id IN ('dead', 'dead-then-requeued-and-delivered')"
      ).run();

      const text = await new MetricsService(db).getMetricsText();

      expect(text).toMatch(/^outbox_failed_count 1$/m);
    });
  });

  describe('getOutboxStatus: oldest-pending age is parsed as UTC', () => {
    const originalTz = process.env.TZ;

    afterEach(() => {
      process.env.TZ = originalTz;
    });

    it('parses the space-separated SQLite datetime() form as UTC, not local time', () => {
      // ECMA-262 parses 'YYYY-MM-DD HH:MM:SS' (no T, no Z) as LOCAL time. SQLite writes it
      // as UTC. Assert the helper resolves it to the UTC instant in any process timezone.
      const expected = Date.UTC(2026, 7, 22, 12, 0, 0);
      for (const tz of ['Asia/Tokyo', 'America/New_York', 'UTC']) {
        process.env.TZ = tz;
        expect(parseSqliteUtcMs('2026-08-22 12:00:00')).toBe(expected);
      }
    });

    it('still honours values that already carry an explicit UTC offset', () => {
      process.env.TZ = 'Asia/Tokyo';
      expect(parseSqliteUtcMs('2026-08-22T12:00:00.000Z')).toBe(Date.UTC(2026, 7, 22, 12, 0, 0));
    });

    it('computes a near-zero age for a row SQLite just wrote, whatever the process timezone', () => {
      // created_at comes from the column DEFAULT (datetime('now')) -- the real production path.
      db.prepare(
        `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
         VALUES ('tz-row', 'test_aggregate', 'agg-1', 'test.created', '{}')`
      ).run();

      for (const tz of ['Asia/Tokyo', 'America/New_York', 'UTC']) {
        process.env.TZ = tz;
        const status = getOutboxStatus(db);
        // Old (local-time) parse would be off by the UTC offset: +9h clamps to 0 and hides a
        // real outage, -4h reports ~14400s and fires a false staleness alert.
        expect(status.oldestPendingAgeSeconds).toBeLessThan(60);
        expect(status.oldestPendingAgeSeconds).toBeGreaterThanOrEqual(0);
      }
    });

    it('reports a genuinely stale UTC-stored row with the correct age', () => {
      db.prepare(
        `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload, created_at)
         VALUES ('stale-row', 'test_aggregate', 'agg-1', 'test.created', '{}', datetime('now', '-2 hours'))`
      ).run();

      for (const tz of ['Asia/Tokyo', 'America/New_York']) {
        process.env.TZ = tz;
        const age = getOutboxStatus(db).oldestPendingAgeSeconds;
        expect(age).toBeGreaterThan(7100);
        expect(age).toBeLessThan(7300);
      }
    });
  });

  describe('getMetricsText', () => {
    it('returns valid Prometheus text-exposition output including default process metrics', async () => {
      const metrics = new MetricsService(db);
      const text = await metrics.getMetricsText();

      expect(text).toContain('# HELP outbox_pending_count');
      expect(text).toContain('# TYPE outbox_pending_count gauge');
      expect(text).toContain('# HELP print_jobs_by_status');
      expect(text).toContain('# HELP fiscal_documents_by_status');
      // Node default metrics (collectDefaultMetrics) sanity check.
      expect(text).toMatch(/process_cpu_user_seconds_total/);
    });

    it('contentType matches the registry content type used for the HTTP response header', () => {
      const metrics = new MetricsService(db);
      expect(metrics.contentType).toContain('text/plain');
    });

    it('refreshes on every call, reflecting DB state changes between scrapes', async () => {
      const metrics = new MetricsService(db);
      const before = await metrics.getMetricsText();
      expect(before).toMatch(/print_jobs_by_status\{status="queued"\} 0/);

      insertPrintJob(db, 'queued', '1');

      const after = await metrics.getMetricsText();
      expect(after).toMatch(/print_jobs_by_status\{status="queued"\} 1/);
    });
  });
});
