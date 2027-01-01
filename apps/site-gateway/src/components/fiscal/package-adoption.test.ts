/**
 * Pins the seams between the POS fiscal shims and @platform/fiscal-rs: the shared vector file,
 * the terminal-on-4xx path through the real package provider, and the call-time key lookup that
 * only the POS shim owns (the package never reads process.env).
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { FiscalizationService, type IssueInput } from './fiscalization.service.js';
import { DEFAULT_COMPLIANCE_MODE, DEFAULT_RETRY_POLICY } from '@platform/fiscal-rs';
import { HttpFiscalizationProvider } from './http-provider.js';
import { FiscalLocationState } from './fiscal-location-state.js';
import { FiscalProviderError, type FiscalInvoiceRequest, type FiscalProfileRow } from './types.js';

// Same SHA-256 the package pins in its own repo (recorded once from the pre-extraction code).
const VECTORS_SHA256 = '58a2710c2fdde21af764d07bf2cf2495315dafbfbad5e9658279f07b93fe6650';

const ENV_VAR = 'FISCAL_ADOPTION_TEST_KEY';

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
}

function httpProfile(overrides: Partial<FiscalProfileRow> = {}): FiscalProfileRow {
  return {
    id: 'p1',
    tenant_id: '',
    location_id: '',
    provider: 'http',
    base_url: 'http://127.0.0.1:9000',
    api_key_ref: ENV_VAR,
    pfr_type: 'LPFR',
    business_name: null,
    tin: null,
    active: 1,
    fiscal_compliance_mode: 'optional',
    created_at: '',
    updated_at: '',
    ...overrides,
  };
}

const request: FiscalInvoiceRequest = {
  requestId: 'r1',
  invoiceType: 'Normal',
  transactionType: 'Sale',
  items: [{ name: 'x', labels: ['Đ'], totalAmount: 100, unitPrice: 100, quantity: 1 }],
  payment: [{ amount: 100, paymentType: 'Cash' }],
};

function okResponse(): Response {
  return new Response(
    JSON.stringify({
      invoiceNumber: 'REAL-1',
      verificationUrl: 'https://x',
      verificationQRCode: 'qr',
      signature: 'sig',
      taxItems: [],
      sdcDateTime: '2026-01-01T00:00:00Z',
      totalAmount: 100,
    }),
    { status: 200 }
  );
}

describe('package adoption', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    // These tests are about the real package provider, which is reachable only from a gateway the
    // cloud has confirmed live (fiscal-location-state.test.ts covers every other case).
    new FiscalLocationState(db).record(false);
  });

  afterEach(() => {
    db.close();
    delete process.env[ENV_VAR];
  });

  it('the vendored vectors equal the published package vectors', () => {
    const require = createRequire(import.meta.url);
    const packagePath = require.resolve('@platform/fiscal-rs/vectors/pfr-v1.json');
    const vendored = readFileSync(new URL('./__vectors__/pfr-v1.json', import.meta.url));
    const published = readFileSync(packagePath);

    expect(JSON.parse(vendored.toString('utf8'))).toEqual(JSON.parse(published.toString('utf8')));
    expect(createHash('sha256').update(vendored).digest('hex')).toBe(VECTORS_SHA256);
    expect(createHash('sha256').update(published).digest('hex')).toBe(VECTORS_SHA256);
  });

  it('a 4xx from the package provider fails terminally on the first attempt', async () => {
    process.env[ENV_VAR] = 'secret-key';
    db.prepare(
      `INSERT INTO fiscal_profiles (id, provider, base_url, api_key_ref, active)
       VALUES ('p-http', 'http', 'http://127.0.0.1:9000', ?, 1)`
    ).run(ENV_VAR);
    const fetchFn = vi
      .fn()
      .mockResolvedValue(new Response('{"messages":"bad","errorCode":"X"}', { status: 400 }));
    const service = new FiscalizationService(db, makeLogger(), {
      provider: new HttpFiscalizationProvider({ fetchFn: fetchFn as unknown as typeof fetch }),
    });
    const input: IssueInput = {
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
    };

    const doc = await service.issue(input);

    expect(doc.status).toBe('failed_terminal');
    expect(doc.attempt_count).toBe(1);
    expect(doc.last_error).toBe('bad');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('the http shim still resolves the key at call time', async () => {
    process.env[ENV_VAR] = 'first-key';
    const fetchFn = vi.fn().mockImplementation(async () => okResponse());
    const provider = new HttpFiscalizationProvider({ fetchFn: fetchFn as unknown as typeof fetch });

    await provider.issueInvoice(httpProfile(), request);
    process.env[ENV_VAR] = 'second-key';
    await provider.issueInvoice(httpProfile(), request);

    const auth = (i: number) =>
      (fetchFn.mock.calls[i] as [string, { headers: Record<string, string> }])[1].headers
        .Authorization;
    expect(auth(0)).toBe('Bearer first-key');
    expect(auth(1)).toBe('Bearer second-key');
  });

  it("the http shim keeps today's exact PROFILE_INCOMPLETE error and sends nothing", async () => {
    const fetchFn = vi.fn();
    const provider = new HttpFiscalizationProvider({ fetchFn: fetchFn as unknown as typeof fetch });

    const error = await provider
      .issueInvoice(
        httpProfile({ api_key_ref: 'FISCAL_ENV_VAR_THAT_IS_DEFINITELY_NOT_SET' }),
        request
      )
      .catch((e: unknown) => e);

    expect(error).toMatchObject({
      name: 'FiscalProviderError',
      message:
        'Fiscal profile is missing base_url, or api_key_ref does not resolve to a set environment variable, for the http provider',
      retryable: false,
      errorCode: 'PROFILE_INCOMPLETE',
    });
    expect((error as { httpStatus?: number }).httpStatus).toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  describe('0.1.1 behaviour', () => {
    const issueInput: IssueInput = {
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
    };

    function httpService(fetchFn: ReturnType<typeof vi.fn>, baseUrl = 'http://127.0.0.1:9000') {
      process.env[ENV_VAR] = 'secret-key';
      db.prepare(
        `INSERT INTO fiscal_profiles (id, provider, base_url, api_key_ref, active)
         VALUES ('p-http', 'http', ?, ?, 1)`
      ).run(baseUrl, ENV_VAR);
      return new FiscalizationService(db, makeLogger(), {
        provider: new HttpFiscalizationProvider({ fetchFn: fetchFn as unknown as typeof fetch }),
      });
    }

    it.each([
      ['{}', 'a 2xx without an invoice number'],
      ['null', 'a 2xx with body null'],
    ])('%s: %s fails terminally on the first attempt, with no invoice recorded', async (body) => {
      const fetchFn = vi.fn().mockResolvedValue(new Response(body, { status: 200 }));
      const service = httpService(fetchFn);

      const doc = await service.issue(issueInput);

      expect(doc.status).toBe('failed_terminal');
      expect(doc.attempt_count).toBe(1);
      expect(doc.invoice_number).toBeNull();
      expect(doc.last_error).toContain('invoice number');
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('a profile base_url with a trailing slash calls /api/invoices once', async () => {
      const fetchFn = vi.fn().mockImplementation(async () => okResponse());
      const service = httpService(fetchFn, 'http://127.0.0.1:9000/');

      const doc = await service.issue(issueInput);

      expect(doc.status).toBe('succeeded');
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(fetchFn.mock.calls[0][0]).toBe('http://127.0.0.1:9000/api/invoices');
    });

    // The usual setting of a real PFR device is a URL with a path. Whatever slashes and spaces are
    // around it, the request goes to <url>/api/invoices with exactly one slash before "api": a
    // package change that doubles it or keeps the spaces would make every fiscal request fail.
    it.each(['http://host:9000/pfr/', 'http://host:9000/pfr', '  http://host:9000/pfr/  '])(
      'a base_url of %j with a path calls .../pfr/api/invoices',
      async (baseUrl) => {
        const fetchFn = vi.fn().mockImplementation(async () => okResponse());
        const service = httpService(fetchFn, baseUrl);

        const doc = await service.issue(issueInput);

        expect(doc.status).toBe('succeeded');
        expect(fetchFn).toHaveBeenCalledTimes(1);
        expect(fetchFn.mock.calls[0][0]).toBe('http://host:9000/pfr/api/invoices');
      }
    );

    // 0.1.2: before it, a base_url of "  " or " // " went out as a request to "  /api/invoices".
    it('a base_url with spaces around it calls the trimmed address once', async () => {
      const fetchFn = vi.fn().mockImplementation(async () => okResponse());
      const service = httpService(fetchFn, '  http://127.0.0.1:9000/  ');

      const doc = await service.issue(issueInput);

      expect(doc.status).toBe('succeeded');
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(fetchFn.mock.calls[0][0]).toBe('http://127.0.0.1:9000/api/invoices');
    });

    it.each(['/', '  ', ' // '])(
      'a base_url of %j has no address: fails terminally, with a clear reason and no request',
      async (baseUrl) => {
        const fetchFn = vi.fn();
        const service = httpService(fetchFn, baseUrl);

        const doc = await service.issue(issueInput);

        expect(doc.status).toBe('failed_terminal');
        expect(doc.attempt_count).toBe(1);
        expect(doc.last_error).toContain('baseUrl has no address');
        expect(fetchFn).not.toHaveBeenCalled();
      }
    );

    it('an empty base_url keeps the 0.1.1 message and sends nothing', async () => {
      const fetchFn = vi.fn();
      const service = httpService(fetchFn, '');

      const doc = await service.issue(issueInput);

      expect(doc.status).toBe('failed_terminal');
      expect(doc.last_error).toContain('missing base_url');
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('upsertProfile without a mode stores DEFAULT_COMPLIANCE_MODE', () => {
      const service = new FiscalizationService(db, makeLogger());
      const { created_at: _c, updated_at: _u, ...row } = httpProfile({ id: 'p-default' });

      const stored = service.upsertProfile({ ...row, fiscal_compliance_mode: undefined as never });

      expect(stored.fiscal_compliance_mode).toBe(DEFAULT_COMPLIANCE_MODE);
    });

    it('the service retry defaults equal DEFAULT_RETRY_POLICY', async () => {
      const now = 1_800_000_000_000;
      const dateNow = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        db.prepare(
          `INSERT INTO fiscal_profiles (id, provider, active) VALUES ('p-mock', 'mock', 1)`
        ).run();
        const service = new FiscalizationService(db, makeLogger(), {
          provider: {
            issueInvoice: async () => {
              throw new FiscalProviderError('boom', true);
            },
          },
        });

        const doc = await service.issue(issueInput);

        expect(doc.status).toBe('failed_retryable');
        expect(new Date(doc.next_attempt_at as string).getTime() - now).toBe(
          DEFAULT_RETRY_POLICY.baseBackoffMs
        );
      } finally {
        dateNow.mockRestore();
      }
    });

    /**
     * Fails every attempt and drives the worker through each retry by moving the clock to the
     * scheduled next_attempt_at. Returns the backoff the service scheduled after each attempt
     * (null once terminal) so maxAttempts and maxBackoffMs are pinned by behaviour, not by
     * reading the options back. Only Date is faked: tick() reads `new Date()`, which a
     * Date.now spy would not reach.
     */
    async function driveUntilTerminal(options: { maxAttempts?: number }) {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(1_800_000_000_000);
        db.prepare(
          `INSERT INTO fiscal_profiles (id, provider, active) VALUES ('p-mock', 'mock', 1)`
        ).run();
        const service = new FiscalizationService(db, makeLogger(), {
          ...options,
          // These pin the package's burst policy; the gateway's slow outage tail comes after it.
          outageRetries: 0,
          provider: {
            issueInvoice: async () => {
              throw new FiscalProviderError('boom', true);
            },
          },
        });

        let doc = await service.issue(issueInput);
        const delays: (number | null)[] = [];
        // Bounded so a broken terminal condition fails the test instead of hanging it.
        for (let i = 0; i < 50; i++) {
          if (doc.status !== 'failed_retryable') {
            delays.push(null);
            break;
          }
          const due = new Date(doc.next_attempt_at as string).getTime();
          delays.push(due - Date.now());
          vi.setSystemTime(due);
          await service.tick();
          doc = service.getById(doc.id)!;
        }
        return { doc, delays };
      } finally {
        vi.useRealTimers();
      }
    }

    it('with default options a document turns terminal exactly at DEFAULT_RETRY_POLICY.maxAttempts', async () => {
      const { doc, delays } = await driveUntilTerminal({});

      expect(doc.status).toBe('failed_terminal');
      expect(doc.attempt_count).toBe(DEFAULT_RETRY_POLICY.maxAttempts);
      // One scheduled retry per non-final attempt, then terminal.
      expect(delays).toHaveLength(DEFAULT_RETRY_POLICY.maxAttempts);
      expect(delays.at(-1)).toBeNull();
    });

    it('the default backoff is capped at DEFAULT_RETRY_POLICY.maxBackoffMs', async () => {
      // With the default maxAttempts the doubling never reaches the cap, so only maxAttempts is
      // lifted; baseBackoffMs and maxBackoffMs stay the service defaults under test.
      const { delays } = await driveUntilTerminal({ maxAttempts: 10 });
      const scheduled = delays.filter((d): d is number => d !== null);

      expect(scheduled[0]).toBe(DEFAULT_RETRY_POLICY.baseBackoffMs);
      expect(Math.max(...scheduled)).toBe(DEFAULT_RETRY_POLICY.maxBackoffMs);
      // The cap was actually hit, not just never exceeded: the last delays sit on it.
      expect(scheduled.at(-1)).toBe(DEFAULT_RETRY_POLICY.maxBackoffMs);
      expect(scheduled.at(-2)).toBe(DEFAULT_RETRY_POLICY.maxBackoffMs);
    });
  });
});
