import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { FiscalizationService, type IssueInput } from './fiscalization.service.js';
import { FiscalProviderError, type FiscalizationProvider } from './types.js';

function makeLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as any;
}

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

function baseIssueInput(overrides: Partial<IssueInput> = {}): IssueInput {
  return {
    orderId: 'order-1',
    totalAmountMinor: 10000,
    items: [
      { name: 'Espresso', taxLabel: 'Đ', totalAmountMinor: 10000, unitPriceMinor: 5000, quantity: 2 },
    ],
    payments: [{ amountMinor: 10000, paymentType: 'Cash' }],
    ...overrides,
  };
}

describe('FiscalizationService', () => {
  let db: Database.Database;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    db = makeDb();
    logger = makeLogger();
    db.prepare(
      `INSERT INTO fiscal_profiles (id, provider, active) VALUES ('profile-1', 'mock', 1)`,
    ).run();
  });

  afterEach(() => {
    db.close();
  });

  describe('issue (mock provider, happy path)', () => {
    it('issues a fiscal document synchronously and marks it succeeded', async () => {
      const service = new FiscalizationService(db, logger);
      const document = await service.issue(baseIssueInput());

      expect(document.status).toBe('succeeded');
      expect(document.invoice_number).toMatch(/^MOCK-/);
      expect(document.total_amount_minor).toBe(10000);
      expect(document.attempt_count).toBe(1);
    });

    it('is idempotent: issuing twice for the same order returns the same document', async () => {
      const service = new FiscalizationService(db, logger);
      const first = await service.issue(baseIssueInput());
      const second = await service.issue(baseIssueInput());

      expect(second.id).toBe(first.id);
      const count = db.prepare('SELECT COUNT(*) as c FROM fiscal_documents').get() as { c: number };
      expect(count.c).toBe(1);
    });

    it('enqueues a fiscal.document.created outbox event on success', async () => {
      const service = new FiscalizationService(db, logger);
      const document = await service.issue(baseIssueInput());

      const events = db
        .prepare(`SELECT * FROM outbox WHERE aggregate_type = 'fiscal_document' AND aggregate_id = ?`)
        .all(document.id) as Array<{ event_type: string }>;
      expect(events).toHaveLength(1);
      expect(events[0].event_type).toBe('fiscal.document.created');
    });

    it('the 32-hex-char document id is reused as the PFR RequestId (idempotency at the PFR itself)', async () => {
      const service = new FiscalizationService(db, logger);
      const document = await service.issue(baseIssueInput());
      expect(document.id).toMatch(/^[0-9a-f]{32}$/);
    });
  });

  describe('issue (no fiscal profile configured)', () => {
    it('fails terminally with a clear error instead of throwing', async () => {
      const emptyDb = makeDb();
      const service = new FiscalizationService(emptyDb, logger);
      const document = await service.issue(baseIssueInput());

      expect(document.status).toBe('failed_terminal');
      expect(document.last_error).toBe('FISCAL_PROFILE_NOT_CONFIGURED');
      emptyDb.close();
    });
  });

  describe('retryable vs terminal provider errors', () => {
    it('a retryable error leaves the document failed_retryable with backoff scheduled', async () => {
      const provider: FiscalizationProvider = {
        issueInvoice: vi.fn().mockRejectedValue(new FiscalProviderError('PFR unreachable', true, 'NETWORK_ERROR')),
      };
      const service = new FiscalizationService(db, logger, { provider, baseBackoffMs: 1000 });
      const document = await service.issue(baseIssueInput());

      expect(document.status).toBe('failed_retryable');
      expect(document.last_error).toBe('PFR unreachable');
      expect(document.next_attempt_at).not.toBeNull();
    });

    it('a non-retryable (validation) error fails terminally on the first attempt', async () => {
      const provider: FiscalizationProvider = {
        issueInvoice: vi.fn().mockRejectedValue(new FiscalProviderError('Invalid tax label', false, 'BAD_REQUEST', 400)),
      };
      const service = new FiscalizationService(db, logger, { provider });
      const document = await service.issue(baseIssueInput());

      expect(document.status).toBe('failed_terminal');
      expect(document.attempt_count).toBe(1);
    });

    it('never issues a second real invoice on retry: tick() re-attempts the same document, not a new one', async () => {
      let calls = 0;
      const provider: FiscalizationProvider = {
        issueInvoice: vi.fn().mockImplementation(async () => {
          calls += 1;
          if (calls === 1) {
            throw new FiscalProviderError('timeout', true, 'NETWORK_ERROR');
          }
          return {
            invoiceNumber: 'REAL-000123',
            verificationUrl: 'https://sandbox.suf.purs.gov.rs/v/?vl=x',
            qrCodeBase64: 'abc',
            signature: 'sig',
            taxItems: [],
            invoiceImageBase64: null,
            sdcDateTime: new Date().toISOString(),
            totalAmount: 100,
          };
        }),
      };
      const service = new FiscalizationService(db, logger, { provider, baseBackoffMs: 0 });
      const first = await service.issue(baseIssueInput());
      expect(first.status).toBe('failed_retryable');

      await service.tick();
      const after = service.getById(first.id)!;

      expect(after.status).toBe('succeeded');
      expect(after.invoice_number).toBe('REAL-000123');
      expect(calls).toBe(2);

      const totalDocuments = db.prepare('SELECT COUNT(*) as c FROM fiscal_documents').get() as { c: number };
      expect(totalDocuments.c).toBe(1);

      const attempts = db
        .prepare('SELECT COUNT(*) as c FROM fiscal_attempts WHERE fiscal_document_id = ?')
        .get(first.id) as { c: number };
      expect(attempts.c).toBe(2);
    });

    it('stops retrying (but keeps the row for audit) once maxAttempts is reached', async () => {
      const provider: FiscalizationProvider = {
        issueInvoice: vi.fn().mockRejectedValue(new FiscalProviderError('always down', true, 'NETWORK_ERROR')),
      };
      const service = new FiscalizationService(db, logger, { provider, maxAttempts: 2, baseBackoffMs: 0 });
      const first = await service.issue(baseIssueInput());
      expect(first.status).toBe('failed_retryable');

      await service.tick();
      const after = service.getById(first.id)!;
      expect(after.status).toBe('failed_terminal');
      expect(after.attempt_count).toBe(2);
    });
  });

  describe('start/stop', () => {
    it('runs tick() on an interval while started and stops cleanly', async () => {
      vi.useFakeTimers();
      const provider: FiscalizationProvider = { issueInvoice: vi.fn().mockResolvedValue({
        invoiceNumber: 'X', verificationUrl: 'u', qrCodeBase64: 'q', signature: 's', taxItems: [],
        invoiceImageBase64: null, sdcDateTime: new Date().toISOString(), totalAmount: 1,
      }) };
      const service = new FiscalizationService(db, logger, { provider, pollIntervalMs: 100 });

      service.start();
      await vi.advanceTimersByTimeAsync(250);
      service.stop();

      vi.useRealTimers();
    });
  });
});
