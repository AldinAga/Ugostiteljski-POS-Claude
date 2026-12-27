import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { runMigrations } from '../../database/migrate.js';
import { LocalOrderService, PaymentGuardError } from './local-order.service.js';
import { registerOrderRoutes } from './order-routes.js';
import {
  DeviceAuthService,
  registerDeviceAuth,
  generateDeviceCredential,
  sha256Hex,
} from '../../core/device-auth.js';
import { EmployeeAssertionVerifier } from '../../core/employee-assertion.js';

/**
 * Split by item (B2, gateway part): a payment may carry allocations per order item. Money is
 * integer minor units; the allocations of a payment sum to its amount, no item is ever paid past
 * its line total, and the allocations travel in the same outbox event as the payment.
 */

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

function guardCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof PaymentGuardError) return e.code;
    throw e;
  }
  return undefined;
}

describe('split by item: LocalOrderService', () => {
  let db: Database.Database;
  let svc: LocalOrderService;
  let orderId: string;
  let a: string; // 1000
  let b: string; // 2500
  let c: string; // 600

  const alloc = (rows: Array<[string, number]>) =>
    rows.map(([orderItemId, amountMinor]) => ({ orderItemId, amountMinor }));
  const liveAllocs = (paymentId: string) =>
    db
      .prepare(
        `SELECT order_item_id, amount_minor FROM local_payment_allocations WHERE payment_id = ?
         ORDER BY amount_minor`
      )
      .all(paymentId) as Array<{ order_item_id: string; amount_minor: number }>;

  beforeEach(() => {
    db = makeDb();
    svc = new LocalOrderService(db, logger);
    orderId = randomUUID();
    svc.createOrder({
      id: orderId,
      tenantId: 't1',
      locationId: 'l1',
      type: 'dine_in',
      currency: 'RSD',
      businessDate: '2026-12-18',
    });
    a = randomUUID();
    b = randomUUID();
    c = randomUUID();
    svc.addItem(orderId, { id: a, productName: 'A', quantity: 1, unitPriceMinor: 1000 });
    svc.addItem(orderId, { id: b, productName: 'B', quantity: 1, unitPriceMinor: 2500 });
    svc.addItem(orderId, { id: c, productName: 'C', quantity: 1, unitPriceMinor: 600 });
  });

  afterEach(() => db.close());

  it('stores allocations and sends them in the same outbox event as the payment', () => {
    const id = randomUUID();
    svc.recordPayment(orderId, {
      id,
      methodType: 'card',
      amountMinor: 3500,
      allocations: alloc([
        [a, 1000],
        [b, 2500],
      ]),
    });

    expect(liveAllocs(id)).toEqual([
      { order_item_id: a, amount_minor: 1000 },
      { order_item_id: b, amount_minor: 2500 },
    ]);
    const ev = db
      .prepare(`SELECT payload FROM outbox WHERE event_type = 'order.payment_recorded.offline'`)
      .all() as Array<{ payload: string }>;
    expect(ev).toHaveLength(1);
    // Contract of cloud PR #165: exactly these keys carry the payment and its split.
    expect(JSON.parse(ev[0].payload)).toMatchObject({
      clientOrderId: orderId,
      clientPaymentId: id,
      locationId: 'l1',
      methodType: 'card',
      amountMinor: 3500,
      tipMinor: 0,
    });
    expect(JSON.parse(ev[0].payload).allocations).toEqual(
      alloc([
        [a, 1000],
        [b, 2500],
      ])
    );
  });

  it('omits allocations from the event when the payment has none (old behaviour)', () => {
    svc.recordPayment(orderId, { amountMinor: 500 });
    const ev = db
      .prepare(`SELECT payload FROM outbox WHERE event_type = 'order.payment_recorded.offline'`)
      .get() as { payload: string };
    expect(JSON.parse(ev.payload).allocations ?? []).toEqual([]);
  });

  it('refuses allocations that do not sum to the payment amount, writing nothing', () => {
    const id = randomUUID();
    const code = guardCode(() =>
      svc.recordPayment(orderId, { id, amountMinor: 1500, allocations: alloc([[a, 1000]]) })
    );
    expect(code).toBe('ALLOCATION_MISMATCH');
    expect(svc.getPaymentById(id)).toBeNull();
    expect(db.prepare('SELECT COUNT(*) c FROM local_payment_allocations').get()).toEqual({ c: 0 });
    expect(
      db
        .prepare(
          `SELECT COUNT(*) c FROM outbox WHERE event_type = 'order.payment_recorded.offline'`
        )
        .get()
    ).toEqual({ c: 0 });
  });

  it('refuses a repeated item inside one payment and non-positive or fractional amounts', () => {
    expect(
      guardCode(() =>
        svc.recordPayment(orderId, {
          amountMinor: 1000,
          allocations: alloc([
            [a, 500],
            [a, 500],
          ]),
        })
      )
    ).toBe('ALLOCATION_MISMATCH');
    expect(
      guardCode(() =>
        svc.recordPayment(orderId, {
          amountMinor: 1000,
          allocations: alloc([
            [a, 1000],
            [b, 0],
          ]),
        })
      )
    ).toBe('ALLOCATION_MISMATCH');
    expect(
      guardCode(() =>
        svc.recordPayment(orderId, {
          amountMinor: 1000,
          allocations: alloc([
            [a, 999.5],
            [b, 0.5],
          ]),
        })
      )
    ).toBe('ALLOCATION_MISMATCH');
  });

  it('refuses an item of another order, an unknown item and a voided item', () => {
    const other = randomUUID();
    svc.createOrder({
      id: other,
      tenantId: 't1',
      locationId: 'l1',
      type: 'dine_in',
      currency: 'RSD',
      businessDate: '2026-12-18',
    });
    const foreign = randomUUID();
    svc.addItem(other, { id: foreign, productName: 'X', quantity: 1, unitPriceMinor: 1000 });

    expect(
      guardCode(() =>
        svc.recordPayment(orderId, { amountMinor: 1000, allocations: alloc([[foreign, 1000]]) })
      )
    ).toBe('ALLOCATION_ITEM_INVALID');
    expect(
      guardCode(() =>
        svc.recordPayment(orderId, {
          amountMinor: 1000,
          allocations: alloc([[randomUUID(), 1000]]),
        })
      )
    ).toBe('ALLOCATION_ITEM_INVALID');

    svc.voidItem(orderId, c, { mayVoidPending: true, mayVoidSent: true, employeeAssertion: 'x' });
    expect(
      guardCode(() =>
        svc.recordPayment(orderId, { amountMinor: 600, allocations: alloc([[c, 600]]) })
      )
    ).toBe('ALLOCATION_ITEM_INVALID');
  });

  it('refuses a payment past what is left on the item, and records nothing', () => {
    svc.recordPayment(orderId, { amountMinor: 1000, allocations: alloc([[a, 1000]]) });
    // A is fully paid already: one more minor unit is over its remaining (0).
    const extra = randomUUID();
    expect(
      guardCode(() =>
        svc.recordPayment(orderId, { id: extra, amountMinor: 1, allocations: alloc([[a, 1]]) })
      )
    ).toBe('ALLOCATION_EXCEEDS_ITEM');
    expect(liveAllocs(extra)).toEqual([]);
    expect(svc.getItemBalances(orderId).find((r) => r.orderItemId === a)).toMatchObject({
      allocatedMinor: 1000,
      remainingMinor: 0,
    });

    // B (2500) shared: 1000 + 1500 fills it exactly, 1501 would pass it by one.
    svc.recordPayment(orderId, { amountMinor: 1000, allocations: alloc([[b, 1000]]) });
    expect(
      guardCode(() =>
        svc.recordPayment(orderId, { amountMinor: 1501, allocations: alloc([[b, 1501]]) })
      )
    ).toBe('ALLOCATION_EXCEEDS_ITEM');
    svc.recordPayment(orderId, { amountMinor: 1500, allocations: alloc([[b, 1500]]) });
    expect(svc.getItemBalances(orderId).find((r) => r.orderItemId === b)).toMatchObject({
      allocatedMinor: 2500,
      remainingMinor: 0,
    });
  });

  it('a payment without allocations lowers what the lines may still take, as in the cloud', () => {
    // 1500 paid on the bill without naming a line: the 4100 of lines share 2600.
    svc.recordPayment(orderId, { amountMinor: 1500 });
    const sum = svc.getItemBalances(orderId).reduce((n, r) => n + r.remainingMinor, 0);
    expect(sum).toBe(2600);
    // so a line cannot take its full price any more
    expect(
      guardCode(() =>
        svc.recordPayment(orderId, { amountMinor: 2500, allocations: alloc([[b, 2500]]) })
      )
    ).toBe('ALLOCATION_EXCEEDS_ITEM');
  });

  it('a voided payment gives its lines back in the balances (only captured rows count)', () => {
    const id = randomUUID();
    svc.recordPayment(orderId, { id, amountMinor: 1000, allocations: alloc([[a, 1000]]) });
    expect(svc.getItemBalances(orderId).find((r) => r.orderItemId === a)?.remainingMinor).toBe(0);
    svc.voidPayment(orderId, id, { employeeAssertion: 'x' });
    expect(svc.getItemBalances(orderId).find((r) => r.orderItemId === a)).toMatchObject({
      allocatedMinor: 0,
      remainingMinor: 1000,
    });
  });

  it('the same payment id with another amount or other items is a conflict, not a replay', () => {
    const id = randomUUID();
    svc.recordPayment(orderId, { id, amountMinor: 400, allocations: alloc([[a, 400]]) });
    // identical retry: still a quiet replay
    expect(
      guardCode(() =>
        svc.recordPayment(orderId, { id, amountMinor: 400, allocations: alloc([[a, 400]]) })
      )
    ).toBeUndefined();
    expect(
      guardCode(() =>
        svc.recordPayment(orderId, { id, amountMinor: 500, allocations: alloc([[a, 500]]) })
      )
    ).toBe('PAYMENT_ID_CONFLICT');
    expect(
      guardCode(() =>
        svc.recordPayment(orderId, { id, amountMinor: 400, allocations: alloc([[b, 400]]) })
      )
    ).toBe('PAYMENT_ID_CONFLICT');
    expect(liveAllocs(id)).toEqual([{ order_item_id: a, amount_minor: 400 }]);
  });

  it('an adopted bill carries the lines the cloud already charged, so they cannot be charged twice', () => {
    const adoptedId = randomUUID();
    const line1 = randomUUID();
    const line2 = randomUUID();
    const paymentId = randomUUID();
    svc.adoptFromCloud(
      {
        id: adoptedId,
        status: 'open',
        locationId: 'l1',
        tableId: null,
        areaId: null,
        currency: 'RSD',
        businessDate: '2026-12-27',
        totalMinor: 1500,
        paidMinor: 1000,
        adoptedByDeviceId: null,
        version: 'v1',
        items: [line1, line2].map((id, i) => ({
          id,
          productId: null,
          productName: 'P' + i,
          quantity: 1,
          unitPriceMinor: i === 0 ? 1000 : 500,
          lineTotalMinor: i === 0 ? 1000 : 500,
          status: 'sent',
          note: null,
          modifiers: [],
        })),
        payments: [
          {
            id: paymentId,
            methodType: 'cash',
            status: 'captured',
            amountMinor: 1000,
            allocations: [{ orderItemId: line1, amountMinor: 1000 }],
          },
        ],
      } as any,
      { tenantId: 't1', locationId: 'l1' }
    );
    expect(svc.getItemBalances(adoptedId).find((r) => r.orderItemId === line1)).toMatchObject({
      allocatedMinor: 1000,
      remainingMinor: 0,
    });
    expect(
      guardCode(() =>
        svc.recordPayment(adoptedId, { amountMinor: 100, allocations: alloc([[line1, 100]]) })
      )
    ).toBe('ALLOCATION_EXCEEDS_ITEM');
    expect(svc.getAllocations(paymentId)).toEqual([{ orderItemId: line1, amountMinor: 1000 }]);
  });

  it('frees the item again when its payment is voided', () => {
    const id = randomUUID();
    svc.recordPayment(orderId, { id, amountMinor: 1000, allocations: alloc([[a, 1000]]) });
    svc.voidPayment(orderId, id, { employeeAssertion: 'x' });
    expect(
      guardCode(() =>
        svc.recordPayment(orderId, { amountMinor: 1000, allocations: alloc([[a, 1000]]) })
      )
    ).toBeUndefined();
  });

  it('closes with every item covered to the last minor unit when all payments are by item', () => {
    svc.recordPayment(orderId, {
      amountMinor: 1600,
      allocations: alloc([
        [a, 1000],
        [c, 600],
      ]),
    });
    const last = svc.recordPayment(orderId, {
      amountMinor: 2500,
      allocations: alloc([[b, 2500]]),
    })!;

    expect(last.summary.closed).toBe(true);
    expect(last.summary.paidMinor).toBe(last.summary.totalMinor);
    const covered = db
      .prepare(
        `SELECT i.id, i.line_total_minor AS total, COALESCE(SUM(pa.amount_minor), 0) AS paid
         FROM local_order_items i
         LEFT JOIN local_payment_allocations pa ON pa.order_item_id = i.id
         LEFT JOIN local_payments p ON p.id = pa.payment_id AND p.status = 'captured'
         WHERE i.local_order_id = ? GROUP BY i.id`
      )
      .all(orderId) as Array<{ total: number; paid: number }>;
    expect(covered.every((r) => r.paid === r.total)).toBe(true);
  });

  it('keeps the total guard for allocated payments: overpayment is still refused', () => {
    // Allocation is fine per item, but the amount still has to fit the bill's remainder.
    svc.recordPayment(orderId, { amountMinor: 3000 }); // by amount, 1100 left
    expect(
      guardCode(() =>
        svc.recordPayment(orderId, { amountMinor: 2500, allocations: alloc([[b, 2500]]) })
      )
    ).toBe('OVERPAYMENT');
  });

  it('is idempotent on the payment id: no second allocation set, no second outbox row', () => {
    const id = randomUUID();
    const input = { id, amountMinor: 1000, allocations: alloc([[a, 1000]]) };
    svc.recordPayment(orderId, input);
    svc.recordPayment(orderId, input);
    expect(liveAllocs(id)).toHaveLength(1);
    expect(
      db
        .prepare(
          `SELECT COUNT(*) c FROM outbox WHERE event_type = 'order.payment_recorded.offline'`
        )
        .get()
    ).toEqual({ c: 1 });
  });

  it('refuses to void an item that has a live allocation until its payment is voided', () => {
    const id = randomUUID();
    svc.recordPayment(orderId, { id, amountMinor: 1000, allocations: alloc([[a, 1000]]) });
    const voidInput = { mayVoidPending: true, mayVoidSent: true, employeeAssertion: 'x' };
    const outboxBefore = db.prepare('SELECT COUNT(*) c FROM outbox').get();
    expect(guardCode(() => svc.voidItem(orderId, a, voidInput))).toBe('ITEM_HAS_PAYMENT');
    // Refused before any write: item still live, no item_voided event for the cloud to dead-letter.
    expect(svc.getItemById(a)!.status).not.toBe('voided');
    expect(db.prepare('SELECT COUNT(*) c FROM outbox').get()).toEqual(outboxBefore);
    expect(
      db
        .prepare(`SELECT COUNT(*) c FROM outbox WHERE event_type = 'order.item_voided.offline'`)
        .get()
    ).toEqual({ c: 0 });
    // A voided payment does not count.
    svc.voidPayment(orderId, id, { employeeAssertion: 'x' });
    expect(guardCode(() => svc.voidItem(orderId, a, voidInput))).toBeUndefined();
  });

  it('refuses the item void even when the payment is partial (overshoot-sized or not)', () => {
    svc.recordPayment(orderId, { amountMinor: 1, allocations: alloc([[a, 1]]) });
    expect(
      guardCode(() =>
        svc.voidItem(orderId, a, {
          mayVoidPending: true,
          mayVoidSent: true,
          employeeAssertion: 'x',
        })
      )
    ).toBe('ITEM_HAS_PAYMENT');
  });

  it('reports per-item balances', () => {
    svc.recordPayment(orderId, {
      amountMinor: 1300,
      allocations: alloc([
        [a, 1000],
        [c, 300],
      ]),
    });
    const balances = svc.getItemBalances(orderId);
    expect(balances.find((r) => r.orderItemId === a)).toMatchObject({
      lineTotalMinor: 1000,
      allocatedMinor: 1000,
      remainingMinor: 0,
    });
    expect(balances.find((r) => r.orderItemId === b)).toMatchObject({
      lineTotalMinor: 2500,
      allocatedMinor: 0,
      remainingMinor: 2500,
    });
    expect(balances.find((r) => r.orderItemId === c)).toMatchObject({
      lineTotalMinor: 600,
      allocatedMinor: 300,
      remainingMinor: 300,
    });
  });
});

describe('split by item: POST /orders/:id/payments', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let headers: Record<string, string>;
  let orderId: string;
  let itemId: string;

  beforeEach(async () => {
    db = makeDb();
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES ('dev-split', 'site-split', 'POS', ?, 't-split', 'l-split', 'active')`
    ).run(sha256Hex(credential));
    headers = { 'x-device-id': 'dev-split', 'x-device-credential': credential };
    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger);
    registerOrderRoutes(
      app,
      new LocalOrderService(db, logger),
      logger,
      new EmployeeAssertionVerifier({
        publicKey: undefined,
        now: () => new Date(),
        logger,
        observeIssuedAt: () => {},
      })
    );
    orderId = randomUUID();
    itemId = randomUUID();
    await app.inject({
      method: 'POST',
      url: '/orders',
      headers,
      payload: { id: orderId, tenantId: 't-split', locationId: 'l-split' },
    });
    const added = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items`,
      headers,
      payload: {
        id: itemId,
        productId: randomUUID(),
        productName: 'Pivo',
        quantity: 2,
        unitPriceMinor: 400,
      },
    });
    expect(added.statusCode).toBe(201);
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('accepts allocations, echoes them and shows item balances in the summary', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/payments`,
      headers,
      payload: { amountMinor: 400, allocations: [{ orderItemId: itemId, amountMinor: 400 }] },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.allocations).toEqual([{ orderItemId: itemId, amountMinor: 400 }]);
    expect(body.summary.itemBalances).toEqual([
      { orderItemId: itemId, lineTotalMinor: 800, allocatedMinor: 400, remainingMinor: 400 },
    ]);
  });

  it('serves the same balances on GET /orders/:id/item-balances (cloud shape)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/orders/${orderId}/item-balances`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      { orderItemId: itemId, lineTotalMinor: 800, allocatedMinor: 0, remainingMinor: 800 },
    ]);
    const none = await app.inject({ method: 'GET', url: '/orders/nope/item-balances', headers });
    expect(none.statusCode).toBe(404);
  });

  it('does not serve another tenant order on GET /orders/:id/item-balances', async () => {
    const foreign = randomUUID();
    new LocalOrderService(db, logger).createOrder({
      id: foreign,
      tenantId: 'other-tenant',
      locationId: 'l-other',
      type: 'dine_in',
      currency: 'RSD',
      businessDate: '2026-12-27',
    });
    const res = await app.inject({
      method: 'GET',
      url: `/orders/${foreign}/item-balances`,
      headers,
    });
    expect(res.statusCode).toBe(404);
  });

  it('answers 409 ALLOCATION_EXCEEDS_ITEM past the item remaining over HTTP', async () => {
    // A second line keeps the ORDER remainder above the amount, so only the item ceiling can refuse.
    const second = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items`,
      headers,
      payload: {
        id: randomUUID(),
        productId: randomUUID(),
        productName: 'Kafa',
        quantity: 1,
        unitPriceMinor: 400,
      },
    });
    expect(second.statusCode).toBe(201);
    const pay = (amountMinor: number) =>
      app.inject({
        method: 'POST',
        url: `/orders/${orderId}/payments`,
        headers,
        payload: { amountMinor, allocations: [{ orderItemId: itemId, amountMinor }] },
      });
    expect((await pay(800)).statusCode).toBe(201); // the first line is now fully paid
    const res = await pay(100);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('ALLOCATION_EXCEEDS_ITEM');
  });

  it('answers 409 ORDER_CLOSED once the bill is paid in full', async () => {
    const pay = (amountMinor: number) =>
      app.inject({
        method: 'POST',
        url: `/orders/${orderId}/payments`,
        headers,
        payload: { amountMinor, allocations: [{ orderItemId: itemId, amountMinor }] },
      });
    expect((await pay(800)).statusCode).toBe(201);
    const second = await pay(100);
    expect(second.statusCode).toBe(409);
  });

  it('rejects a malformed allocation (fractional amount) as 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/payments`,
      headers,
      payload: { amountMinor: 400, allocations: [{ orderItemId: itemId, amountMinor: 399.5 }] },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('closing without payment (aligned with cloud close claim)', () => {
  let db: Database.Database;
  let svc: LocalOrderService;
  let orderId: string;
  const voidInput = { mayVoidPending: true, mayVoidSent: true, employeeAssertion: 'x' };

  beforeEach(() => {
    db = makeDb();
    svc = new LocalOrderService(db, logger);
    orderId = randomUUID();
    svc.createOrder({
      id: orderId,
      tenantId: 't1',
      locationId: 'l1',
      type: 'dine_in',
      currency: 'RSD',
      businessDate: '2026-12-19',
    });
  });
  afterEach(() => db.close());

  it('closes an unpaid bill whose total fell to 0 while an active item remains', () => {
    const priced = randomUUID();
    svc.addItem(orderId, { id: priced, productName: 'Piće', quantity: 1, unitPriceMinor: 500 });
    svc.addItem(orderId, { productName: 'Gratis', quantity: 1, unitPriceMinor: 0 });
    const res = svc.voidItem(orderId, priced, voidInput)!;
    expect(res.summary.totalMinor).toBe(0);
    expect(res.summary.closed).toBe(true);
  });

  it('does not close when the last item was voided (nothing active remains)', () => {
    const only = randomUUID();
    svc.addItem(orderId, { id: only, productName: 'Piće', quantity: 1, unitPriceMinor: 500 });
    expect(svc.voidItem(orderId, only, voidInput)!.summary.closed).toBe(false);
  });

  it('does not close an unpaid bill that still has a positive total', () => {
    const x = randomUUID();
    svc.addItem(orderId, { id: x, productName: 'A', quantity: 1, unitPriceMinor: 500 });
    svc.addItem(orderId, { productName: 'B', quantity: 1, unitPriceMinor: 700 });
    expect(svc.voidItem(orderId, x, voidInput)!.summary.closed).toBe(false);
  });

  it('does not close on adding a 0-price item to a fresh bill', () => {
    svc.addItem(orderId, { productName: 'Gratis', quantity: 1, unitPriceMinor: 0 });
    expect(svc.getPaymentSummary(orderId)!.closed).toBe(false);
  });
});
