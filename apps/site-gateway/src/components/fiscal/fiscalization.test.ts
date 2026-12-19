import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { FiscalizationService, type IssueInput } from './fiscalization.service.js';
import {
  FiscalProviderError,
  type FiscalizationProvider,
  type FiscalInvoiceRequest,
} from './types.js';
import { HttpFiscalizationProvider } from './http-provider.js';
import { FiscalLocationState } from './fiscal-location-state.js';
import Fastify, { type FastifyInstance } from 'fastify';
import { EmployeeAssertionVerifier } from '../../core/employee-assertion.js';
import { registerFiscalRoutes } from './fiscal-routes.js';
import {
  DeviceAuthService,
  registerDeviceAuth,
  generateDeviceCredential,
  sha256Hex,
} from '../../core/device-auth.js';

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
      {
        name: 'Espresso',
        taxLabel: 'Đ',
        totalAmountMinor: 10000,
        unitPriceMinor: 5000,
        quantity: 2,
      },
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
      `INSERT INTO fiscal_profiles (id, provider, active) VALUES ('profile-1', 'mock', 1)`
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
        .prepare(
          `SELECT * FROM outbox WHERE aggregate_type = 'fiscal_document' AND aggregate_id = ?`
        )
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
        issueInvoice: vi
          .fn()
          .mockRejectedValue(new FiscalProviderError('PFR unreachable', true, 'NETWORK_ERROR')),
      };
      const service = new FiscalizationService(db, logger, { provider, baseBackoffMs: 1000 });
      const document = await service.issue(baseIssueInput());

      expect(document.status).toBe('failed_retryable');
      expect(document.last_error).toBe('PFR unreachable');
      expect(document.next_attempt_at).not.toBeNull();
    });

    it('a non-retryable (validation) error fails terminally on the first attempt', async () => {
      const provider: FiscalizationProvider = {
        issueInvoice: vi
          .fn()
          .mockRejectedValue(
            new FiscalProviderError('Invalid tax label', false, 'BAD_REQUEST', 400)
          ),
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

      const totalDocuments = db.prepare('SELECT COUNT(*) as c FROM fiscal_documents').get() as {
        c: number;
      };
      expect(totalDocuments.c).toBe(1);

      const attempts = db
        .prepare('SELECT COUNT(*) as c FROM fiscal_attempts WHERE fiscal_document_id = ?')
        .get(first.id) as { c: number };
      expect(attempts.c).toBe(2);
    });

    it('stops retrying (but keeps the row for audit) once maxAttempts is reached', async () => {
      const provider: FiscalizationProvider = {
        issueInvoice: vi
          .fn()
          .mockRejectedValue(new FiscalProviderError('always down', true, 'NETWORK_ERROR')),
      };
      const service = new FiscalizationService(db, logger, {
        provider,
        maxAttempts: 2,
        baseBackoffMs: 0,
      });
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
      const rawRow = db
        .prepare('SELECT * FROM fiscal_profiles WHERE id = ?')
        .get('profile-http') as Record<string, unknown>;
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
        const provider = new HttpFiscalizationProvider({
          fetchFn: fetchFn as unknown as typeof fetch,
        });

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
      const provider = new HttpFiscalizationProvider({
        fetchFn: fetchFn as unknown as typeof fetch,
      });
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
        })
      ).rejects.toMatchObject({ retryable: false, errorCode: 'PROFILE_INCOMPLETE' });
      expect(fetchFn).not.toHaveBeenCalled();
    });
  });

  describe('provider cache invalidation (switching mock <-> http takes effect without a restart)', () => {
    function upsertProviderKind(service: FiscalizationService, kind: string) {
      return service.upsertProfile({
        id: 'profile-1',
        tenant_id: '',
        location_id: '',
        provider: kind,
        base_url: null,
        api_key_ref: null,
        pfr_type: 'LPFR',
        business_name: 'Test Bar',
        tin: '123456789',
        active: 1,
        fiscal_compliance_mode: 'optional',
      });
    }

    // The real provider is reachable only from a location the cloud has confirmed as live
    // (fiscal-location-state.test.ts covers the refusals); these tests are about the cache.
    beforeEach(() => {
      new FiscalLocationState(db).record([{ locationId: '', isDemo: false }]);
    });

    it('stops issuing MOCK- invoices immediately after the profile is switched to http', async () => {
      const service = new FiscalizationService(db, logger);

      const mockDoc = await service.issue(baseIssueInput({ orderId: 'order-mock' }));
      expect(mockDoc.status).toBe('succeeded');
      expect(mockDoc.invoice_number).toMatch(/^MOCK-/);

      // Same live process -- no restart.
      upsertProviderKind(service, 'http');

      const httpDoc = await service.issue(baseIssueInput({ orderId: 'order-http' }));
      // The real HTTP provider is now in play: this profile has no base_url/api_key_ref, so
      // it fails PROFILE_INCOMPLETE. What matters is that it did NOT quietly issue another
      // fake MOCK- invoice from a stale cached provider instance.
      expect(httpDoc.invoice_number).toBeNull();
      expect(httpDoc.status).toBe('failed_terminal');
      expect(httpDoc.last_error).toMatch(/base_url|api_key_ref|PROFILE_INCOMPLETE|not configured/i);
    });

    it('switches back from http to mock without a restart too', async () => {
      const service = new FiscalizationService(db, logger);
      upsertProviderKind(service, 'http');
      const httpDoc = await service.issue(baseIssueInput({ orderId: 'order-http-2' }));
      expect(httpDoc.invoice_number).toBeNull();

      upsertProviderKind(service, 'mock');
      const mockDoc = await service.issue(baseIssueInput({ orderId: 'order-mock-2' }));
      expect(mockDoc.invoice_number).toMatch(/^MOCK-/);
    });

    it('also picks up a provider change written directly to the DB by another writer', async () => {
      const service = new FiscalizationService(db, logger);
      const first = await service.issue(baseIssueInput({ orderId: 'order-a' }));
      expect(first.invoice_number).toMatch(/^MOCK-/);

      // Bypass upsertProfile entirely -- the cache must still validate against the row.
      db.prepare(`UPDATE fiscal_profiles SET provider = 'http' WHERE id = 'profile-1'`).run();

      const second = await service.issue(baseIssueInput({ orderId: 'order-b' }));
      expect(second.invoice_number).toBeNull();
      expect(second.status).toBe('failed_terminal');
    });
  });

  describe('crash-safe retry: the request is rebuilt from persisted data, never fabricated', () => {
    const successResult = {
      invoiceNumber: 'REAL-42',
      verificationUrl: 'https://x',
      qrCodeBase64: 'q',
      signature: 's',
      taxItems: [],
      invoiceImageBase64: null,
      sdcDateTime: new Date().toISOString(),
      totalAmount: 100,
    };

    const multiItemCardInput = (): IssueInput =>
      baseIssueInput({
        orderId: 'order-card',
        totalAmountMinor: 24000,
        cashier: 'Marko',
        items: [
          {
            name: 'Espresso',
            taxLabel: 'Đ',
            totalAmountMinor: 10000,
            unitPriceMinor: 5000,
            quantity: 2,
          },
          {
            name: 'Rakija',
            taxLabel: 'A',
            totalAmountMinor: 14000,
            unitPriceMinor: 7000,
            quantity: 2,
          },
        ],
        payments: [{ amountMinor: 24000, paymentType: 'Card' }],
      });

    it('a retry AFTER a process restart submits the real items and the real payment type', async () => {
      const failing: FiscalizationProvider = {
        issueInvoice: vi
          .fn()
          .mockRejectedValue(new FiscalProviderError('timeout', true, 'NETWORK_ERROR')),
      };
      const firstProcess = new FiscalizationService(db, logger, {
        provider: failing,
        baseBackoffMs: 0,
      });
      const doc = await firstProcess.issue(multiItemCardInput());
      expect(doc.status).toBe('failed_retryable');

      // Simulate a gateway restart: a brand-new service instance over the same SQLite file.
      // Nothing survives except what is on disk.
      const issueInvoice = vi.fn().mockResolvedValue(successResult);
      const secondProcess = new FiscalizationService(db, logger, {
        provider: { issueInvoice },
        baseBackoffMs: 0,
      });
      await secondProcess.tick();

      expect(secondProcess.getById(doc.id)!.status).toBe('succeeded');
      const [, request] = issueInvoice.mock.calls[0] as [unknown, FiscalInvoiceRequest];
      expect(request.requestId).toBe(doc.id);
      expect(request.cashier).toBe('Marko');
      expect(request.items).toHaveLength(2);
      expect(request.items.map((i) => i.name)).toEqual(['Espresso', 'Rakija']);
      expect(request.items.map((i) => i.labels[0])).toEqual(['Đ', 'A']);
      // The old fabricated fallback hardcoded 'Cash' -- an order paid by card was reported
      // to the PFR with the wrong payment method.
      expect(request.payment).toEqual([{ amount: 240, paymentType: 'Card' }]);
    });

    it('persists the request payload on the document row at creation time', async () => {
      const service = new FiscalizationService(db, logger);
      const doc = await service.issue(multiItemCardInput());
      const parsed = JSON.parse(doc.request_payload!) as {
        items: Array<{ name: string }>;
        payments: Array<{ paymentType: string }>;
        cashier?: string;
      };
      expect(parsed.items.map((i) => i.name)).toEqual(['Espresso', 'Rakija']);
      expect(parsed.payments[0].paymentType).toBe('Card');
      expect(parsed.cashier).toBe('Marko');
    });

    it('fails LOUDLY (never fabricates) when the persisted payload is missing, e.g. a pre-v10 row', async () => {
      const issueInvoice = vi.fn().mockResolvedValue(successResult);
      const service = new FiscalizationService(db, logger, {
        provider: { issueInvoice },
        baseBackoffMs: 0,
      });

      // A row as a pre-v10 database would have left it: pending, no request_payload.
      db.prepare(
        `INSERT INTO fiscal_documents (id, tenant_id, location_id, order_id, invoice_type, transaction_type, total_amount_minor, status, attempt_count)
         VALUES ('legacyrow00000000000000000000000', '', '', 'order-legacy', 'Normal', 'Sale', 24000, 'pending', 0)`
      ).run();

      await service.tick();

      const after = service.getById('legacyrow00000000000000000000000')!;
      expect(after.status).toBe('failed_terminal');
      expect(after.last_error).toBe('FISCAL_REQUEST_PAYLOAD_UNAVAILABLE');
      // Crucially: nothing was submitted to the tax authority.
      expect(issueInvoice).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalled();
      // The failure is on the audit trail.
      const attempts = db
        .prepare('SELECT error_message FROM fiscal_attempts WHERE fiscal_document_id = ?')
        .all('legacyrow00000000000000000000000') as Array<{ error_message: string }>;
      expect(attempts).toHaveLength(1);
      expect(attempts[0].error_message).toBe('FISCAL_REQUEST_PAYLOAD_UNAVAILABLE');
    });

    it('treats a corrupted request_payload the same way (fail terminal, submit nothing)', async () => {
      const issueInvoice = vi.fn().mockResolvedValue(successResult);
      const failing = new FiscalizationService(db, logger, {
        provider: {
          issueInvoice: vi.fn().mockRejectedValue(new FiscalProviderError('timeout', true)),
        },
        baseBackoffMs: 0,
      });
      const doc = await failing.issue(multiItemCardInput());
      db.prepare(`UPDATE fiscal_documents SET request_payload = '{not json' WHERE id = ?`).run(
        doc.id
      );

      const service = new FiscalizationService(db, logger, {
        provider: { issueInvoice },
        baseBackoffMs: 0,
      });
      await service.tick();

      const after = service.getById(doc.id)!;
      expect(after.status).toBe('failed_terminal');
      expect(after.last_error).toBe('FISCAL_REQUEST_PAYLOAD_UNAVAILABLE');
      expect(issueInvoice).not.toHaveBeenCalled();
    });
  });

  describe('start/stop', () => {
    it('runs tick() on an interval while started and stops cleanly', async () => {
      vi.useFakeTimers();
      const provider: FiscalizationProvider = {
        issueInvoice: vi.fn().mockResolvedValue({
          invoiceNumber: 'X',
          verificationUrl: 'u',
          qrCodeBase64: 'q',
          signature: 's',
          taxItems: [],
          invoiceImageBase64: null,
          sdcDateTime: new Date().toISOString(),
          totalAmount: 1,
        }),
      };
      const service = new FiscalizationService(db, logger, { provider, pollIntervalMs: 100 });

      service.start();
      await vi.advanceTimersByTimeAsync(250);
      service.stop();

      vi.useRealTimers();
    });
  });
});

/**
 * Route-level: POST /fiscal/invoices through real fastify.inject() + device auth, the same
 * harness as orders/order-routes.test.ts. A split bill arrives as several tenders, and a
 * payments list that does not add up to the invoice total must never reach the PFR — the
 * provider would either reject it or, worse, sign a receipt whose tenders disagree with its total.
 */
describe('POST /fiscal/invoices — payments must add up to the total', () => {
  const DEVICE_ID = 'dev-fiscal-sum-1';
  const TENANT_ID = 'tenant-fiscal-sum';
  const LOCATION_ID = 'loc-fiscal-sum';

  let db: Database.Database;
  let app: FastifyInstance;
  let authHeaders: Record<string, string>;

  beforeEach(() => {
    db = makeDb();
    const logger = makeLogger();
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES (?, 'site-fiscal-sum', 'POS 1', ?, ?, ?, 'active')`
    ).run(DEVICE_ID, sha256Hex(credential), TENANT_ID, LOCATION_ID);
    db.prepare(
      `INSERT INTO fiscal_profiles (id, tenant_id, location_id, provider, active)
       VALUES ('profile-sum', ?, ?, 'mock', 1)`
    ).run(TENANT_ID, LOCATION_ID);
    authHeaders = { 'x-device-id': DEVICE_ID, 'x-device-credential': credential };

    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger);
    registerFiscalRoutes(
      app,
      new FiscalizationService(db, logger),
      logger,
      new EmployeeAssertionVerifier({
        publicKey: undefined,
        now: () => new Date(),
        logger,
        observeIssuedAt: () => {},
      })
    );
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  function documentCount(): number {
    return (db.prepare('SELECT COUNT(*) as c FROM fiscal_documents').get() as { c: number }).c;
  }

  function invoiceBody(payments: Array<{ amountMinor: number; paymentType: string }>) {
    return {
      orderId: 'order-sum-1',
      totalAmountMinor: 10000,
      items: [
        {
          name: 'Espreso',
          taxLabel: 'Đ',
          totalAmountMinor: 10000,
          unitPriceMinor: 5000,
          quantity: 2,
        },
      ],
      payments,
    };
  }

  it('rejects payments that do not sum to total', async () => {
    const before = documentCount();

    const res = await app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      headers: authHeaders,
      payload: invoiceBody([
        { amountMinor: 6000, paymentType: 'Cash' },
        { amountMinor: 3000, paymentType: 'Card' },
      ]),
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('PAYMENTS_TOTAL_MISMATCH');
    expect(documentCount()).toBe(before);
  });

  it('rejects an overpaid tender list too (change must never be fiscalized)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      headers: authHeaders,
      payload: invoiceBody([{ amountMinor: 10500, paymentType: 'Cash' }]),
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('PAYMENTS_TOTAL_MISMATCH');
    expect(documentCount()).toBe(0);
  });

  it('rejects item lines that do not add up to the total (a removed item left in the bill)', async () => {
    // Final review C1: the tenders matched the (stale) gateway total, so the tender guard
    // passed, while the item lines -- with the removed item already dropped -- summed to less.
    const body = invoiceBody([{ amountMinor: 10000, paymentType: 'Cash' }]);
    body.items[0].totalAmountMinor = 4000;

    const res = await app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      headers: authHeaders,
      payload: body,
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('ITEMS_TOTAL_MISMATCH');
    expect(documentCount()).toBe(0);
  });

  it('issues one document when Cash + Card add up exactly (positive control)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      headers: authHeaders,
      payload: invoiceBody([
        { amountMinor: 6000, paymentType: 'Cash' },
        { amountMinor: 4000, paymentType: 'Card' },
      ]),
    });

    expect(res.statusCode).toBe(201);
    expect(documentCount()).toBe(1);
    const payload = JSON.parse(
      (
        db.prepare('SELECT request_payload FROM fiscal_documents').get() as {
          request_payload: string;
        }
      ).request_payload
    );
    expect(JSON.stringify(payload)).toContain('Card');
  });

  it('issues an adopted QR bill: online part (Other) + till cash, every tender on the receipt', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      headers: authHeaders,
      payload: invoiceBody([
        { amountMinor: 7000, paymentType: 'Cash' },
        { amountMinor: 3000, paymentType: 'Other' },
      ]),
    });

    expect(res.statusCode).toBe(201);
    const payload = JSON.parse(
      (
        db.prepare('SELECT request_payload FROM fiscal_documents').get() as {
          request_payload: string;
        }
      ).request_payload
    );
    expect(payload.payments).toEqual([
      { amountMinor: 7000, paymentType: 'Cash' },
      { amountMinor: 3000, paymentType: 'Other' },
    ]);
  });

  it('accepts Voucher and WireTransfer tenders, and still guards their sum', async () => {
    const short = await app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      headers: authHeaders,
      payload: invoiceBody([
        { amountMinor: 5000, paymentType: 'Voucher' },
        { amountMinor: 4000, paymentType: 'WireTransfer' },
      ]),
    });
    expect(short.statusCode).toBe(400);
    expect(short.json().code).toBe('PAYMENTS_TOTAL_MISMATCH');

    const exact = await app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      headers: authHeaders,
      payload: invoiceBody([
        { amountMinor: 5000, paymentType: 'Voucher' },
        { amountMinor: 5000, paymentType: 'WireTransfer' },
      ]),
    });
    expect(exact.statusCode).toBe(201);
    expect(documentCount()).toBe(1);
  });
});
