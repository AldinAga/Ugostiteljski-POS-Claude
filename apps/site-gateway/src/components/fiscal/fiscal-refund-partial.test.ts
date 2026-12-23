import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../../config/index.js';
import { runMigrations } from '../../database/migrate.js';
import {
  DeviceAuthService,
  generateDeviceCredential,
  registerDeviceAuth,
  sha256Hex,
} from '../../core/device-auth.js';
import { EmployeeAssertionVerifier } from '../../core/employee-assertion.js';
import { makeAssertion, makeKeyPair } from '../../test-support/employee-assertion.js';
import { HardLockManager, hardLockAllowlist } from '../hard-lock.js';
import type { HardLockDeps, HardLockState } from '../hard-lock.js';
import { fiscalLockState } from './fiscal-lock-wiring.js';
import { registerFiscalRoutes } from './fiscal-routes.js';
import { FiscalizationService } from './fiscalization.service.js';
import {
  FiscalProviderError,
  type FiscalInvoiceRequest,
  type FiscalizationProvider,
} from './types.js';

/**
 * Storno (Refund) of a fiscal receipt: what the gateway does with the amount, the tender, a bad
 * original and a licence lock.
 *
 * PARTIAL REFUND IS NOT IMPLEMENTED (owner decision 2026-12-08, "full refund only"). The tests in
 * the "PINS" describe record what the code does TODAY when a partial refund is asked for. They are
 * not a specification of a partial refund: if partial storno is ever built, they are meant to fail
 * and be replaced, not patched.
 *
 * Real here: the Fastify routes, device auth, employee assertion, a SQLite schema and the service.
 * Faked: only the PFR provider (counts and records every request it is asked to sign).
 */

const TENANT = 'tenant-rp';
const LOCATION = 'loc-rp';
const SCOPE = { tenantId: TENANT, locationId: LOCATION };

const noopLogger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) as any;

function build() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  const logger = noopLogger();
  const keys = makeKeyPair();
  const addDevice = (id: string, tenant: string, location: string) => {
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES (?, 'site-rp', ?, ?, ?, ?, 'active')`
    ).run(id, id, sha256Hex(credential), tenant, location);
    // Threshold no sale reaches: this file is about amounts, not approval (see fiscal-flows.test.ts).
    db.prepare(
      `INSERT INTO fiscal_profiles (id, tenant_id, location_id, provider, active, storno_approval_threshold_minor)
       VALUES (?, ?, ?, 'mock', 1, 2000000000)`
    ).run(`profile-${id}`, tenant, location);
    return {
      'x-device-id': id,
      'x-device-credential': credential,
      'x-employee-assertion': makeAssertion(keys, {
        tenant_id: tenant,
        employee_id: 'emp-1',
        permissions: ['pos.payments.refund', 'pos.fiscal.copy'],
      }),
    } as Record<string, string>;
  };
  const emp = addDevice('dev-main', TENANT, LOCATION);
  const other = addDevice('dev-other-tenant', 'tenant-other', LOCATION);
  const otherLocation = addDevice('dev-other-loc', TENANT, 'loc-other');

  const requests: FiscalInvoiceRequest[] = [];
  const failures: FiscalProviderError[] = [];
  let n = 0;
  const provider: FiscalizationProvider = {
    issueInvoice: async (_profile, request) => {
      requests.push(request);
      const failure = failures.shift();
      if (failure) throw failure;
      n += 1;
      return {
        invoiceNumber: `REAL-${String(n).padStart(4, '0')}`,
        verificationUrl: 'https://example.invalid/v',
        qrCodeBase64: 'qr',
        signature: 'sig',
        taxItems: [],
        invoiceImageBase64: 'img',
        sdcDateTime: `2026-12-08T10:00:${String(n).padStart(2, '0')}.0000000+01:00`,
        totalAmount: 0,
      };
    },
  };
  const service = new FiscalizationService(db, logger, { provider });
  const app = Fastify();
  registerDeviceAuth(app, new DeviceAuthService(db, logger), logger);
  const verifier = new EmployeeAssertionVerifier({
    publicKey: keys.publicKey,
    now: () => new Date(),
    logger,
    observeIssuedAt: () => {},
  });
  registerFiscalRoutes(app, service, logger, verifier);
  return { db, app, service, emp, other, otherLocation, requests, failures };
}

const ITEM = { name: 'Espreso', taxLabel: 'Đ' };
function saleBody(orderId: string, extra: Record<string, unknown> = {}) {
  return {
    orderId,
    totalAmountMinor: 10000,
    items: [{ ...ITEM, totalAmountMinor: 10000, unitPriceMinor: 5000, quantity: 2 }],
    payments: [{ amountMinor: 10000, paymentType: 'Cash' }],
    ...extra,
  };
}

describe('fiscal storno: amounts, tender and unusable originals (gateway)', () => {
  let h: ReturnType<typeof build>;
  beforeEach(() => {
    h = build();
  });
  afterEach(async () => {
    await h.app.close();
    h.db.close();
  });

  const issue = (body: Record<string, unknown>) =>
    h.app.inject({ method: 'POST', url: '/fiscal/invoices', headers: h.emp, payload: body });
  const refundOf = (id: string, init: { payload?: unknown; query?: string } = {}) =>
    h.app.inject({
      method: 'POST',
      url: `/fiscal/invoices/${id}/refund${init.query ?? ''}`,
      headers: h.emp,
      ...(init.payload === undefined ? {} : { payload: init.payload as Record<string, unknown> }),
    });
  const count = (where = '1=1') =>
    (
      h.db.prepare(`SELECT COUNT(*) AS c FROM fiscal_documents WHERE ${where}`).get() as {
        c: number;
      }
    ).c;
  async function sale(body: Record<string, unknown>) {
    const res = await issue(body);
    expect(res.statusCode).toBe(201);
    return res.json().document as { id: string; invoice_number: string };
  }

  describe('PINS: partial refund is not supported, the full amount is always stornoed', () => {
    // The till's own client sends `{ employeeId }`; the route declares no body or query schema, so
    // anything else a caller adds is accepted and ignored. NOT a validation: pinned as it is.
    it.each([
      ['a body asking for a smaller amount', { payload: { amountMinor: 2500 } }],
      [
        'a body naming a subset of the items',
        {
          payload: {
            items: [{ ...ITEM, totalAmountMinor: 5000, unitPriceMinor: 5000, quantity: 1 }],
          },
        },
      ],
      ['a query asking for a smaller amount', { query: '?amountMinor=2500' }],
    ])(
      '%s still produces a FULL storno (201), not a partial one and not a 400',
      async (_n, init) => {
        const original = await sale(saleBody('o-1'));
        const res = await refundOf(original.id, init);

        expect(res.statusCode).toBe(201);
        expect(res.json().document.total_amount_minor).toBe(10000);
        const sent = h.requests[h.requests.length - 1] as any;
        // The PFR wire carries major units (minor / 100); the stored document stays in minor units.
        expect(sent.payment).toEqual([{ amount: 100, paymentType: 'Cash' }]);
        expect(sent.items).toHaveLength(1);
        expect(sent.items[0].totalAmount).toBe(100);
        expect(sent.items[0].quantity).toBe(2);
      }
    );

    it('a "partial" try never leaves a remainder to refund: the next storno is ALREADY_REFUNDED', async () => {
      const original = await sale(saleBody('o-1'));
      const first = (await refundOf(original.id, { payload: { amountMinor: 2500 } })).json()
        .document;
      const calls = h.requests.length;

      const second = await refundOf(original.id, { payload: { amountMinor: 7500 } });

      expect(second.statusCode).toBe(409);
      expect(second.json().code).toBe('ALREADY_REFUNDED');
      expect(second.json().refundedBy).toBe(first.id);
      expect(h.requests.length).toBe(calls);
      // The money stornoed for the order is exactly the original, never more.
      const stornoed = h.db
        .prepare(
          `SELECT SUM(total_amount_minor) AS s FROM fiscal_documents
            WHERE transaction_type = 'Refund' AND status = 'succeeded'`
        )
        .get() as { s: number };
      expect(stornoed.s).toBe(10000);
    });

    it('the generic invoice route refuses a smaller Refund too (409 USE_REFUND_ROUTE), issuing nothing', async () => {
      const original = await sale(saleBody('o-1'));
      const calls = h.requests.length;
      const res = await issue({
        orderId: 'o-1',
        totalAmountMinor: 2500,
        items: [{ ...ITEM, totalAmountMinor: 2500, unitPriceMinor: 2500, quantity: 1 }],
        payments: [{ amountMinor: 2500, paymentType: 'Cash' }],
        transactionType: 'Refund',
        referentDocumentNumber: original.invoice_number,
      });

      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('USE_REFUND_ROUTE');
      expect(count(`transaction_type = 'Refund'`)).toBe(0);
      expect(h.requests.length).toBe(calls);
    });
  });

  describe('amounts are integer minor units, positive, and equal the original', () => {
    it('refunds an odd split sale to the dinar: same total, same tender, same items, no negatives', async () => {
      const original = await sale({
        orderId: 'o-odd',
        totalAmountMinor: 12345,
        items: [
          { ...ITEM, totalAmountMinor: 4999, unitPriceMinor: 4999, quantity: 1 },
          { ...ITEM, name: 'Kolač', totalAmountMinor: 3347, unitPriceMinor: 1, quantity: 3347 },
          { ...ITEM, name: 'Sok', totalAmountMinor: 3999, unitPriceMinor: 1333, quantity: 3 },
        ],
        payments: [
          { amountMinor: 5000, paymentType: 'Cash' },
          { amountMinor: 7345, paymentType: 'Card' },
        ],
      });

      const res = await refundOf(original.id);

      expect(res.statusCode).toBe(201);
      const doc = res.json().document;
      expect(doc.total_amount_minor).toBe(12345);
      const sent = h.requests[h.requests.length - 1] as any;
      expect(sent.transactionType).toBe('Refund');
      expect(sent.referentDocumentNumber).toBe(original.invoice_number);
      // Back to minor units: every wire amount must be a whole number of minor units.
      const toMinor = (v: number) => Math.round(v * 100);
      const paid = sent.payment.map((p: { amount: number }) => p.amount);
      const lines = sent.items.map((i: { totalAmount: number }) => i.totalAmount);
      for (const v of [...paid, ...lines]) {
        expect(toMinor(v)).toBeCloseTo(v * 100, 6);
        expect(v).toBeGreaterThan(0); // the direction is the transaction type, never a minus sign
      }
      expect(paid.reduce((a: number, b: number) => a + toMinor(b), 0)).toBe(12345);
      expect(lines.reduce((a: number, b: number) => a + toMinor(b), 0)).toBe(12345);
    });

    it.each([
      ['cash', [{ amountMinor: 10000, paymentType: 'Cash' }]],
      ['card', [{ amountMinor: 10000, paymentType: 'Card' }]],
      [
        'cash and card',
        [
          { amountMinor: 4000, paymentType: 'Cash' },
          { amountMinor: 6000, paymentType: 'Card' },
        ],
      ],
    ])(
      'a %s sale is stornoed with the SAME tender: the gateway does not convert it',
      async (_n, payments) => {
        const original = await sale(saleBody('o-t', { payments }));
        const res = await refundOf(original.id);

        expect(res.statusCode).toBe(201);
        const sent = h.requests[h.requests.length - 1] as any;
        expect(sent.payment).toEqual(
          payments.map((p) => ({ amount: p.amountMinor / 100, paymentType: p.paymentType }))
        );
        // The POST answer is the raw row (tender as JSON text); the list route parses it.
        expect(JSON.parse(res.json().document.payments)).toEqual(payments);
      }
    );
  });

  describe('an original that cannot be stornoed creates nothing and calls no PFR', () => {
    it('a terminally failed sale is 409 NOT_FISCALIZED', async () => {
      h.failures.push(new FiscalProviderError('Bad tax label', false, 'BAD_REQUEST', 400));
      const failed = (await issue(saleBody('o-f'))).json().document;
      expect(failed.status).toBe('failed_terminal');
      const calls = h.requests.length;

      const res = await refundOf(failed.id);

      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('NOT_FISCALIZED');
      expect(count(`transaction_type = 'Refund'`)).toBe(0);
      expect(h.requests.length).toBe(calls);
    });

    it('a "succeeded" row with no invoice number is NOT_FISCALIZED, not stornoed with an empty referent', async () => {
      const original = await sale(saleBody('o-n'));
      h.db
        .prepare('UPDATE fiscal_documents SET invoice_number = NULL WHERE id = ?')
        .run(original.id);
      const calls = h.requests.length;

      const res = await refundOf(original.id);

      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('NOT_FISCALIZED');
      expect(count(`transaction_type = 'Refund'`)).toBe(0);
      expect(h.requests.length).toBe(calls);
    });

    it('a sale whose stored items are gone is 409 REQUEST_UNAVAILABLE, never a guessed storno', async () => {
      const original = await sale(saleBody('o-r'));
      h.db
        .prepare('UPDATE fiscal_documents SET request_payload = NULL WHERE id = ?')
        .run(original.id);
      const calls = h.requests.length;

      const res = await refundOf(original.id);

      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('REQUEST_UNAVAILABLE');
      expect(count(`transaction_type = 'Refund'`)).toBe(0);
      expect(h.requests.length).toBe(calls);
    });

    it('a document of another tenant or location is a 404 that does not echo its number or id', async () => {
      const original = await sale(saleBody('o-x'));
      for (const headers of [h.other, h.otherLocation]) {
        const res = await h.app.inject({
          method: 'POST',
          url: `/fiscal/invoices/${original.id}/refund`,
          headers,
        });
        expect(res.statusCode).toBe(404);
        expect(res.body).not.toContain(original.invoice_number);
        expect(res.body).not.toContain(original.id);
      }
      expect(count(`transaction_type = 'Refund'`)).toBe(0);
    });
  });
});

/** A bill accepted before the lock (08:00 UTC) with one captured payment. */
function seedPaidOrder(db: Database.Database, id: string): void {
  db.prepare(
    `INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence, created_at)
     VALUES (?, ?, ?, '2026-12-21', 1, '2026-12-21 08:00:00')`
  ).run(id, TENANT, LOCATION);
  db.prepare(
    `INSERT INTO local_order_items (id, local_order_id, product_name, quantity, unit_price_minor, line_total_minor)
     VALUES (?, ?, 'Kafa', 1, 100, 100)`
  ).run(`item-${id}`, id);
  db.prepare(
    `INSERT INTO local_payments (id, local_order_id, tenant_id, location_id, amount_minor, status)
     VALUES (?, ?, ?, ?, 100, 'captured')`
  ).run(`pay-${id}`, id, TENANT, LOCATION);
}

const LOCKED_AT = '2026-12-21T09:00:00Z';
const UNLOCKED: HardLockState = {
  isLocked: false,
  reason: '',
  reasonCode: 'OK',
  allowlistedActions: [],
};
const lockedFor = (reasonCode: string): HardLockState => ({
  isLocked: true,
  reason: 'zaključano',
  reasonCode,
  lockedAt: LOCKED_AT,
  allowlistedActions: hardLockAllowlist({} as Config),
});
const LOCK_REASONS = [
  'ENTITLEMENT_EXPIRED',
  'ENTITLEMENT_SUSPENDED',
  'INSTALLATION_REVOKED',
  'ENTITLEMENT_MISSING',
];

describe('fiscal storno under a licence lock (service)', () => {
  afterEach(() => vi.restoreAllMocks());

  function lockedService() {
    const db = new Database(':memory:');
    runMigrations(db);
    const logger = noopLogger();
    const manager = new HardLockManager({} as Config, {} as unknown as HardLockDeps, logger);
    const verdict = vi.spyOn(manager, 'getHardLockState').mockResolvedValue(UNLOCKED);
    let pfrUp = true;
    let sends = 0;
    const provider: FiscalizationProvider = {
      issueInvoice: async () => {
        if (!pfrUp) throw new FiscalProviderError('PFR privremeno nedostupan', true);
        sends += 1;
        return {
          invoiceNumber: `REAL-${sends}`,
          verificationUrl: 'https://example.invalid/v',
          qrCodeBase64: 'qr',
          signature: 'sig',
          taxItems: [],
          invoiceImageBase64: 'img',
          sdcDateTime: '2026-12-21T10:00:00.0000000+01:00',
          totalAmount: 0,
        };
      },
    };
    const service = new FiscalizationService(db, logger, {
      baseBackoffMs: 0,
      provider,
      lockState: fiscalLockState(manager),
      lockStateRequired: true,
    });
    service.upsertProfile({
      id: 'p-1',
      tenant_id: TENANT,
      location_id: LOCATION,
      provider: 'mock',
      base_url: null,
      api_key_ref: null,
      pfr_type: 'LPFR',
      business_name: null,
      tin: null,
      active: 1,
      fiscal_compliance_mode: 'optional',
    });
    return { db, service, verdict, setPfr: (up: boolean) => (pfrUp = up) };
  }

  const sale = (orderId: string) => ({
    ...SCOPE,
    orderId,
    totalAmountMinor: 100,
    items: [
      { name: 'Kafa', taxLabel: 'Đ', totalAmountMinor: 100, unitPriceMinor: 100, quantity: 1 },
    ],
    payments: [{ amountMinor: 100, paymentType: 'Cash' as const }],
  });
  const employee = { employeeId: 'emp-1', assertion: 'a' };
  const row = (db: Database.Database, sql: string) =>
    db.prepare(sql).all() as Array<Record<string, any>>;

  it.each(LOCK_REASONS)(
    'a storno that was accepted before a %s lock still reaches the PFR and succeeds',
    async (reason) => {
      const g = lockedService();
      seedPaidOrder(g.db, 'o-1');
      const original = await g.service.issue(sale('o-1'));
      expect(original.status).toBe('succeeded');
      // The storno is accepted while the PFR is down, so it waits in the queue.
      g.setPfr(false);
      const pending = await g.service.refund(SCOPE, original.id, employee);
      expect(pending.kind === 'document' && pending.document.status).toBe('failed_retryable');

      g.verdict.mockResolvedValue(lockedFor(reason));
      g.setPfr(true);
      g.db.prepare('UPDATE fiscal_documents SET next_attempt_at = NULL').run();
      await g.service.tick();
      await g.service.lockNoteSettled();

      const refunds = row(
        g.db,
        `SELECT status, invoice_number FROM fiscal_documents WHERE transaction_type = 'Refund'`
      );
      expect(refunds).toHaveLength(1);
      expect(refunds[0].status).toBe('succeeded');
      expect(refunds[0].invoice_number).toMatch(/^REAL-/);
    }
  );

  // PIN: refund() never reads the lock. The only guard for a NEW storno is the hard-lock door in
  // front of POST /fiscal/invoices/:id/refund (hard-lock.test.ts: stays 423). If that door were
  // ever opened, this service would issue the storno. Pinned as the current design, not endorsed.
  it('PIN: the service itself does not refuse a storno while locked (the HTTP door does)', async () => {
    const g = lockedService();
    seedPaidOrder(g.db, 'o-1');
    const original = await g.service.issue(sale('o-1'));
    g.verdict.mockResolvedValue(lockedFor('ENTITLEMENT_EXPIRED'));

    const result = await g.service.refund(SCOPE, original.id, employee);

    expect(result.kind).toBe('document');
    expect(result.kind === 'document' && result.document.status).toBe('succeeded');
  });
});
