import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { MetricsService } from './metrics.service.js';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

function insertOutboxRow(
  db: Database.Database,
  overrides: Partial<{ id: string; processedAt: string | null; createdAt: string; retryCount: number }> = {},
) {
  const id = overrides.id ?? `evt-${Math.random().toString(36).slice(2)}`;
  db.prepare(
    `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload, created_at, processed_at, retry_count)
     VALUES (?, 'test_aggregate', 'agg-1', 'test.created', '{}', ?, ?, ?)`,
  ).run(id, overrides.createdAt ?? new Date().toISOString(), overrides.processedAt ?? null, overrides.retryCount ?? 0);
  return id;
}

function insertPrintJob(db: Database.Database, status: string, idSuffix: string) {
  db.prepare(
    `INSERT INTO print_jobs (id, document_type, document_id, printer_id, payload, payload_hash, status)
     VALUES (?, 'internal_receipt', ?, 'printer-1', 'cGF5bG9hZA==', 'hash', ?)`,
  ).run(`job-${idSuffix}`, `doc-${idSuffix}`, status);
}

function insertFiscalDocument(db: Database.Database, status: string, idSuffix: string) {
  db.prepare(
    `INSERT INTO fiscal_documents (id, order_id, invoice_type, transaction_type, total_amount_minor, status)
     VALUES (?, ?, 'Normal', 'Sale', 1000, ?)`,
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
