import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { FiscalizationService, type FiscalLockState } from './fiscalization.service.js';
import { FiscalProviderError, type FiscalizationProvider } from './types.js';

/**
 * CHARACTERISATION, NOT DESIRED BEHAVIOUR.
 *
 * What the gateway does today when the PFR (fiscal processor) stays down. Every number below is
 * what the code does now, pinned so a change to it is a visible decision rather than an accident.
 * Several of them are uncomfortable for a restaurant (see the "gap" notes); a test here passing
 * does NOT mean the behaviour is right, only that it is the current one.
 *
 * Real: FiscalizationService with its production defaults (no maxAttempts / baseBackoffMs /
 * batchSize override, the same as main.ts), its issue() path, tick(), the SQLite schema and the
 * outbox. Stubbed: the PFR (always throws a retryable error, as a refused connection does) and
 * the clock (only Date is faked, so the backoff is read from next_attempt_at, never waited for).
 */

const T0 = new Date('2026-12-23T10:00:00.000Z');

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

function build(options: Options = {}) {
  const db = new Database(':memory:');
  runMigrations(db);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;

  let pfrUp = false;
  const callTimes: number[] = [];
  const provider: FiscalizationProvider = {
    issueInvoice: async () => {
      callTimes.push(Date.now() - T0.getTime());
      if (!pfrUp) throw new FiscalProviderError('PFR nedostupan (ECONNREFUSED)', true);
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
      status: string;
      invoice_number: string | null;
      attempt_count: number;
      last_error: string | null;
      next_attempt_at: string | null;
    };
  const count = (sql: string) => (db.prepare(sql).get() as { c: number }).c;

  /** Jump the clock to the document's next_attempt_at and tick, until nothing is scheduled. */
  async function runUntilQuiet(): Promise<void> {
    for (let guard = 0; guard < 50; guard++) {
      const next = (
        db
          .prepare(
            `SELECT MIN(next_attempt_at) AS n FROM fiscal_documents WHERE status = 'failed_retryable'`
          )
          .get() as { n: string | null }
      ).n;
      if (!next) return;
      vi.setSystemTime(new Date(next));
      await service.tick();
    }
    throw new Error('the retry schedule did not settle in 50 ticks');
  }

  return {
    db,
    service,
    logger,
    callTimes,
    row,
    count,
    runUntilQuiet,
    pfrUp: () => {
      pfrUp = true;
    },
    setLock: (state: FiscalLockState) => {
      lock = state;
    },
  };
}

describe('PFR down for a long time (characterisation of today, not desired behaviour)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('retries 5 times in total, 3/6/12/24 s apart, then gives up: about 45 s of outage is all it survives', async () => {
    const g = build();
    seedPaidOrder(g.db, 'o-1');
    expect((await g.service.issue(sale('o-1'))).status).toBe('failed_retryable');
    await g.runUntilQuiet();

    // Attempt 1 is the issue() call itself, attempts 2-5 are worker ticks.
    expect(g.callTimes).toEqual([0, 3_000, 9_000, 21_000, 45_000]);
    expect(g.row()).toMatchObject({ status: 'failed_terminal', attempt_count: 5 });
    expect(g.row().last_error).toContain('PFR nedostupan');
    expect(g.row().next_attempt_at).toBeNull();
    expect(g.count(`SELECT COUNT(*) AS c FROM fiscal_attempts`)).toBe(5);
  });

  it('after the 5th failure the document is never tried again, even when the PFR comes back an hour later', async () => {
    const g = build();
    seedPaidOrder(g.db, 'o-1');
    await g.service.issue(sale('o-1'));
    await g.runUntilQuiet();
    const callsAtGiveUp = g.callTimes.length;

    g.pfrUp();
    for (let hour = 1; hour <= 3; hour++) {
      vi.setSystemTime(new Date(T0.getTime() + hour * 3_600_000));
      await g.service.tick();
    }

    // The receipt is NOT lost (row, request payload and error stay) and it is NOT recovered either.
    expect(g.callTimes.length).toBe(callsAtGiveUp);
    expect(g.row().status).toBe('failed_terminal');
    expect(g.row().invoice_number ?? null).toBeNull();
    expect(
      g.count(`SELECT COUNT(*) AS c FROM fiscal_documents WHERE request_payload IS NOT NULL`)
    ).toBe(1);
  });

  it('gap: the 120 s backoff ceiling is never reached with the default 5 attempts; it only matters if maxAttempts is raised', async () => {
    const g = build({ maxAttempts: 10 });
    seedPaidOrder(g.db, 'o-1');
    await g.service.issue(sale('o-1'));
    await g.runUntilQuiet();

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

  describe('what the operator sees', () => {
    it('logs one warn per failed attempt (4), one "PFR nedostupan" error once the outage is clear, and one error when it gives up', async () => {
      const g = build();
      seedPaidOrder(g.db, 'o-1');
      await g.service.issue(sale('o-1'));
      await g.runUntilQuiet();

      const warns = g.logger.warn.mock.calls;
      expect(warns).toHaveLength(4);
      expect(warns.map((c: any[]) => c[1])).toEqual(
        Array(4).fill('Fiscal document failed, will retry')
      );
      expect(warns.map((c: any[]) => c[0].attemptCount)).toEqual([1, 2, 3, 4]);

      const errors = g.logger.error.mock.calls;
      expect(errors).toHaveLength(2);
      // The outage line comes after the third failed attempt, once, not on every tick.
      expect(errors[0][1]).toBe('PFR nedostupan: 1 fiskalnih računa čeka slanje');
      expect(errors[1][1]).toBe('Fiscal document failed terminally');
      expect(errors[1][0]).toMatchObject({ attemptCount: 5 });
    });

    it('tells the cloud once, through the outbox, that the document will never be issued', async () => {
      const g = build();
      seedPaidOrder(g.db, 'o-1');
      await g.service.issue(sale('o-1'));
      await g.runUntilQuiet();

      const events = g.db
        .prepare(`SELECT event_type FROM outbox WHERE aggregate_type = 'fiscal_document'`)
        .all() as { event_type: string }[];
      expect(events.map((e) => e.event_type)).toEqual(['fiscal.document.failed']);
    });

    it('gap: drainStatus() alone says nothing while the PFR is down and the gateway is not locked (queueStatus() and /health cover it, see fiscal-pfr-visibility.test.ts)', async () => {
      const g = build();
      seedPaidOrder(g.db, 'o-1');
      await g.service.issue(sale('o-1'));
      expect(g.row().status).toBe('failed_retryable');
      await g.service.tick();
      await g.service.lockNoteSettled();

      // One receipt is waiting, yet the status reads as if nothing is wrong.
      expect(g.service.drainStatus()).toEqual({ locked: false, waiting: 0 });
      await g.runUntilQuiet();
      expect(g.service.drainStatus()).toEqual({ locked: false, waiting: 0 });
    });

    it('gap: under a licence lock drainStatus() counts waiting receipts, but a given-up one drops out of the count (queueStatus().failedTerminal keeps it)', async () => {
      const g = build();
      seedPaidOrder(g.db, 'o-1');
      await g.service.issue(sale('o-1'));
      g.setLock({ isLocked: true, reasonCode: 'ENTITLEMENT_EXPIRED' });
      await g.service.tick();
      await g.service.lockNoteSettled();
      expect(g.service.drainStatus()).toEqual({
        locked: true,
        reasonCode: 'ENTITLEMENT_EXPIRED',
        waiting: 1,
      });

      await g.runUntilQuiet();
      expect(g.row().status).toBe('failed_terminal');
      // The lost receipt is no longer "waiting", so /health reports a clean, empty queue.
      expect(g.service.drainStatus()).toEqual({
        locked: true,
        reasonCode: 'ENTITLEMENT_EXPIRED',
        waiting: 0,
      });
    });
  });
});
