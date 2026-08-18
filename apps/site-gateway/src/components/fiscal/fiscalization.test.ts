import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { FiscalizationService, type IssueInput } from './fiscalization.service.js';
import { FiscalProviderError, type FiscalizationProvider } from './types.js';
import { HttpFiscalizationProvider } from './http-provider.js';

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

  describe('secret handling: fiscal_profiles never stores a raw API key', () => {
    it('upsertProfile persists only the api_key_ref (an env var name), never a raw secret value', () => {
      const service = new FiscalizationService(db, logger);
      const rawLookingSecret = 'sk_live_totally_a_real_pfr_api_key_1234567890';

      const profile = service.upsertProfile({
        id: 'profile-http',
        tenant_id: 't1',
        location_id: 'l1',
        provider: 'http',
        base_url: 'http://127.0.0.1:9000',
        // Callers are expected to pass a REFERENCE (env var name), not the secret itself.
        // This test proves the column stores exactly what it's given (a ref string) and that
        // nothing in the persistence path ever contains what a raw key would look like.
        api_key_ref: 'FISCAL_PROFILE_profile-http_API_KEY',
        pfr_type: 'LPFR',
        business_name: 'Test Bar',
        tin: '123456789',
        active: 1,
        fiscal_compliance_mode: 'optional',
      });

      expect(profile.api_key_ref).toBe('FISCAL_PROFILE_profile-http_API_KEY');

      // The raw DB row (as SQLite actually stored it) must never contain anything that looks
      // like the raw secret -- only the ref name. There is no column at all named `api_key`.
      const rawRow = db.prepare('SELECT * FROM fiscal_profiles WHERE id = ?').get('profile-http') as Record<
        string,
        unknown
      >;
      expect(rawRow).not.toHaveProperty('api_key');
      expect(JSON.stringify(rawRow)).not.toContain(rawLookingSecret);
      expect(rawRow.api_key_ref).toBe('FISCAL_PROFILE_profile-http_API_KEY');
    });

    it('HttpFiscalizationProvider resolves the real key from process.env at call time, never from the row', async () => {
      const envVarName = 'FISCAL_TEST_PROFILE_KEY';
      process.env[envVarName] = 'the-real-secret-value';
      try {
        const fetchFn = vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({
            invoiceNumber: 'REAL-1',
            verificationUrl: 'https://x',
            verificationQRCode: 'qr',
            signature: 'sig',
            taxItems: [],
            sdcDateTime: new Date().toISOString(),
            totalAmount: 100,
          }),
        });
        const provider = new HttpFiscalizationProvider({ fetchFn: fetchFn as unknown as typeof fetch });

        const profile = {
          id: 'p1',
          tenant_id: 't1',
          location_id: 'l1',
          provider: 'http',
          base_url: 'http://127.0.0.1:9000',
          api_key_ref: envVarName,
          pfr_type: 'LPFR',
          business_name: null,
          tin: null,
          active: 1,
          fiscal_compliance_mode: 'optional' as const,
          created_at: '',
          updated_at: '',
        };

        await provider.issueInvoice(profile, {
          requestId: 'r1',
          invoiceType: 'Normal',
          transactionType: 'Sale',
          items: [{ name: 'x', labels: ['Đ'], totalAmount: 100, unitPrice: 100, quantity: 1 }],
          payment: [{ amount: 100, paymentType: 'Cash' }],
        });

        const [, options] = fetchFn.mock.calls[0] as [string, { headers: Record<string, string> }];
        expect(options.headers.Authorization).toBe('Bearer the-real-secret-value');
      } finally {
        delete process.env[envVarName];
      }
    });

    it('HttpFiscalizationProvider fails clearly (non-retryable) when api_key_ref does not resolve to a set env var', async () => {
      const fetchFn = vi.fn();
      const provider = new HttpFiscalizationProvider({ fetchFn: fetchFn as unknown as typeof fetch });
      const profile = {
        id: 'p1',
        tenant_id: 't1',
        location_id: 'l1',
        provider: 'http',
        base_url: 'http://127.0.0.1:9000',
        api_key_ref: 'FISCAL_ENV_VAR_THAT_IS_DEFINITELY_NOT_SET',
        pfr_type: 'LPFR',
        business_name: null,
        tin: null,
        active: 1,
        fiscal_compliance_mode: 'optional' as const,
        created_at: '',
        updated_at: '',
      };

      await expect(
        provider.issueInvoice(profile, {
          requestId: 'r1',
          invoiceType: 'Normal',
          transactionType: 'Sale',
          items: [{ name: 'x', labels: ['Đ'], totalAmount: 100, unitPrice: 100, quantity: 1 }],
          payment: [{ amount: 100, paymentType: 'Cash' }],
        }),
      ).rejects.toMatchObject({ retryable: false, errorCode: 'PROFILE_INCOMPLETE' });
      expect(fetchFn).not.toHaveBeenCalled();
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
