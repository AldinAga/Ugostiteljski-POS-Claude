import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../../config/index.js';
import { runMigrations } from '../../database/migrate.js';
import { HardLockManager, hardLockAllowlist } from '../hard-lock.js';
import type { HardLockDeps, HardLockState } from '../hard-lock.js';
import { fiscalLockState } from './fiscal-lock-wiring.js';
import { FiscalizationService } from './fiscalization.service.js';
import { FiscalProviderError, type FiscalizationProvider } from './types.js';

/**
 * A bill that was paid before the licence ran out or was blocked must still get its fiscal
 * receipt: the guest holds the bill, so the queue of documents that were accepted but not yet
 * sent keeps draining under EVERY lock reason. The worker never creates a document and never
 * reads the lock to decide whether to send; it only reads it to report the draining.
 *
 * Real here: FiscalizationService (its issue path and its worker tick) with the lock wired through
 * fiscalLockState from a real HardLockManager. Stubbed: the licence verdict (getHardLockState) and
 * the PFR provider, which fails once (so the document waits) and then works.
 */

const LOCKED_AT = '2026-12-21T09:00:00Z';

function locked(reasonCode: string, plainExpiry: boolean | undefined): HardLockState {
  return {
    isLocked: true,
    reason: 'zaključano',
    reasonCode,
    lockedAt: LOCKED_AT,
    allowlistedActions: hardLockAllowlist({} as Config),
    ...(plainExpiry === undefined ? {} : { plainExpiry }),
  };
}

const UNLOCKED: HardLockState = {
  isLocked: false,
  reason: '',
  reasonCode: 'OK',
  allowlistedActions: [],
};

const LOCKS: Array<[string, HardLockState]> = [
  ['a plain expiry', locked('ENTITLEMENT_EXPIRED', true)],
  ['a cancelled subscription', locked('ENTITLEMENT_EXPIRED', false)],
  ['a suspended subscription', locked('ENTITLEMENT_SUSPENDED', undefined)],
  ['a revoked installation', locked('INSTALLATION_REVOKED', undefined)],
  ['a missing activation', locked('ENTITLEMENT_MISSING', undefined)],
];

/** A bill accepted before the lock (08:00 UTC) with one captured payment. */
function seedPaidOrder(db: Database.Database, id: string): void {
  db.prepare(
    `INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence, created_at)
     VALUES (?, 't', 'l', '2026-12-21', 1, '2026-12-21 08:00:00')`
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
  const manager = new HardLockManager({} as Config, {} as unknown as HardLockDeps, logger);
  const verdict = vi.spyOn(manager, 'getHardLockState').mockResolvedValue(UNLOCKED);

  // The PFR is down until `pfrUp` flips: every send fails retryably, so documents wait in the queue.
  let pfrUp = false;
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
  const count = (sql: string) => (db.prepare(sql).get() as { c: number }).c;
  return {
    db,
    service,
    verdict,
    pfrUp: () => {
      pfrUp = true;
    },
    waiting: () =>
      count(
        `SELECT COUNT(*) AS c FROM fiscal_documents WHERE status IN ('pending', 'failed_retryable')`
      ),
    sent: () => count(`SELECT COUNT(*) AS c FROM fiscal_documents WHERE status = 'succeeded'`),
    total: () => count('SELECT COUNT(*) AS c FROM fiscal_documents'),
  };
}

describe('the queue of accepted, unsent fiscal receipts keeps draining under a licence lock', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(LOCKS)('%s: every paid bill still gets its receipt', async (_name, lock) => {
    const g = build();
    // Two bills paid while the licence was fine; the PFR is down, so both wait.
    for (const id of ['o-1', 'o-2']) {
      seedPaidOrder(g.db, id);
      expect((await g.service.issue(sale(id))).status).toBe('failed_retryable');
    }
    expect(g.waiting()).toBe(2);

    // The licence locks, the PFR comes back, the worker ticks.
    g.verdict.mockResolvedValue(lock);
    g.pfrUp();
    g.db.prepare(`UPDATE fiscal_documents SET next_attempt_at = NULL`).run();
    await g.service.tick();
    await g.service.lockNoteSettled();

    expect(g.sent()).toBe(2);
    expect(g.waiting()).toBe(0);
    const numbers = (
      g.db.prepare(`SELECT invoice_number FROM fiscal_documents ORDER BY created_at`).all() as {
        invoice_number: string | null;
      }[]
    ).map((r) => r.invoice_number);
    expect(numbers.every((n) => typeof n === 'string' && n.startsWith('REAL-'))).toBe(true);
    // The worker made nothing up: still exactly the two documents that were accepted.
    expect(g.total()).toBe(2);
    // ... and it says so: the draining is reported against the reason, with nothing left waiting.
    expect(g.service.drainStatus()).toEqual({
      locked: true,
      reasonCode: lock.reasonCode,
      waiting: 0,
    });
  });

  it('a lock that arrives between two ticks does not stop the second one', async () => {
    const g = build();
    for (const id of ['o-1', 'o-2']) {
      seedPaidOrder(g.db, id);
      await g.service.issue(sale(id));
    }
    g.pfrUp();
    // Only one document is due on the first tick, the other becomes due after the lock.
    g.db.prepare(`UPDATE fiscal_documents SET next_attempt_at = NULL WHERE order_id = 'o-1'`).run();
    g.db
      .prepare(`UPDATE fiscal_documents SET next_attempt_at = ? WHERE order_id = 'o-2'`)
      .run(new Date(Date.now() + 3_600_000).toISOString());
    await g.service.tick();
    await g.service.lockNoteSettled();
    expect(g.sent()).toBe(1);

    g.verdict.mockResolvedValue(locked('ENTITLEMENT_SUSPENDED', undefined));
    g.db.prepare(`UPDATE fiscal_documents SET next_attempt_at = NULL WHERE order_id = 'o-2'`).run();
    await g.service.tick();
    await g.service.lockNoteSettled();
    expect(g.sent()).toBe(2);
    expect(g.waiting()).toBe(0);
  });

  it('a lock state that cannot be read does not hold a due receipt back', async () => {
    const g = build();
    seedPaidOrder(g.db, 'o-1');
    await g.service.issue(sale('o-1'));
    g.verdict.mockImplementation(() => new Promise(() => {})); // the read never answers
    g.pfrUp();
    g.db.prepare(`UPDATE fiscal_documents SET next_attempt_at = NULL`).run();
    await g.service.tick();
    expect(g.sent()).toBe(1);
    expect(g.waiting()).toBe(0);
  });
});
