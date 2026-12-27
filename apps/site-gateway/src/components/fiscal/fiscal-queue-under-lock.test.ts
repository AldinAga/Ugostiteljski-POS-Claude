import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { FiscalizationService, type FiscalLockState } from './fiscalization.service.js';
import { FiscalProviderError, type FiscalizationProvider } from './types.js';

/**
 * A licence lock stops NEW receipts; it must never lose or stall the ones already accepted.
 * Real: FiscalizationService with production retry defaults, issue(), tick(), the SQLite schema.
 * Stubbed: the PFR (up or down on demand), the lock state and the clock (only Date).
 * Door rules (423 for new orders, storno, refund) are pinned in fiscal-issue-under-lock.test.ts
 * and hard-lock*.test.ts; this file pins what happens to the queue behind them.
 */

const T0 = new Date('2026-12-26T10:00:00.000Z');

function seedPaidOrder(db: Database.Database, id: string): void {
  db.prepare(
    `INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence, created_at)
     VALUES (?, 't', 'l', '2026-12-26', 1, '2026-12-26 09:00:00')`
  ).run(id);
  db.prepare(
    `INSERT INTO local_order_items (id, local_order_id, product_name, quantity, unit_price_minor, line_total_minor)
     VALUES (?, ?, 'Kafa', 1, 100, 100)`
  ).run(`item-${id}`, id);
  db.prepare(
    `INSERT INTO local_payments (id, local_order_id, tenant_id, location_id, amount_minor, status)
     VALUES (?, ?, 't', 'l', 100, 'captured')`
  ).run(`pay-${id}`, id);
}

const sale = (orderId: string) => ({
  tenantId: 't',
  locationId: 'l',
  orderId,
  totalAmountMinor: 100,
  items: [{ name: 'Kafa', taxLabel: 'Đ', totalAmountMinor: 100, unitPriceMinor: 100, quantity: 1 }],
  payments: [{ amountMinor: 100, paymentType: 'Cash' as const }],
});

function build() {
  const db = new Database(':memory:');
  runMigrations(db);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
  let pfrUp = false;
  let lock: FiscalLockState = { isLocked: false };
  let sent = 0;
  const provider: FiscalizationProvider = {
    issueInvoice: async () => {
      if (!pfrUp) throw new FiscalProviderError('PFR nedostupan (ECONNREFUSED)', true);
      sent++;
      return {
        invoiceNumber: `REAL-${sent}`,
        verificationUrl: 'https://example.invalid/v',
        qrCodeBase64: 'qr',
        signature: 'sig',
        taxItems: [],
        invoiceImageBase64: 'img',
        sdcDateTime: '2026-12-26T10:00:00.0000000+01:00',
        totalAmount: 0,
      };
    },
  };
  const make = () => {
    const service = new FiscalizationService(db, logger, {
      provider,
      lockState: async () => lock,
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
    return service;
  };
  const rows = () =>
    db
      .prepare(`SELECT order_id, status, invoice_number FROM fiscal_documents ORDER BY created_at`)
      .all() as { order_id: string; status: string; invoice_number: string | null }[];
  return {
    db,
    make,
    rows,
    sentCount: () => sent,
    pfrUp: () => {
      pfrUp = true;
    },
    setLock: (state: FiscalLockState) => {
      lock = state;
    },
  };
}

describe('the fiscal queue behind a licence lock', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a receipt queued before the lock is sent while the gateway is locked (suspended licence)', async () => {
    const g = build();
    const service = g.make();
    seedPaidOrder(g.db, 'o-1');
    expect((await service.issue(sale('o-1'))).status).toBe('failed_retryable');

    g.setLock({ isLocked: true, reasonCode: 'ENTITLEMENT_SUSPENDED' });
    g.pfrUp();
    vi.setSystemTime(new Date(T0.getTime() + 3_000));
    await service.tick();

    expect(g.rows()).toEqual([{ order_id: 'o-1', status: 'succeeded', invoice_number: 'REAL-1' }]);
  });

  it('every queued receipt is sent exactly once across a lock, an unlock and more ticks', async () => {
    const g = build();
    const service = g.make();
    for (const id of ['o-1', 'o-2', 'o-3']) {
      seedPaidOrder(g.db, id);
      await service.issue(sale(id));
    }
    g.setLock({ isLocked: true, reasonCode: 'ENTITLEMENT_EXPIRED' });
    g.pfrUp();
    vi.setSystemTime(new Date(T0.getTime() + 3_000));
    await service.tick();
    g.setLock({ isLocked: false });
    for (let i = 1; i <= 3; i++) {
      vi.setSystemTime(new Date(T0.getTime() + 3_000 + i * 60_000));
      await service.tick();
    }

    expect(g.rows().map((r) => r.status)).toEqual(['succeeded', 'succeeded', 'succeeded']);
    expect(g.sentCount()).toBe(3);
  });

  it('a receipt still waiting when the lock ends is sent after the unlock, not dropped by it', async () => {
    const g = build();
    const service = g.make();
    seedPaidOrder(g.db, 'o-1');
    await service.issue(sale('o-1'));
    g.setLock({ isLocked: true, reasonCode: 'ENTITLEMENT_EXPIRED' });
    // PFR is still down for the whole lock: nothing can be sent, nothing may be lost.
    vi.setSystemTime(new Date(T0.getTime() + 3_000));
    await service.tick();
    expect(g.rows()[0].status).toBe('failed_retryable');

    g.setLock({ isLocked: false });
    g.pfrUp();
    vi.setSystemTime(new Date(T0.getTime() + 9_000));
    await service.tick();
    expect(g.rows()[0]).toMatchObject({ status: 'succeeded', invoice_number: 'REAL-1' });
  });

  it('a gateway restart while locked keeps the queue: a fresh service on the same database sends it', async () => {
    const g = build();
    const first = g.make();
    seedPaidOrder(g.db, 'o-1');
    await first.issue(sale('o-1'));
    g.setLock({ isLocked: true, reasonCode: 'ENTITLEMENT_EXPIRED' });

    const afterRestart = g.make();
    g.pfrUp();
    vi.setSystemTime(new Date(T0.getTime() + 3_000));
    await afterRestart.tick();

    expect(g.rows()[0]).toMatchObject({ status: 'succeeded', invoice_number: 'REAL-1' });
  });

  it('locked and a lock state that never answers: the queue is still sent (the lock read must not gate the send)', async () => {
    const g = build();
    const service = g.make();
    seedPaidOrder(g.db, 'o-1');
    await service.issue(sale('o-1'));
    g.pfrUp();
    const hung = new FiscalizationService(
      g.db,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any,
      {
        provider: {
          issueInvoice: async () => ({
            invoiceNumber: 'REAL-HUNG',
            verificationUrl: 'https://example.invalid/v',
            qrCodeBase64: 'qr',
            signature: 'sig',
            taxItems: [],
            invoiceImageBase64: 'img',
            sdcDateTime: '2026-12-26T10:00:00.0000000+01:00',
            totalAmount: 0,
          }),
        },
        lockState: () => new Promise<FiscalLockState>(() => undefined),
      }
    );
    vi.setSystemTime(new Date(T0.getTime() + 3_000));
    await hung.tick();

    expect(g.rows()[0].status).toBe('succeeded');
  });
});
