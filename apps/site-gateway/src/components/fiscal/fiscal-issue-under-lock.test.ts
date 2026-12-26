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
  FiscalLockStateUnknownError,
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

function setup(
  state: FiscalLockState | (() => FiscalLockState | Promise<FiscalLockState>) = locked,
  options: { lockStateTimeoutMs?: number; now?: () => Date } = {}
) {
  const db = new Database(':memory:');
  runMigrations(db);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
  const service = new FiscalizationService(db, logger, {
    provider,
    lockState: async () => (typeof state === 'function' ? state() : state),
    ...options,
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

/**
 * An order with one line of `total` (default 100) and one payment of `paid` (default: the total).
 * The gateway's own order total is the sum of the lines that are not voided, so the tests set it
 * through a real item row, never through a field the request could carry.
 */
function seedOrder(
  db: Database.Database,
  id: string,
  opts: {
    createdAt?: string;
    tenant?: string;
    location?: string;
    payment?: string | null;
    total?: number;
    paid?: number;
  } = {}
): void {
  const tenant = opts.tenant ?? 't';
  const location = opts.location ?? 'l';
  const total = opts.total ?? 100;
  db.prepare(
    `INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence, created_at)
     VALUES (?, ?, ?, '2026-12-21', 1, ?)`
  ).run(id, tenant, location, opts.createdAt ?? '2026-12-21 08:00:00');
  if (total > 0) {
    db.prepare(
      `INSERT INTO local_order_items (id, local_order_id, product_name, quantity, unit_price_minor, line_total_minor)
       VALUES (?, ?, 'Kafa', 1, ?, ?)`
    ).run(`item-${id}`, id, total, total);
  }
  const payment = opts.payment === undefined ? 'captured' : opts.payment;
  if (payment) {
    db.prepare(
      `INSERT INTO local_payments (id, local_order_id, tenant_id, location_id, amount_minor, status)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(`pay-${id}`, id, tenant, location, opts.paid ?? total, payment);
  }
}

/** A sale whose lines and tender both add up to `amount`. */
function saleOf(orderId: string, amount: number, extra: Record<string, unknown> = {}) {
  return sale(orderId, {
    totalAmountMinor: amount,
    items: [
      {
        name: 'Kafa',
        taxLabel: 'Đ',
        totalAmountMinor: amount,
        unitPriceMinor: amount,
        quantity: 1,
      },
    ],
    payments: [{ amountMinor: amount, paymentType: 'Cash' as const }],
    ...extra,
  });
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

  // The document unique index allows ONE sale per order and storno is locked, so a wrong first
  // invoice is permanent: the invoice total must equal the order total AND the captured money.
  it('refuses an invoice for LESS than the paid order (a 1-minor invoice for a 100 bill)', async () => {
    const { db, service } = setup();
    seedOrder(db, 'o-1'); // total 100, paid 100
    await expect(service.issue(saleOf('o-1', 1))).rejects.toBeInstanceOf(FiscalLockedError);
    expect(docCount(db)).toBe(0);
    // ...and the real one is still possible afterwards: nothing was written for the order.
    expect((await service.issue(saleOf('o-1', 100))).status).toBe('succeeded');
    db.close();
  });

  it('refuses a part-paid order, whatever amount the invoice names', async () => {
    const { db, service } = setup();
    seedOrder(db, 'o-part', { total: 100, paid: 60 });
    await expect(service.issue(saleOf('o-part', 60))).rejects.toBeInstanceOf(FiscalLockedError);
    await expect(service.issue(saleOf('o-part', 100))).rejects.toBeInstanceOf(FiscalLockedError);
    expect(docCount(db)).toBe(0);
    db.close();
  });

  it('refuses an over-paid order (captured money above the order total)', async () => {
    const { db, service } = setup();
    seedOrder(db, 'o-over', { total: 100, paid: 150 });
    await expect(service.issue(saleOf('o-over', 100))).rejects.toBeInstanceOf(FiscalLockedError);
    await expect(service.issue(saleOf('o-over', 150))).rejects.toBeInstanceOf(FiscalLockedError);
    db.close();
  });

  it('counts the order total from the lines that are not voided', async () => {
    const { db, service } = setup();
    seedOrder(db, 'o-void', { total: 100 });
    db.prepare(
      `INSERT INTO local_order_items (id, local_order_id, product_name, quantity, unit_price_minor, line_total_minor, status)
       VALUES ('item-void', 'o-void', 'Pivo', 1, 500, 500, 'voided')`
    ).run();
    expect((await service.issue(saleOf('o-void', 100))).status).toBe('succeeded');
    db.close();
  });

  it('refuses an order with no lines and no payment at all (total 0, paid 0, invoice 0)', async () => {
    const { db, service } = setup();
    seedOrder(db, 'o-empty', { total: 0, payment: null });
    await expect(service.issue(saleOf('o-empty', 0))).rejects.toBeInstanceOf(FiscalLockedError);
    expect(docCount(db)).toBe(0);
    db.close();
  });

  it.each([['Advance'], ['Training'], ['Proforma'], ['Copy']])(
    'refuses a %s invoice even for an order that would qualify as a Normal sale',
    async (invoiceType) => {
      const { db, service } = setup();
      seedOrder(db, 'o-1');
      await expect(service.issue(sale('o-1', { invoiceType }))).rejects.toBeInstanceOf(
        FiscalLockedError
      );
      expect(docCount(db)).toBe(0);
      db.close();
    }
  );

  it('answers a repeat with the existing document through the lookup, not by luck of the unique index', async () => {
    const { db, service, logger } = setup();
    seedOrder(db, 'o-1');
    await service.issue(sale('o-1'));
    logger.info.mockClear();
    await service.issue(sale('o-1'));
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: 'o-1' }),
      expect.stringContaining('idempotent issue')
    );
    db.close();
  });

  // When the state cannot be read, the hard lock's own stored row decides (it survives a restart):
  // a stored lock time applies the locked rules, no row means no lock was ever evaluated.
  const storeLock = (db: Database.Database, value: string) =>
    db
      .prepare(
        `INSERT INTO local_config (key, value, updated_at) VALUES ('hard_lock_locked_at', ?, datetime('now'))`
      )
      .run(value);
  const hangs = () => new Promise<FiscalLockState>(() => {});

  it('a lock state that never answers, with a stored lock: the locked rules apply, dated by the row', async () => {
    const { db, service } = setup(hangs, { lockStateTimeoutMs: 20 });
    storeLock(db, '2026-12-21T09:00:00.000Z');
    seedOrder(db, 'o-1');
    seedOrder(db, 'o-new', { createdAt: '2026-12-21 09:30:00' });
    expect((await service.issue(sale('o-1'))).status).toBe('succeeded');
    await expect(service.issue(sale('o-new'))).rejects.toBeInstanceOf(FiscalLockedError);
    await expect(service.issue(sale('made-up'))).rejects.toBeInstanceOf(FiscalLockedError);
    db.close();
  });

  const storeKey = (db: Database.Database, key: string, value: string) =>
    db
      .prepare(`INSERT INTO local_config (key, value, updated_at) VALUES (?, ?, datetime('now'))`)
      .run(key, value);
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

  // The fallback table (persistedLockState): a failed live read is "unlocked" ONLY with a recent
  // last_unlocked row; no evidence at all is unknown and refuses, so a locked gateway that never
  // got a locked_at row (no known start) cannot issue anything while the read is slow.
  it('failed read, no locked row, last seen unlocked 2 minutes ago: not locked, the till works', async () => {
    const { db, service } = setup(hangs, { lockStateTimeoutMs: 20 });
    storeKey(db, 'hard_lock_last_unlocked_at', minutesAgo(2));
    expect((await service.issue(sale('brand-new'))).status).toBe('succeeded');
    db.close();
  });

  // "Unknown" is its own error (a 503 try-again on the route), never the final 423 of a real lock.
  it('failed read, no locked row, last seen unlocked an hour ago: unknown, not issued', async () => {
    const { db, service } = setup(hangs, { lockStateTimeoutMs: 20 });
    storeKey(db, 'hard_lock_last_unlocked_at', minutesAgo(60));
    await expect(service.issue(sale('brand-new'))).rejects.toBeInstanceOf(
      FiscalLockStateUnknownError
    );
    expect(docCount(db)).toBe(0);
    db.close();
  });

  it('failed read and neither row (a fresh or restored database): unknown, not issued', async () => {
    const { db, service } = setup(hangs, { lockStateTimeoutMs: 20 });
    seedOrder(db, 'o-1');
    await expect(service.issue(sale('o-1'))).rejects.toBeInstanceOf(FiscalLockStateUnknownError);
    await expect(service.issue(sale('made-up'))).rejects.toBeInstanceOf(
      FiscalLockStateUnknownError
    );
    expect(docCount(db)).toBe(0);
    db.close();
  });

  it('failed read, last_unlocked is not a time: unknown, not issued', async () => {
    const { db, service } = setup(hangs, { lockStateTimeoutMs: 20 });
    storeKey(db, 'hard_lock_last_unlocked_at', 'garbage');
    await expect(service.issue(sale('brand-new'))).rejects.toBeInstanceOf(
      FiscalLockStateUnknownError
    );
    db.close();
  });

  it('failed read, last_unlocked dated far in the future: unknown, not issued', async () => {
    const { db, service } = setup(hangs, { lockStateTimeoutMs: 20 });
    storeKey(db, 'hard_lock_last_unlocked_at', minutesAgo(-30));
    await expect(service.issue(sale('brand-new'))).rejects.toBeInstanceOf(
      FiscalLockStateUnknownError
    );
    db.close();
  });

  it('failed read and an unreadable local_config (table gone): unknown, not issued', async () => {
    const { db, service } = setup(hangs, { lockStateTimeoutMs: 20 });
    db.exec('DROP TABLE local_config');
    await expect(service.issue(sale('brand-new'))).rejects.toBeInstanceOf(
      FiscalLockStateUnknownError
    );
    db.close();
  });

  // The freshness limit is 10 minutes, measured against the clock the service was given (the
  // trusted clock in main.ts), not against Date.now().
  const FIXED_NOW = Date.UTC(2027, 5, 1, 12, 0, 0);
  const at = (msBefore: number) => new Date(FIXED_NOW - msBefore).toISOString();
  const fixedClock = { now: () => new Date(FIXED_NOW), lockStateTimeoutMs: 20 };

  it('last seen unlocked 9:59 before the injected clock: still unlocked; 10:01: unknown', async () => {
    const fresh = setup(hangs, fixedClock);
    storeKey(fresh.db, 'hard_lock_last_unlocked_at', at(9 * 60_000 + 59_000));
    expect((await fresh.service.issue(sale('brand-new'))).status).toBe('succeeded');
    fresh.db.close();

    const stale = setup(hangs, fixedClock);
    storeKey(stale.db, 'hard_lock_last_unlocked_at', at(10 * 60_000 + 1_000));
    await expect(stale.service.issue(sale('brand-new'))).rejects.toBeInstanceOf(
      FiscalLockStateUnknownError
    );
    stale.db.close();
  });

  it('a trusted clock ahead of the local one: last_unlocked 5 min "in the future" by Date.now() is fine', async () => {
    // FIXED_NOW (2027) is far ahead of the real clock; the row is 1 minute old by the given clock.
    // Compared with Date.now() it would be a year in the future and be treated as unknown.
    const { db, service } = setup(hangs, fixedClock);
    storeKey(db, 'hard_lock_last_unlocked_at', at(60_000));
    expect((await service.issue(sale('brand-new'))).status).toBe('succeeded');
    db.close();
  });

  it.each([
    ['not a date', 'garbage'],
    ['ahead of the clock (2099)', '2099-01-01T00:00:00.000Z'],
    ['before 2020', '2001-01-01T00:00:00.000Z'],
  ])(
    'failed read, locked row %s: locked with no usable start, everything refused',
    async (_n, v) => {
      const { db, service } = setup(hangs, { lockStateTimeoutMs: 20 });
      storeLock(db, v);
      storeKey(db, 'hard_lock_last_unlocked_at', minutesAgo(1));
      seedOrder(db, 'o-1');
      await expect(service.issue(sale('o-1'))).rejects.toBeInstanceOf(FiscalLockedError);
      expect(docCount(db)).toBe(0);
      db.close();
    }
  );

  it('failed read, a lock row NEWER than last_unlocked wins: final 423', async () => {
    const { db, service } = setup(hangs, { lockStateTimeoutMs: 20 });
    storeKey(db, 'hard_lock_last_unlocked_at', minutesAgo(30));
    storeLock(db, minutesAgo(5));
    await expect(service.issue(sale('made-up'))).rejects.toBeInstanceOf(FiscalLockedError);
    db.close();
  });

  it('failed read, locked_at EQUAL to last_unlocked is a real lock (the normal state): 423, an earlier bill still issues', async () => {
    // hard-lock.ts writes locked_at = earliest(last_unlocked, expiry), so equal is what a real lock
    // looks like. Reading equal as "leftover" would turn it into a 503 and an accepted bill could
    // not be fiscalized.
    const X = '2026-12-21T09:00:00.000Z';
    const { db, service } = setup(hangs, { lockStateTimeoutMs: 20 });
    storeLock(db, X);
    storeKey(db, 'hard_lock_last_unlocked_at', X);
    seedOrder(db, 'o-1');
    seedOrder(db, 'o-new', { createdAt: '2026-12-21 09:30:00' });
    expect((await service.issue(sale('o-1'))).status).toBe('succeeded');
    await expect(service.issue(sale('o-new'))).rejects.toBeInstanceOf(FiscalLockedError);
    await expect(service.issue(sale('made-up'))).rejects.toBeInstanceOf(FiscalLockedError);
    db.close();
  });

  it('failed read, a lock row OLDER than last_unlocked is a leftover: unknown (503), not a final 423', async () => {
    const { db, service } = setup(hangs, { lockStateTimeoutMs: 20 });
    storeLock(db, minutesAgo(30));
    storeKey(db, 'hard_lock_last_unlocked_at', minutesAgo(1));
    await expect(service.issue(sale('made-up'))).rejects.toBeInstanceOf(
      FiscalLockStateUnknownError
    );
    expect(docCount(db)).toBe(0);
    db.close();
  });

  it('"from the future" limit is 60 s, inclusive: 59 s and exactly 60 s ahead are fine, 61 s is unknown', async () => {
    for (const ahead of [59_000, 60_000]) {
      const ok = setup(hangs, fixedClock);
      storeKey(ok.db, 'hard_lock_last_unlocked_at', at(-ahead));
      expect((await ok.service.issue(sale('brand-new'))).status).toBe('succeeded');
      ok.db.close();
    }

    const bad = setup(hangs, fixedClock);
    storeKey(bad.db, 'hard_lock_last_unlocked_at', at(-61_000));
    await expect(bad.service.issue(sale('brand-new'))).rejects.toBeInstanceOf(
      FiscalLockStateUnknownError
    );
    bad.db.close();
  });

  it('refuses an order the cloud reported cancelled (stale_at), even if it was paid', async () => {
    const { db, service } = setup();
    seedOrder(db, 'o-stale');
    db.prepare(`UPDATE local_orders SET stale_at = datetime('now') WHERE id = 'o-stale'`).run();
    await expect(service.issue(sale('o-stale'))).rejects.toBeInstanceOf(FiscalLockedError);
    expect(docCount(db)).toBe(0);
    db.close();
  });

  // POST /orders/:id/adopt stays open under a lock, so a QR bill adopted during it gets the
  // adoption time as created_at (the column default), which is after lockedAt.
  it('refuses a bill adopted from the cloud after the lock began', async () => {
    const { db, service } = setup();
    seedOrder(db, 'o-adopted', { createdAt: '2026-12-21 09:45:00' });
    db.prepare(
      `UPDATE local_orders SET adopted_at = '2026-12-21 09:45:00' WHERE id = 'o-adopted'`
    ).run();
    await expect(service.issue(sale('o-adopted'))).rejects.toBeInstanceOf(FiscalLockedError);
    db.close();
  });

  it('a service that requires the lock but was built without it refuses to issue', async () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
    const service = new FiscalizationService(db, logger, { provider, lockStateRequired: true });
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
    seedOrder(db, 'o-1');
    await expect(service.issue(sale('o-1'))).rejects.toBeInstanceOf(FiscalLockedError);
    expect(docCount(db)).toBe(0);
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

  it('the route answers 503 (try again, own error) when the lock state is unknown, never the final 423', async () => {
    const { db, service, logger } = setup(hangs, { lockStateTimeoutMs: 20 });
    seedOrder(db, 'o-1');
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
      payload: sale('o-1', { tenantId: undefined, locationId: undefined }),
    });
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.json()).toMatchObject({ error: 'LockStateUnknown', retryAfter: 5 });
    expect(docCount(db)).toBe(0);
    await app.close();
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
    // The refusal is a decision, not a wait: nothing tells the till to try again in a minute.
    expect(res.json()).not.toHaveProperty('retryAfter');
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

  // The till tells a cancelled subscription from an expiry by plainExpiry in the 423 body (the same
  // field every other 423 of the gateway carries, components/lock-body.ts). This route builds its
  // own body, so it has to carry the field itself.
  it.each<[string, FiscalLockState, boolean | undefined]>([
    ['a plain expiry', { ...locked, reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry: true }, true],
    [
      'a cancelled subscription',
      { ...locked, reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry: false },
      false,
    ],
    [
      'an expiry the lock did not mark as plain',
      { ...locked, reasonCode: 'ENTITLEMENT_EXPIRED' },
      false,
    ],
    // plainExpiry is only meaningful under ENTITLEMENT_EXPIRED; any other reason leaves it out.
    ['a revoked installation', { ...locked, plainExpiry: true }, undefined],
  ])('the route 423 body says %s with plainExpiry', async (_name, state, expected) => {
    const { db, service, logger } = setup(state);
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
    const body = res.json();
    expect(body.reasonCode).toBe(state.reasonCode);
    if (expected === undefined) expect(body).not.toHaveProperty('plainExpiry');
    else expect(body.plainExpiry).toBe(expected);
    await app.close();
    db.close();
  });
});
