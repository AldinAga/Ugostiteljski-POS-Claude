import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { EmployeeAssertionVerifier } from '../../core/employee-assertion.js';
import { makeKeyPair } from '../../test-support/employee-assertion.js';
import { registerFiscalRoutes } from './fiscal-routes.js';
import {
  FiscalizationService,
  FiscalLockedError,
  type FiscalLockState,
} from './fiscalization.service.js';
import type { FiscalizationProvider } from './types.js';

/**
 * What a hard-locked gateway may still fiscalize: only the receipt for a sale the till accepted
 * before the lock (the guest holds the bill). Everything else is refused with 423. The decision
 * comes from the gateway's own local_orders / local_payments rows; the client's order id is only
 * the key to look them up.
 */

const LOCKED_AT = '2026-12-21T09:00:00Z';
const locked: FiscalLockState = {
  isLocked: true,
  reasonCode: 'INSTALLATION_REVOKED',
  lockedAt: LOCKED_AT,
};

const provider: FiscalizationProvider = {
  issueInvoice: async () => ({
    invoiceNumber: 'REAL-1',
    verificationUrl: 'https://example.invalid/v',
    qrCodeBase64: 'qr',
    signature: 'sig',
    taxItems: [],
    invoiceImageBase64: 'img',
    sdcDateTime: '2026-12-21T10:00:00.0000000+01:00',
    totalAmount: 0,
  }),
};

function setup(state: FiscalLockState | (() => FiscalLockState) = locked) {
  const db = new Database(':memory:');
  runMigrations(db);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
  const service = new FiscalizationService(db, logger, {
    provider,
    lockState: async () => (typeof state === 'function' ? state() : state),
  });
  service.upsertProfile({
    id: 'p-1',
    tenant_id: 't',
    location_id: 'l',
    provider: 'mock',
    base_url: null,
    api_key_ref: null,
    pfr_type: 'LPFR',
    business_name: null,
    tin: null,
    active: 1,
    fiscal_compliance_mode: 'optional',
  });
  return { db, service, logger };
}

function seedOrder(
  db: Database.Database,
  id: string,
  opts: { createdAt?: string; tenant?: string; location?: string; payment?: string | null } = {}
): void {
  const tenant = opts.tenant ?? 't';
  const location = opts.location ?? 'l';
  db.prepare(
    `INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence, created_at)
     VALUES (?, ?, ?, '2026-12-21', 1, ?)`
  ).run(id, tenant, location, opts.createdAt ?? '2026-12-21 08:00:00');
  const payment = opts.payment === undefined ? 'captured' : opts.payment;
  if (payment) {
    db.prepare(
      `INSERT INTO local_payments (id, local_order_id, tenant_id, location_id, amount_minor, status)
       VALUES (?, ?, ?, ?, 100, ?)`
    ).run(`pay-${id}`, id, tenant, location, payment);
  }
}

function sale(orderId: string, extra: Record<string, unknown> = {}) {
  return {
    tenantId: 't',
    locationId: 'l',
    orderId,
    totalAmountMinor: 100,
    items: [
      { name: 'Kafa', taxLabel: 'Đ', totalAmountMinor: 100, unitPriceMinor: 100, quantity: 1 },
    ],
    payments: [{ amountMinor: 100, paymentType: 'Cash' as const }],
    ...extra,
  };
}

const docCount = (db: Database.Database) =>
  (db.prepare('SELECT COUNT(*) AS c FROM fiscal_documents').get() as { c: number }).c;

describe('issuing a fiscal document while the gateway is hard-locked', () => {
  it('issues the receipt for an order opened before the lock that has a captured payment', async () => {
    const { db, service } = setup();
    seedOrder(db, 'o-1');
    const doc = await service.issue(sale('o-1'));
    expect(doc.status).toBe('succeeded');
    expect(doc.invoice_number).toBe('REAL-1');
    expect(docCount(db)).toBe(1);
    db.close();
  });

  it('a second attempt for the same order returns the same document, never a second invoice', async () => {
    const { db, service } = setup();
    seedOrder(db, 'o-1');
    const first = await service.issue(sale('o-1'));
    const second = await service.issue(sale('o-1'));
    expect(second.id).toBe(first.id);
    expect(docCount(db)).toBe(1);
    db.close();
  });

  // created_at has second precision and is read as the END of its second (+1 s), so only a bill whose
  // whole second ends strictly before lockedAt (09:00:00) passes. Sorted by what each row proves:
  // 08:59:58 ends 08:59:59 (< lockedAt) passes; 08:59:59 ends 09:00:00 (= lockedAt) and 09:00:00
  // itself are refused, which is the safe side of the HardLockState.lockedAt contract.
  it.each([
    ['08:59:58', 'succeeded'],
    ['08:59:59', 'refused'],
    ['09:00:00', 'refused'],
  ])(
    'the second a bill was created in (%s) decides against lockedAt: %s',
    async (time, outcome) => {
      const { db, service } = setup();
      seedOrder(db, 'o-edge', { createdAt: `2026-12-21 ${time}` });
      if (outcome === 'succeeded') {
        expect((await service.issue(sale('o-edge'))).status).toBe('succeeded');
      } else {
        await expect(service.issue(sale('o-edge'))).rejects.toBeInstanceOf(FiscalLockedError);
        expect(docCount(db)).toBe(0);
      }
      db.close();
    }
  );

  it('compares parsed dates: a lockedAt with milliseconds still orders against the SQLite created_at', async () => {
    // As a string '2026-12-21 08:00:00' < '2026-12-21T09:00:00.000Z' is true only by luck of the
    // ' ' < 'T' ordering; a later date proves the parse, not the character order.
    const { db, service } = setup({ isLocked: true, lockedAt: '2026-12-21T09:00:00.000Z' });
    seedOrder(db, 'o-late', { createdAt: '2026-12-21 10:00:00' });
    await expect(service.issue(sale('o-late'))).rejects.toBeInstanceOf(FiscalLockedError);
    db.close();
  });

  it('refuses an order opened after the lock began', async () => {
    const { db, service } = setup();
    seedOrder(db, 'o-new', { createdAt: '2026-12-21 09:30:00' });
    await expect(service.issue(sale('o-new'))).rejects.toBeInstanceOf(FiscalLockedError);
    expect(docCount(db)).toBe(0);
    db.close();
  });

  it('refuses an order opened in the same second the lock began', async () => {
    const { db, service } = setup();
    seedOrder(db, 'o-edge', { createdAt: '2026-12-21 09:00:00' });
    await expect(service.issue(sale('o-edge'))).rejects.toBeInstanceOf(FiscalLockedError);
    db.close();
  });

  it('refuses an order id that has no local order, however the client words it', async () => {
    const { db, service } = setup();
    await expect(service.issue(sale('does-not-exist'))).rejects.toBeInstanceOf(FiscalLockedError);
    expect(docCount(db)).toBe(0);
    db.close();
  });

  it("refuses another tenant's or another location's order", async () => {
    const { db, service } = setup();
    seedOrder(db, 'o-other-tenant', { tenant: 'other' });
    seedOrder(db, 'o-other-loc', { location: 'other' });
    await expect(service.issue(sale('o-other-tenant'))).rejects.toBeInstanceOf(FiscalLockedError);
    await expect(service.issue(sale('o-other-loc'))).rejects.toBeInstanceOf(FiscalLockedError);
    expect(docCount(db)).toBe(0);
    db.close();
  });

  it('refuses an order with no captured payment (none, or only a voided one)', async () => {
    const { db, service } = setup();
    seedOrder(db, 'o-unpaid', { payment: null });
    seedOrder(db, 'o-voided', { payment: 'voided' });
    await expect(service.issue(sale('o-unpaid'))).rejects.toBeInstanceOf(FiscalLockedError);
    await expect(service.issue(sale('o-voided'))).rejects.toBeInstanceOf(FiscalLockedError);
    expect(docCount(db)).toBe(0);
    db.close();
  });

  it('refuses an invoice the captured payments do not cover, and one with no captured payment at all', async () => {
    const { db, service } = setup();
    seedOrder(db, 'o-short'); // paid 100
    await expect(
      service.issue(
        sale('o-short', {
          totalAmountMinor: 150,
          items: [
            {
              name: 'Kafa',
              taxLabel: 'Đ',
              totalAmountMinor: 150,
              unitPriceMinor: 150,
              quantity: 1,
            },
          ],
          payments: [{ amountMinor: 150, paymentType: 'Cash' }],
        })
      )
    ).rejects.toBeInstanceOf(FiscalLockedError);
    expect(docCount(db)).toBe(0);
    db.close();
  });

  it('adds up several captured payments (a split bill) and ignores a voided one', async () => {
    const { db, service } = setup();
    seedOrder(db, 'o-split', { payment: null });
    const pay = db.prepare(
      `INSERT INTO local_payments (id, local_order_id, tenant_id, location_id, amount_minor, status)
       VALUES (?, 'o-split', 't', 'l', ?, ?)`
    );
    pay.run('a', 60, 'captured');
    pay.run('b', 40, 'captured');
    pay.run('c', 500, 'voided');
    expect((await service.issue(sale('o-split'))).status).toBe('succeeded');
    db.close();
  });

  it('refuses an Advance even for an order that would qualify', async () => {
    const { db, service } = setup();
    seedOrder(db, 'o-1');
    await expect(service.issue(sale('o-1', { invoiceType: 'Advance' }))).rejects.toBeInstanceOf(
      FiscalLockedError
    );
    expect(docCount(db)).toBe(0);
    db.close();
  });

  it('refuses a Refund for an order that would qualify as a sale', async () => {
    const { db, service } = setup();
    seedOrder(db, 'o-1');
    await expect(
      service.issue(sale('o-1', { transactionType: 'Refund', referentDocumentNumber: 'X-1' }))
    ).rejects.toBeInstanceOf(FiscalLockedError);
    expect(docCount(db)).toBe(0);
    db.close();
  });

  it('refuses everything when the lock has no start time (fail closed)', async () => {
    const { db, service } = setup({ isLocked: true, reasonCode: 'INSTALLATION_REVOKED' });
    seedOrder(db, 'o-1');
    await expect(service.issue(sale('o-1'))).rejects.toBeInstanceOf(FiscalLockedError);
    expect(docCount(db)).toBe(0);
    db.close();
  });

  it('refuses when the lock start time is not a date', async () => {
    const { db, service } = setup({ isLocked: true, lockedAt: 'not-a-date' });
    seedOrder(db, 'o-1');
    await expect(service.issue(sale('o-1'))).rejects.toBeInstanceOf(FiscalLockedError);
    db.close();
  });

  it('issues anything, including a new order and an Advance, when the gateway is not locked', async () => {
    const { db, service } = setup({ isLocked: false });
    expect((await service.issue(sale('brand-new'))).status).toBe('succeeded');
    expect((await service.issue(sale('o-2', { invoiceType: 'Advance' }))).status).toBe('succeeded');
    db.close();
  });

  it('the route answers 423 with the lock reason for a refused document and writes nothing', async () => {
    const { db, service, logger } = setup();
    seedOrder(db, 'o-new', { createdAt: '2026-12-21 09:30:00' });
    const app = Fastify();
    app.addHook('onRequest', async (request) => {
      (request as any).tenantId = 't';
      (request as any).locationId = 'l';
    });
    registerFiscalRoutes(
      app,
      service,
      logger,
      new EmployeeAssertionVerifier({
        publicKey: makeKeyPair().publicKey,
        now: () => new Date(),
        logger,
        observeIssuedAt: () => {},
      })
    );
    const res = await app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      payload: sale('o-new', { tenantId: undefined, locationId: undefined }),
    });
    expect(res.statusCode).toBe(423);
    expect(res.json()).toMatchObject({
      error: 'Locked',
      reasonCode: 'INSTALLATION_REVOKED',
      requestedAction: 'create_fiscal',
    });
    expect(docCount(db)).toBe(0);

    seedOrder(db, 'o-old');
    const ok = await app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      payload: sale('o-old', { tenantId: undefined, locationId: undefined }),
    });
    expect(ok.statusCode).toBe(201);
    expect(docCount(db)).toBe(1);
    await app.close();
    db.close();
  });
});
