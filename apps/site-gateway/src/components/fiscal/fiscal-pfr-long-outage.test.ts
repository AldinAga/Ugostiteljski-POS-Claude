import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { FiscalizationService, type FiscalLockState } from './fiscalization.service.js';
import { FiscalProviderError, type FiscalizationProvider } from './types.js';

/**
 * The PFR (fiscal processor) is switched off or unreachable for hours, as it is when the box loses
 * power or the cable is out for an evening. A receipt that could not be sent must wait and be
 * issued when the PFR returns; it must not be given up on after 45 seconds, and it must never be
 * reported as issued while it is not.
 *
 * Real: FiscalizationService with its production defaults (no maxAttempts / backoff / batch
 * override, the same as main.ts), issue(), tick(), the SQLite schema, the outbox and queueStatus().
 * Stubbed: the PFR (a refused connection, a rejection, or an answer) and the clock (only Date is
 * faked, so the backoff is read from next_attempt_at and never waited for).
 */

const T0 = new Date('2026-12-23T10:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;

function seedPaidOrder(db: Database.Database, id: string): void {
  db.prepare(
    `INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence, created_at)
     VALUES (?, 't', 'l', '2026-12-23', 1, '2026-12-23 09:00:00')`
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

type Options = ConstructorParameters<typeof FiscalizationService>[2];
type Pfr = 'down' | 'rejects' | 'up';

function build(options: Options = {}) {
  const db = new Database(':memory:');
  runMigrations(db);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;

  let pfr: Pfr = 'down';
  const callTimes: number[] = [];
  const requestIds: string[] = [];
  const provider: FiscalizationProvider = {
    issueInvoice: async (_profile, request: any) => {
      callTimes.push(Date.now() - T0.getTime());
      requestIds.push(request.requestId);
      if (pfr === 'down') throw new FiscalProviderError('PFR nedostupan (ECONNREFUSED)', true);
      if (pfr === 'rejects') throw new FiscalProviderError('PFR returned HTTP 400', false);
      return {
        invoiceNumber: 'REAL-1',
        verificationUrl: 'https://example.invalid/v',
        qrCodeBase64: 'qr',
        signature: 'sig',
        taxItems: [],
        invoiceImageBase64: 'img',
        sdcDateTime: '2026-12-23T10:00:00.0000000+01:00',
        totalAmount: 0,
      };
    },
  };
  let lock: FiscalLockState = { isLocked: false };
  const service = new FiscalizationService(db, logger, {
    provider,
    lockState: async () => lock,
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
  const row = () =>
    db.prepare(`SELECT * FROM fiscal_documents`).get() as {
      id: string;
      status: string;
      invoice_number: string | null;
      attempt_count: number;
      last_error: string | null;
      next_attempt_at: string | null;
    };
  const count = (sql: string) => (db.prepare(sql).get() as { c: number }).c;
  const events = () =>
    (
      db
        .prepare(`SELECT event_type FROM outbox WHERE aggregate_type = 'fiscal_document'`)
        .all() as { event_type: string }[]
    ).map((e) => e.event_type);

  /** Jump the clock to each scheduled retry and tick, until `untilMs` after T0 or nothing is scheduled. */
  async function runUntil(untilMs: number): Promise<void> {
    for (let guard = 0; guard < 2000; guard++) {
      const next = (
        db
          .prepare(
            `SELECT MIN(next_attempt_at) AS n FROM fiscal_documents WHERE status = 'failed_retryable'`
          )
          .get() as { n: string | null }
      ).n;
      if (!next || new Date(next).getTime() > T0.getTime() + untilMs) {
        vi.setSystemTime(new Date(T0.getTime() + untilMs));
        return;
      }
      vi.setSystemTime(new Date(next));
      await service.tick();
    }
    throw new Error('the retry schedule did not settle in 2000 ticks');
  }

  return {
    db,
    service,
    logger,
    callTimes,
    requestIds,
    row,
    count,
    events,
    runUntil,
    setPfr: (state: Pfr) => {
      pfr = state;
    },
    setLock: (state: FiscalLockState) => {
      lock = state;
    },
  };
}

describe('PFR down for hours: the receipt waits and is issued when the PFR returns', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('after the quick burst (0/3/9/21/45 s) it keeps trying every 5 minutes and stays in the queue', async () => {
    const g = build();
    seedPaidOrder(g.db, 'o-1');
    expect((await g.service.issue(sale('o-1'))).status).toBe('failed_retryable');
    await g.runUntil(20 * MIN);

    expect(g.callTimes).toEqual([0, 3_000, 9_000, 21_000, 45_000, 345_000, 645_000, 945_000]);
    expect(g.row()).toMatchObject({ status: 'failed_retryable', attempt_count: 8 });
    expect(g.row().next_attempt_at).not.toBeNull();
  });

  it('a 3-hour outage ends with the receipt issued, once, under the same RequestId, with nothing reported as lost', async () => {
    const g = build();
    seedPaidOrder(g.db, 'o-1');
    await g.service.issue(sale('o-1'));
    await g.runUntil(3 * HOUR);
    expect(g.row().status).toBe('failed_retryable');
    expect(g.row().invoice_number).toBeNull();

    g.setPfr('up');
    await g.runUntil(3 * HOUR + 6 * MIN);

    expect(g.row()).toMatchObject({ status: 'succeeded', invoice_number: 'REAL-1' });
    expect(g.count(`SELECT COUNT(*) AS c FROM fiscal_documents`)).toBe(1);
    // Every attempt, before and after the outage, carried the document id as the PFR RequestId, so
    // a lost answer cannot make the PFR issue a second receipt.
    expect(new Set(g.requestIds)).toEqual(new Set([g.row().id]));
    expect(g.events()).not.toContain('fiscal.document.failed');
    expect(g.service.queueStatus()).toMatchObject({
      waiting: 0,
      failedTerminal: 0,
      degraded: false,
    });
  });

  it('never claims success while the PFR is down: no invoice number, no success event, no succeeded row', async () => {
    const g = build();
    seedPaidOrder(g.db, 'o-1');
    await g.service.issue(sale('o-1'));
    await g.runUntil(5 * HOUR);

    expect(g.row().status).not.toBe('succeeded');
    expect(g.row().invoice_number).toBeNull();
    expect(g.row().last_error).toContain('PFR nedostupan');
    expect(g.events()).toEqual([]);
    expect(g.count(`SELECT COUNT(*) AS c FROM fiscal_attempts WHERE http_status = 200`)).toBe(0);
  });

  it('a rejection is still terminal at once (the tail is only for an unreachable PFR)', async () => {
    const g = build();
    g.setPfr('rejects');
    seedPaidOrder(g.db, 'o-1');
    const doc = await g.service.issue(sale('o-1'));

    expect(doc.status).toBe('failed_terminal');
    expect(g.callTimes).toEqual([0]);
    expect(g.events()).toEqual(['fiscal.document.failed']);
  });

  it('gives up only after the 24 h tail (5 + 288 attempts), tells the cloud once, and then stops sending', async () => {
    const g = build();
    seedPaidOrder(g.db, 'o-1');
    await g.service.issue(sale('o-1'));
    await g.runUntil(25 * HOUR);

    expect(g.row()).toMatchObject({ status: 'failed_terminal', attempt_count: 293 });
    expect(g.row().next_attempt_at).toBeNull();
    expect(g.callTimes.at(-1)).toBe(45_000 + 288 * 5 * MIN);
    expect(g.count(`SELECT COUNT(*) AS c FROM fiscal_attempts`)).toBe(293);
    expect(g.events()).toEqual(['fiscal.document.failed']);

    // The PFR returns after it gave up: nothing is sent by itself; a person resends it.
    const sent = g.callTimes.length;
    g.setPfr('up');
    await g.runUntil(27 * HOUR);
    await g.service.tick();
    expect(g.callTimes.length).toBe(sent);
    expect(g.row().status).toBe('failed_terminal');
  });

  it('outageRetries: 0 keeps the old behaviour: gives up after 5 attempts, about 45 s', async () => {
    const g = build({ outageRetries: 0 });
    seedPaidOrder(g.db, 'o-1');
    await g.service.issue(sale('o-1'));
    await g.runUntil(HOUR);

    expect(g.callTimes).toEqual([0, 3_000, 9_000, 21_000, 45_000]);
    expect(g.row()).toMatchObject({ status: 'failed_terminal', attempt_count: 5 });
  });

  it('the 120 s backoff ceiling applies inside the burst when maxAttempts is raised', async () => {
    const g = build({ maxAttempts: 10, outageRetries: 0 });
    seedPaidOrder(g.db, 'o-1');
    await g.service.issue(sale('o-1'));
    await g.runUntil(HOUR);

    const gaps = g.callTimes.slice(1).map((t, i) => (t - g.callTimes[i]) / 1000);
    expect(gaps).toEqual([3, 6, 12, 24, 48, 96, 120, 120, 120]);
  });

  it('keeps going for documents behind a full batch: only 5 are sent per tick, the rest wait for the next one', async () => {
    const g = build();
    for (let i = 1; i <= 7; i++) {
      const id = `o-${i}`;
      g.db
        .prepare(
          `INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence, created_at)
           VALUES (?, 't', 'l', '2026-12-23', ?, '2026-12-23 09:00:00')`
        )
        .run(id, i);
      g.db
        .prepare(
          `INSERT INTO local_payments (id, local_order_id, tenant_id, location_id, amount_minor, status)
           VALUES (?, ?, 't', 'l', 100, 'captured')`
        )
        .run(`pay-${id}`, id);
      await g.service.issue(sale(id));
    }
    // Make all 7 due and count the sends of a single tick.
    g.db.prepare(`UPDATE fiscal_documents SET next_attempt_at = NULL`).run();
    const before = g.callTimes.length;
    await g.service.tick();
    expect(g.callTimes.length - before).toBe(5);
  });

  describe('what the operator sees while it waits', () => {
    it('queueStatus() says the PFR is down and how many receipts wait, from the third attempt and for as long as it lasts', async () => {
      const g = build();
      seedPaidOrder(g.db, 'o-1');
      await g.service.issue(sale('o-1'));
      expect(g.service.queueStatus()).toMatchObject({ waiting: 1, outage: false });

      await g.runUntil(3 * HOUR);
      expect(g.service.queueStatus()).toMatchObject({
        waiting: 1,
        failedTerminal: 0,
        outage: true,
        degraded: true,
        lastError: 'no_connection',
      });
      expect(typeof g.service.queueStatus().oldestWaitingSince).toBe('string');
    });

    it('logs the outage once as an error and every attempt as a warn, and nothing says it gave up', async () => {
      const g = build();
      seedPaidOrder(g.db, 'o-1');
      await g.service.issue(sale('o-1'));
      await g.runUntil(2 * HOUR);

      const errors = g.logger.error.mock.calls.map((c: any[]) => c[1]);
      expect(errors).toEqual(['PFR nedostupan: 1 fiskalnih računa čeka slanje']);
      expect(g.logger.warn.mock.calls.length).toBe(g.row().attempt_count);
      expect(
        g.logger.warn.mock.calls.every((c: any[]) => c[1] === 'Fiscal document failed, will retry')
      ).toBe(true);
    });

    it('under a licence lock the waiting receipt is still counted after hours, not dropped', async () => {
      const g = build();
      seedPaidOrder(g.db, 'o-1');
      await g.service.issue(sale('o-1'));
      g.setLock({ isLocked: true, reasonCode: 'ENTITLEMENT_EXPIRED' });
      await g.service.tick();
      await g.service.lockNoteSettled();
      await g.runUntil(3 * HOUR);

      expect(g.row().status).toBe('failed_retryable');
      expect(g.service.drainStatus()).toEqual({
        locked: true,
        reasonCode: 'ENTITLEMENT_EXPIRED',
        waiting: 1,
      });
    });
  });
});
