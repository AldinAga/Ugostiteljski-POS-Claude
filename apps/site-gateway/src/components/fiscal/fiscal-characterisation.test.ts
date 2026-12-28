/**
 * Characterisation of the fiscalization wire format, stored payloads, response mapping, retry
 * schedule and route validation, replayed from __vectors__/pfr-v1.json.
 *
 * The vectors were recorded once from this (pre-extraction) code and are literal data: no
 * expected value is computed here. The same file is later replayed by @platform/fiscal-rs, so
 * if a vector disagrees with this code, fix the vector -- never regenerate it from the package.
 */

import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import {
  DeviceAuthService,
  registerDeviceAuth,
  generateDeviceCredential,
  sha256Hex,
} from '../../core/device-auth.js';
import { FiscalizationService, type IssueInput } from './fiscalization.service.js';
import { EmployeeAssertionVerifier } from '../../core/employee-assertion.js';
import { registerFiscalRoutes } from './fiscal-routes.js';
import { HttpFiscalizationProvider, type FetchLike } from './http-provider.js';
import { MockFiscalizationProvider } from './mock-provider.js';
import {
  FiscalProviderError,
  type FiscalInvoiceRequest,
  type FiscalInvoiceResult,
  type FiscalizationProvider,
  type FiscalProfileRow,
  type InvoiceType,
  type TransactionType,
} from './types.js';

type RetryPolicy = { maxAttempts: number; baseBackoffMs: number; maxBackoffMs: number };

type PfrVectorsV1 = {
  version: 1;
  endpoint: { baseUrl: string; apiKey: string; envVarName: string };
  amounts: { name: string; minor: number; decimal: number }[];
  requests: {
    name: string;
    header: {
      requestId: string;
      invoiceType: InvoiceType;
      transactionType: TransactionType;
      referentDocumentNumber: string | null;
    };
    payload: Pick<IssueInput, 'items' | 'payments' | 'cashier' | 'referentDocumentDT'>;
    storedPayload: string;
    request: FiscalInvoiceRequest;
    http: { method: 'POST'; url: string; headers: Record<string, string>; body: string };
  }[];
  responses: {
    name: string;
    status: number;
    body: string | null;
    expected:
      | { result: FiscalInvoiceResult }
      | {
          error: {
            retryable: boolean;
            errorCode: unknown;
            httpStatus: number | null;
            message: string;
          };
        };
  }[];
  storedPayloads: { name: string; raw: string | null; usable: boolean }[];
  retry: {
    name: string;
    policy: RetryPolicy;
    steps: {
      retryable: boolean;
      expected: { terminal: true } | { terminal: false; delayMs: number };
    }[];
  }[];
  validation: {
    name: string;
    input: {
      transactionType?: TransactionType;
      invoiceType?: InvoiceType;
      referentDocumentNumber?: string;
      totalAmountMinor: number;
      items: { totalAmountMinor: number }[];
      payments: { amountMinor: number; paymentType: string }[];
    };
    expected: unknown;
    route: { status: number; body: unknown };
  }[];
  mock: {
    name: string;
    requestId: string;
    request: FiscalInvoiceRequest;
    expected: Omit<FiscalInvoiceResult, 'signature' | 'sdcDateTime'>;
  }[];
};

const vectors: PfrVectorsV1 = JSON.parse(
  readFileSync(new URL('./__vectors__/pfr-v1.json', import.meta.url), 'utf8')
);

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
}

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

const PROFILE_STUB = {
  id: 'profile-vector',
  tenant_id: '',
  location_id: '',
  provider: 'http',
  base_url: vectors.endpoint.baseUrl,
  api_key_ref: vectors.endpoint.envVarName,
  pfr_type: 'LPFR',
  business_name: null,
  tin: null,
  active: 1,
  fiscal_compliance_mode: 'required',
  created_at: '',
  updated_at: '',
} as FiscalProfileRow;

const OK_RESULT: FiscalInvoiceResult = {
  invoiceNumber: 'VECTOR-1',
  verificationUrl: 'https://example.invalid/v',
  qrCodeBase64: 'qr',
  signature: 'sig',
  taxItems: [],
  invoiceImageBase64: null,
  sdcDateTime: '2026-11-02T10:00:00.000+01:00',
  totalAmount: 1,
};

function capturingProvider() {
  const calls: FiscalInvoiceRequest[] = [];
  const provider: FiscalizationProvider = {
    issueInvoice: async (_profile, request) => {
      calls.push(request);
      return OK_RESULT;
    },
  };
  return { provider, calls };
}

function requestInput(v: PfrVectorsV1['requests'][number]): IssueInput {
  return {
    orderId: `order-${v.name}`,
    totalAmountMinor: v.payload.payments.reduce((sum, p) => sum + p.amountMinor, 0),
    items: v.payload.items,
    payments: v.payload.payments,
    cashier: v.payload.cashier,
    referentDocumentDT: v.payload.referentDocumentDT,
    invoiceType: v.header.invoiceType,
    transactionType: v.header.transactionType,
    referentDocumentNumber: v.header.referentDocumentNumber ?? undefined,
  };
}

function insertDocument(
  db: Database.Database,
  id: string,
  requestPayload: string | null,
  extra: { invoiceType?: string; transactionType?: string; referent?: string | null } = {}
): void {
  db.prepare(
    `INSERT INTO fiscal_documents (id, tenant_id, location_id, order_id, invoice_type, transaction_type,
       total_amount_minor, referent_document_number, request_payload, status, attempt_count, next_attempt_at)
     VALUES (?, '', '', ?, ?, ?, 10000, ?, ?, 'failed_retryable', 1, NULL)`
  ).run(
    id,
    `order-${id}`,
    extra.invoiceType ?? 'Normal',
    extra.transactionType ?? 'Sale',
    extra.referent ?? null,
    requestPayload
  );
}

describe('fiscal characterisation vectors (pfr-v1)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeDb();
    db.prepare(
      `INSERT INTO fiscal_profiles (id, provider, active) VALUES ('profile-1', 'mock', 1)`
    ).run();
  });

  afterEach(() => {
    db.close();
  });

  it('the vectors file holds at least the agreed number of cases per section', () => {
    expect(vectors.version).toBe(1);
    expect(vectors.endpoint).toEqual({
      baseUrl: 'http://127.0.0.1:9000',
      apiKey: 'test-key-not-a-secret',
      envVarName: 'FISCAL_VECTOR_API_KEY',
    });
    expect(vectors.amounts.length).toBeGreaterThanOrEqual(9);
    expect(vectors.requests.length).toBeGreaterThanOrEqual(8);
    expect(vectors.responses.length).toBeGreaterThanOrEqual(12);
    expect(vectors.storedPayloads.length).toBeGreaterThanOrEqual(6);
    expect(vectors.retry.length).toBeGreaterThanOrEqual(3);
    expect(vectors.validation.length).toBeGreaterThanOrEqual(7);
    expect(vectors.mock.length).toBeGreaterThanOrEqual(2);

    // The cases the plan names must be present by name, not just counted.
    const names = (list: { name: string }[]) => list.map((c) => c.name);
    expect(names(vectors.requests)).toEqual(
      expect.arrayContaining([
        'normal-sale-cash-single-item',
        'multi-item-card-with-cashier',
        'refund-with-referent-and-dt',
        'copy-with-referent',
        'empty-cashier-is-omitted',
        'fractional-quantity-cyrillic-label-non-ascii-name',
        'advance-sale',
        'training-sale',
      ])
    );
    expect(names(vectors.responses)).toEqual(
      expect.arrayContaining([
        'ok-png-image',
        'ok-html-image-only',
        'ok-no-image',
        'ok-with-journal-dropped',
        'ok-tax-items-missing',
        'no-content-204',
        'non-json-200',
        'non-json-400',
        'non-json-503',
        'error-400-with-messages-and-code',
        'error-400-messages-not-string',
        'error-500-without-code',
        'error-422-numeric-code',
      ])
    );
    expect(vectors.storedPayloads.filter((p) => p.usable).length).toBeGreaterThanOrEqual(1);
    expect(vectors.storedPayloads.filter((p) => !p.usable).length).toBeGreaterThanOrEqual(5);
    expect(vectors.validation.filter((c) => c.expected === null).length).toBeGreaterThanOrEqual(1);
  });

  describe('amounts', () => {
    for (const v of vectors.amounts) {
      it(`amounts: each minor value reaches the provider as the recorded decimal (${v.name})`, async () => {
        const { provider, calls } = capturingProvider();
        const service = new FiscalizationService(db, makeLogger(), { provider });

        await service.issue({
          orderId: `order-amount-${v.name}`,
          totalAmountMinor: v.minor,
          items: [
            {
              name: 'Probe',
              taxLabel: 'Đ',
              totalAmountMinor: v.minor,
              unitPriceMinor: v.minor,
              quantity: 1,
            },
          ],
          payments: [{ amountMinor: v.minor, paymentType: 'Cash' }],
        });

        expect(calls).toHaveLength(1);
        expect(calls[0].items[0].totalAmount).toBe(v.decimal);
        expect(calls[0].items[0].unitPrice).toBe(v.decimal);
        expect(calls[0].payment[0].amount).toBe(v.decimal);
      });
    }
  });

  describe('requests', () => {
    for (const v of vectors.requests) {
      it(`requests: the service builds the recorded PFR request (${v.name})`, async () => {
        const { provider, calls } = capturingProvider();
        const service = new FiscalizationService(db, makeLogger(), { provider });

        const doc = await service.issue(requestInput(v));

        expect(calls).toHaveLength(1);
        expect(calls[0]).toEqual({ ...v.request, requestId: doc.id });
      });

      it(`requests: the service stores the recorded request_payload string (${v.name})`, async () => {
        const { provider } = capturingProvider();
        const service = new FiscalizationService(db, makeLogger(), { provider });

        const doc = await service.issue(requestInput(v));

        expect(doc.request_payload).toBe(v.storedPayload);
      });

      it(`requests: a stored payload written before the upgrade replays to the recorded request (${v.name})`, async () => {
        const { provider, calls } = capturingProvider();
        const service = new FiscalizationService(db, makeLogger(), { provider });
        insertDocument(db, v.header.requestId, v.storedPayload, {
          invoiceType: v.header.invoiceType,
          transactionType: v.header.transactionType,
          referent: v.header.referentDocumentNumber,
        });

        await service.tick();

        expect(calls).toHaveLength(1);
        expect(calls[0]).toEqual(v.request);
        expect(service.getById(v.header.requestId)!.status).toBe('succeeded');
      });
    }
  });

  describe('http', () => {
    beforeEach(() => {
      process.env[vectors.endpoint.envVarName] = vectors.endpoint.apiKey;
    });
    afterEach(() => {
      delete process.env[vectors.endpoint.envVarName];
    });

    for (const v of vectors.requests) {
      it(`http: the provider sends the recorded method, url, headers and body (${v.name})`, async () => {
        const fetchFn = vi.fn(
          async () => new Response(JSON.stringify({ invoiceNumber: 'X' }), { status: 200 })
        );
        const provider = new HttpFiscalizationProvider({
          fetchFn: fetchFn as unknown as FetchLike,
        });

        await provider.issueInvoice(PROFILE_STUB, v.request);

        expect(fetchFn).toHaveBeenCalledTimes(1);
        const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe(v.http.url);
        expect(init.method).toBe(v.http.method);
        expect(init.headers).toEqual(v.http.headers);
        expect(typeof init.body).toBe('string');
        expect(init.body).toBe(v.http.body);
      });
    }
  });

  describe('responses', () => {
    beforeEach(() => {
      process.env[vectors.endpoint.envVarName] = vectors.endpoint.apiKey;
    });
    afterEach(() => {
      delete process.env[vectors.endpoint.envVarName];
    });

    for (const v of vectors.responses) {
      it(`responses: each recorded PFR response maps to the recorded result or error (${v.name})`, async () => {
        const fetchFn = vi.fn(async () => new Response(v.body, { status: v.status }));
        const provider = new HttpFiscalizationProvider({
          fetchFn: fetchFn as unknown as FetchLike,
        });
        const request = vectors.requests[0].request;

        const outcome = await provider.issueInvoice(PROFILE_STUB, request).then(
          (result) => ({ result }),
          (error: unknown) => ({ error })
        );

        if ('result' in v.expected) {
          expect(outcome).toHaveProperty('result');
          // toEqual (not toMatchObject): a leaked `journal` key would fail here.
          expect((outcome as { result: unknown }).result).toEqual(v.expected.result);
        } else {
          expect(outcome).toHaveProperty('error');
          const error = (outcome as { error: unknown }).error;
          expect(error).toBeInstanceOf(FiscalProviderError);
          const e = error as FiscalProviderError;
          expect({
            retryable: e.retryable,
            errorCode: e.errorCode,
            httpStatus: e.httpStatus,
            message: e.message,
          }).toEqual(v.expected.error);
        }
      });
    }
  });

  describe('network', () => {
    beforeEach(() => {
      process.env[vectors.endpoint.envVarName] = vectors.endpoint.apiKey;
    });
    afterEach(() => {
      delete process.env[vectors.endpoint.envVarName];
    });

    it('network: a rejected fetch is NETWORK_ERROR and retryable', async () => {
      const fetchFn = vi.fn(async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:9000');
      });
      const provider = new HttpFiscalizationProvider({ fetchFn: fetchFn as unknown as FetchLike });

      const error = (await provider
        .issueInvoice(PROFILE_STUB, vectors.requests[0].request)
        .catch((e: unknown) => e)) as FiscalProviderError;

      expect(error).toBeInstanceOf(FiscalProviderError);
      expect(error.retryable).toBe(true);
      expect(error.errorCode).toBe('NETWORK_ERROR');
      expect(error.httpStatus).toBeUndefined();
      expect(error.message).toBe('connect ECONNREFUSED 127.0.0.1:9000');
    });

    it('network: a rejection that is not an Error gets the generic message', async () => {
      const fetchFn = vi.fn(async () => {
        throw 'boom';
      });
      const provider = new HttpFiscalizationProvider({ fetchFn: fetchFn as unknown as FetchLike });

      const error = (await provider
        .issueInvoice(PROFILE_STUB, vectors.requests[0].request)
        .catch((e: unknown) => e)) as FiscalProviderError;

      expect(error.retryable).toBe(true);
      expect(error.errorCode).toBe('NETWORK_ERROR');
      expect(error.message).toBe('Unknown fiscal provider network error');
    });

    it('profile: a profile without a resolvable key is terminal PROFILE_INCOMPLETE and never calls fetch', async () => {
      delete process.env[vectors.endpoint.envVarName];
      const fetchFn = vi.fn();
      const provider = new HttpFiscalizationProvider({ fetchFn: fetchFn as unknown as FetchLike });

      const error = (await provider
        .issueInvoice(PROFILE_STUB, vectors.requests[0].request)
        .catch((e: unknown) => e)) as FiscalProviderError;

      expect(error.retryable).toBe(false);
      expect(error.errorCode).toBe('PROFILE_INCOMPLETE');
      expect(fetchFn).not.toHaveBeenCalled();
    });
  });

  describe('storedPayloads', () => {
    for (const v of vectors.storedPayloads) {
      it(`storedPayloads: unusable payloads fail terminally with FISCAL_REQUEST_PAYLOAD_UNAVAILABLE and usable ones are submitted (${v.name})`, async () => {
        const { provider, calls } = capturingProvider();
        const service = new FiscalizationService(db, makeLogger(), { provider });
        const id = 'c0000000000000000000000000000001';
        insertDocument(db, id, v.raw);

        await service.tick();

        const after = service.getById(id)!;
        if (v.usable) {
          expect(calls).toHaveLength(1);
          expect(after.status).toBe('succeeded');
        } else {
          expect(calls).toHaveLength(0);
          expect(after.status).toBe('failed_terminal');
          expect(after.last_error).toBe('FISCAL_REQUEST_PAYLOAD_UNAVAILABLE');
        }
      });
    }
  });

  describe('retry', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-11-02T10:00:00.000Z'));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    for (const v of vectors.retry) {
      it(`retry: the service follows the recorded schedule (${v.name})`, async () => {
        const issueInvoice = vi.fn();
        for (const step of v.steps) {
          issueInvoice.mockRejectedValueOnce(
            new FiscalProviderError('vector failure', step.retryable)
          );
        }
        const service = new FiscalizationService(db, makeLogger(), {
          provider: { issueInvoice },
          // The recorded schedule is the package's burst; the outage tail after it is the gateway's own.
          outageRetries: 0,
          maxAttempts: v.policy.maxAttempts,
          baseBackoffMs: v.policy.baseBackoffMs,
          maxBackoffMs: v.policy.maxBackoffMs,
        });

        let doc = await service.issue({
          orderId: 'order-retry',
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
        });

        for (let i = 0; i < v.steps.length; i++) {
          if (i > 0) {
            vi.setSystemTime(new Date(Date.parse(doc.next_attempt_at!)));
            await service.tick();
            doc = service.getById(doc.id)!;
          }
          const expected = v.steps[i].expected;
          expect(doc.attempt_count).toBe(i + 1);
          if (expected.terminal) {
            expect(doc.status).toBe('failed_terminal');
            expect(doc.next_attempt_at).toBeNull();
            expect(i).toBe(v.steps.length - 1);
          } else {
            expect(doc.status).toBe('failed_retryable');
            expect(Date.parse(doc.next_attempt_at!) - Date.now()).toBe(expected.delayMs);
          }
        }
        expect(issueInvoice).toHaveBeenCalledTimes(v.steps.length);
      });
    }
  });

  describe('validation', () => {
    const DEVICE_ID = 'dev-fiscal-vector-1';
    const TENANT_ID = 'tenant-fiscal-vector';
    const LOCATION_ID = 'loc-fiscal-vector';
    let app: FastifyInstance;
    let authHeaders: Record<string, string>;

    beforeEach(() => {
      const logger = makeLogger();
      const credential = generateDeviceCredential();
      db.prepare(
        `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
         VALUES (?, 'site-fiscal-vector', 'POS 1', ?, ?, ?, 'active')`
      ).run(DEVICE_ID, sha256Hex(credential), TENANT_ID, LOCATION_ID);
      db.prepare(
        `INSERT INTO fiscal_profiles (id, tenant_id, location_id, provider, active)
         VALUES ('profile-vector-route', ?, ?, 'mock', 1)`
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
    });

    function documentCount(): number {
      return (db.prepare('SELECT COUNT(*) as c FROM fiscal_documents').get() as { c: number }).c;
    }

    for (const v of vectors.validation) {
      it(`validation: the route answers each recorded case with the recorded status and body (${v.name})`, async () => {
        const input = v.input;
        const res = await app.inject({
          method: 'POST',
          url: '/fiscal/invoices',
          headers: authHeaders,
          payload: {
            orderId: 'order-validation',
            totalAmountMinor: input.totalAmountMinor,
            items: input.items.map((item, n) => ({
              name: `Item ${n + 1}`,
              taxLabel: 'Đ',
              totalAmountMinor: item.totalAmountMinor,
              unitPriceMinor: item.totalAmountMinor,
              quantity: 1,
            })),
            payments: input.payments,
            ...(input.transactionType !== undefined
              ? { transactionType: input.transactionType }
              : {}),
            ...(input.invoiceType !== undefined ? { invoiceType: input.invoiceType } : {}),
            ...(input.referentDocumentNumber !== undefined
              ? { referentDocumentNumber: input.referentDocumentNumber }
              : {}),
          },
        });

        const refusedByRoute = input.transactionType === 'Refund' || input.invoiceType === 'Copy';
        if (v.route.body === null && refusedByRoute) {
          // Moved after the vectors were recorded: a Refund or Copy from client-supplied amounts is
          // no longer issued here (it needs an employee assertion on /:id/refund and /:id/copy).
          expect(res.statusCode).toBe(409);
          expect(documentCount()).toBe(0);
          return;
        }
        expect(res.statusCode).toBe(v.route.status);
        if (v.route.body === null) {
          // Accepted: the body carries a generated document, so only its outcome is recorded.
          expect(v.expected).toBeNull();
          expect(res.json().document.status).toBe('succeeded');
          expect(documentCount()).toBe(1);
        } else {
          expect(res.json()).toEqual(v.route.body);
          // A refused case never creates a fiscal_documents row (nor an outbox event).
          expect(documentCount()).toBe(0);
        }
      });
    }
  });

  describe('mock', () => {
    for (const v of vectors.mock) {
      it(`mock: the mock provider returns the recorded fields (${v.name})`, async () => {
        const result = await new MockFiscalizationProvider().issueInvoice(PROFILE_STUB, v.request);

        expect(result).toMatchObject(v.expected);
        expect(Object.keys(result).sort()).toEqual(
          [...Object.keys(v.expected), 'signature', 'sdcDateTime'].sort()
        );
        expect(result.signature).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
        );
        expect(Number.isNaN(Date.parse(result.sdcDateTime))).toBe(false);
      });
    }
  });
});
