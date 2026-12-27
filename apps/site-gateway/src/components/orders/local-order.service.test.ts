import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { LocalOrderService, type CreateLocalOrderInput } from './local-order.service.js';

/** Stand-in for the verified header the route passes; the service only carries it. */
const ASSERTED = { employeeAssertion: 'signed-assertion-placeholder' };

function makeLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as any;
}

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

function baseInput(overrides: Partial<CreateLocalOrderInput> = {}): CreateLocalOrderInput {
  return {
    tenantId: 'tenant-1',
    locationId: 'loc-1',
    employeeId: 'emp-1',
    type: 'dine_in',
    currency: 'RSD',
    businessDate: '2026-08-18',
    ...overrides,
  };
}

/** One item whose line total is `total`, so payments have a remainder to settle against. */
function seedItem(service: LocalOrderService, orderId: string, total: number): void {
  service.addItem(orderId, { productName: 'Stavka', quantity: 1, unitPriceMinor: total });
}

describe('LocalOrderService', () => {
  let db: Database.Database;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    db = makeDb();
    logger = makeLogger();
  });

  afterEach(() => {
    db.close();
  });

  describe('createOrder', () => {
    it('writes a local_orders row and an outbox row in the same transaction', () => {
      const service = new LocalOrderService(db, logger);
      const order = service.createOrder(baseInput({ id: 'client-order-1' }));

      expect(order.id).toBe('client-order-1');
      expect(order.tenant_id).toBe('tenant-1');
      expect(order.location_id).toBe('loc-1');
      expect(order.local_sequence).toBe(1);

      const outboxRows = db
        .prepare(`SELECT * FROM outbox WHERE aggregate_type = 'order' AND aggregate_id = ?`)
        .all('client-order-1') as Array<{ event_type: string; payload: string }>;
      expect(outboxRows).toHaveLength(1);
      expect(outboxRows[0].event_type).toBe('order.created.offline');
      const payload = JSON.parse(outboxRows[0].payload);
      expect(payload).toMatchObject({
        clientOrderId: 'client-order-1',
        tenantId: 'tenant-1',
        locationId: 'loc-1',
        employeeId: 'emp-1',
      });
    });

    describe('createdAt in the order.created.offline payload', () => {
      const payloadOf = (orderId: string) =>
        JSON.parse(
          (
            db
              .prepare(`SELECT payload FROM outbox WHERE aggregate_id = ? AND event_type = ?`)
              .get(orderId, 'order.created.offline') as { payload: string }
          ).payload
        );

      it('is the moment the order was made, ISO with Z, from the injected clock', () => {
        let nowMs = Date.parse('2026-12-27T10:00:00.123Z');
        const service = new LocalOrderService(db, logger, { now: () => new Date(nowMs) });
        service.createOrder(baseInput({ id: 'o-1' }));

        expect(payloadOf('o-1').createdAt).toBe('2026-12-27T10:00:00.123Z');

        // Sending later changes nothing: the value was fixed when the order was written.
        nowMs += 3 * 60 * 60 * 1000;
        expect(payloadOf('o-1').createdAt).toBe('2026-12-27T10:00:00.123Z');
      });

      it('is stored once: a repeated create with the same id does not queue or restamp it', () => {
        let nowMs = Date.parse('2026-12-27T10:00:00.000Z');
        const service = new LocalOrderService(db, logger, { now: () => new Date(nowMs) });
        service.createOrder(baseInput({ id: 'o-2' }));
        nowMs += 60_000;
        service.createOrder(baseInput({ id: 'o-2' }));

        const rows = db
          .prepare(`SELECT payload FROM outbox WHERE aggregate_id = 'o-2'`)
          .all() as Array<{ payload: string }>;
        expect(rows).toHaveLength(1);
        expect(JSON.parse(rows[0].payload).createdAt).toBe('2026-12-27T10:00:00.000Z');
      });
    });

    it('leaves no local_orders row and no outbox row if the write fails (transactional)', () => {
      const service = new LocalOrderService(db, logger);
      // Force a failure inside the transaction by dropping the outbox table.
      db.exec('DROP TABLE outbox');

      expect(() => service.createOrder(baseInput({ id: 'client-order-fail' }))).toThrow();

      const row = db.prepare('SELECT * FROM local_orders WHERE id = ?').get('client-order-fail');
      expect(row).toBeUndefined();
    });

    it('generates a client id when none is supplied', () => {
      const service = new LocalOrderService(db, logger);
      const order = service.createOrder(baseInput());
      expect(order.id).toBeTruthy();
      expect(order.id.length).toBeGreaterThan(0);
    });

    it('is idempotent: creating twice with the same client id returns the same order and enqueues only one outbox event', () => {
      const service = new LocalOrderService(db, logger);
      const first = service.createOrder(baseInput({ id: 'client-order-2' }));
      const second = service.createOrder(
        baseInput({ id: 'client-order-2', note: 'different note ignored' })
      );

      expect(second.id).toBe(first.id);
      expect(second.note).toBe(first.note);

      const orderCount = db
        .prepare('SELECT COUNT(*) AS c FROM local_orders WHERE id = ?')
        .get('client-order-2') as {
        c: number;
      };
      expect(orderCount.c).toBe(1);

      const outboxCount = db
        .prepare(
          `SELECT COUNT(*) AS c FROM outbox WHERE aggregate_type = 'order' AND aggregate_id = ?`
        )
        .get('client-order-2') as { c: number };
      expect(outboxCount.c).toBe(1);
    });

    it('assigns increasing local_sequence numbers scoped to (location, business_date)', () => {
      const service = new LocalOrderService(db, logger);
      const first = service.createOrder(baseInput({ id: 'order-a' }));
      const second = service.createOrder(baseInput({ id: 'order-b' }));
      const otherLocation = service.createOrder(baseInput({ id: 'order-c', locationId: 'loc-2' }));

      expect(first.local_sequence).toBe(1);
      expect(second.local_sequence).toBe(2);
      expect(otherLocation.local_sequence).toBe(1);
    });
  });

  describe('addItem', () => {
    it('writes a local_order_items row and an order.item_added.offline outbox row in the same transaction', () => {
      const service = new LocalOrderService(db, logger);
      service.createOrder(baseInput({ id: 'order-1' }));

      const result = service.addItem('order-1', {
        id: 'item-1',
        productId: 'prod-1',
        productName: 'Espresso',
        quantity: 2,
        unitPriceMinor: 25000,
        kitchenStation: 'bar',
        employeeId: 'emp-1',
      });

      expect(result).not.toBeNull();
      expect(result!.items).toHaveLength(1);
      expect(result!.items[0]).toMatchObject({
        id: 'item-1',
        local_order_id: 'order-1',
        product_id: 'prod-1',
        product_name: 'Espresso',
        quantity: 2,
        unit_price_minor: 25000,
        line_total_minor: 50000,
        status: 'pending',
        kitchen_station: 'bar',
      });

      const outboxRows = db
        .prepare(
          `SELECT * FROM outbox WHERE event_type = 'order.item_added.offline' AND aggregate_id = ?`
        )
        .all('order-1') as Array<{ payload: string }>;
      expect(outboxRows).toHaveLength(1);
      const payload = JSON.parse(outboxRows[0].payload);
      expect(payload).toMatchObject({
        clientOrderId: 'order-1',
        clientItemId: 'item-1',
        productId: 'prod-1',
        productName: 'Espresso',
        quantity: 2,
        unitPriceMinor: 25000,
        kitchenStation: 'bar',
        employeeId: 'emp-1',
      });
    });

    it('returns null for an unknown order id (route maps this to 404)', () => {
      const service = new LocalOrderService(db, logger);
      const result = service.addItem('nope', {
        productName: 'Espresso',
        quantity: 1,
        unitPriceMinor: 25000,
      });
      expect(result).toBeNull();
    });

    it('is idempotent: adding the same item id twice enqueues only one outbox event and does not duplicate the row', () => {
      const service = new LocalOrderService(db, logger);
      service.createOrder(baseInput({ id: 'order-2' }));

      service.addItem('order-2', {
        id: 'item-x',
        productName: 'Espresso',
        quantity: 1,
        unitPriceMinor: 25000,
      });
      const second = service.addItem('order-2', {
        id: 'item-x',
        productName: 'Espresso (different name ignored)',
        quantity: 5,
        unitPriceMinor: 99,
      });

      expect(second!.items).toHaveLength(1);
      expect(second!.items[0].quantity).toBe(1); // first write wins, second is a no-op

      const outboxCount = db
        .prepare(
          `SELECT COUNT(*) AS c FROM outbox WHERE event_type = 'order.item_added.offline' AND aggregate_id = ?`
        )
        .get('order-2') as { c: number };
      expect(outboxCount.c).toBe(1);
    });

    it('leaves no item row and no outbox row if the write fails (transactional)', () => {
      const service = new LocalOrderService(db, logger);
      service.createOrder(baseInput({ id: 'order-3' }));
      db.exec('DROP TABLE outbox');

      expect(() =>
        service.addItem('order-3', {
          id: 'item-fail',
          productName: 'Espresso',
          quantity: 1,
          unitPriceMinor: 25000,
        })
      ).toThrow();

      const row = db.prepare('SELECT * FROM local_order_items WHERE id = ?').get('item-fail');
      expect(row).toBeUndefined();
    });
  });

  describe('addItem — modifiers and note (v12)', () => {
    it('stores modifiers and note and prices the line like the cloud: (unit + Σ delta×qty) × quantity', () => {
      const service = new LocalOrderService(db, logger);
      service.createOrder(baseInput({ id: 'order-mod-1' }));
      const result = service.addItem('order-mod-1', {
        productId: 'p-cap',
        productName: 'Kapučino',
        quantity: 2,
        unitPriceMinor: 25000,
        modifiers: [
          { modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, quantity: 1 },
          { modifierId: 'm-m', name: 'Srednja', priceDeltaMinor: 10000, quantity: 1 },
        ],
        note: 'Bez šećera',
      })!;
      const item = result.items[0];
      expect(item.line_total_minor).toBe((25000 + 5000 + 10000) * 2);
      expect(JSON.parse(item.modifiers_json)).toEqual([
        { modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, quantity: 1 },
        { modifierId: 'm-m', name: 'Srednja', priceDeltaMinor: 10000, quantity: 1 },
      ]);
      expect(item.note).toBe('Bez šećera');
    });

    it('carries modifiers and note in the order.item_added.offline outbox payload', () => {
      const service = new LocalOrderService(db, logger);
      service.createOrder(baseInput({ id: 'order-mod-2' }));
      service.addItem('order-mod-2', {
        productName: 'Kapučino',
        quantity: 1,
        unitPriceMinor: 25000,
        modifiers: [{ modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, quantity: 1 }],
        note: 'Bez šećera',
      });
      const row = db
        .prepare(
          `SELECT payload FROM outbox WHERE event_type = 'order.item_added.offline' AND aggregate_id = ?`
        )
        .get('order-mod-2') as { payload: string };
      const payload = JSON.parse(row.payload);
      expect(payload.modifiers).toEqual([
        { modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, quantity: 1 },
      ]);
      expect(payload.note).toBe('Bez šećera');
    });

    it('keeps an item without modifiers exactly as before (empty list, null note, plain total)', () => {
      const service = new LocalOrderService(db, logger);
      service.createOrder(baseInput({ id: 'order-mod-3' }));
      const item = service.addItem('order-mod-3', {
        productName: 'Espresso',
        quantity: 3,
        unitPriceMinor: 18000,
      })!.items[0];
      expect(item.line_total_minor).toBe(54000);
      expect(item.modifiers_json).toBe('[]');
      expect(item.note).toBeNull();
    });
  });

  describe('sendToKitchen', () => {
    it('marks pending items sent and writes an order.sent_to_kitchen.offline outbox row with the pending item ids', () => {
      const service = new LocalOrderService(db, logger);
      service.createOrder(baseInput({ id: 'order-4' }));
      service.addItem('order-4', {
        id: 'item-1',
        productName: 'Espresso',
        quantity: 1,
        unitPriceMinor: 25000,
      });
      service.addItem('order-4', {
        id: 'item-2',
        productName: 'Tea',
        quantity: 1,
        unitPriceMinor: 15000,
      });

      const result = service.sendToKitchen('order-4', { employeeId: 'emp-1' });

      expect(result).not.toBeNull();
      expect(result!.items.every((i) => i.status === 'sent')).toBe(true);

      const outboxRows = db
        .prepare(
          `SELECT * FROM outbox WHERE event_type = 'order.sent_to_kitchen.offline' AND aggregate_id = ?`
        )
        .all('order-4') as Array<{ payload: string }>;
      expect(outboxRows).toHaveLength(1);
      const payload = JSON.parse(outboxRows[0].payload);
      expect(payload.clientOrderId).toBe('order-4');
      expect(payload.employeeId).toBe('emp-1');
      expect(new Set(payload.itemIds)).toEqual(new Set(['item-1', 'item-2']));
    });

    it('returns null for an unknown order id', () => {
      const service = new LocalOrderService(db, logger);
      expect(service.sendToKitchen('nope', {})).toBeNull();
    });

    it('is a no-op (no outbox row) when nothing is pending', () => {
      const service = new LocalOrderService(db, logger);
      service.createOrder(baseInput({ id: 'order-5' }));

      const result = service.sendToKitchen('order-5', {});
      expect(result).toEqual({ order: expect.objectContaining({ id: 'order-5' }), items: [] });

      const outboxCount = db
        .prepare(
          `SELECT COUNT(*) AS c FROM outbox WHERE event_type = 'order.sent_to_kitchen.offline' AND aggregate_id = ?`
        )
        .get('order-5') as { c: number };
      expect(outboxCount.c).toBe(0);
    });

    it('only re-sends newly-pending items on a second call, leaving already-sent items untouched', () => {
      const service = new LocalOrderService(db, logger);
      service.createOrder(baseInput({ id: 'order-6' }));
      service.addItem('order-6', {
        id: 'item-1',
        productName: 'Espresso',
        quantity: 1,
        unitPriceMinor: 25000,
      });
      service.sendToKitchen('order-6', { employeeId: 'emp-1' });

      service.addItem('order-6', {
        id: 'item-2',
        productName: 'Tea',
        quantity: 1,
        unitPriceMinor: 15000,
      });
      service.sendToKitchen('order-6', { employeeId: 'emp-1' });

      const outboxRows = db
        .prepare(
          `SELECT payload FROM outbox WHERE event_type = 'order.sent_to_kitchen.offline' AND aggregate_id = ? ORDER BY created_at ASC`
        )
        .all('order-6') as Array<{ payload: string }>;
      expect(outboxRows).toHaveLength(2);
      expect(JSON.parse(outboxRows[0].payload).itemIds).toEqual(['item-1']);
      expect(JSON.parse(outboxRows[1].payload).itemIds).toEqual(['item-2']);
    });
  });

  describe('recordPayment', () => {
    it('writes a local_payments row and an order.payment_recorded.offline outbox row in the same transaction', () => {
      const service = new LocalOrderService(db, logger);
      service.createOrder(baseInput({ id: 'order-pay-1' }));
      seedItem(service, 'order-pay-1', 100000);

      const result = service.recordPayment('order-pay-1', {
        id: 'payment-1',
        amountMinor: 100000,
        tipMinor: 500,
        employeeId: 'emp-1',
      });

      expect(result).not.toBeNull();
      expect(result!.payment).toMatchObject({
        id: 'payment-1',
        local_order_id: 'order-pay-1',
        tenant_id: 'tenant-1',
        location_id: 'loc-1',
        method_type: 'cash',
        amount_minor: 100000,
        tip_minor: 500,
        currency: 'RSD',
        employee_id: 'emp-1',
      });

      const outboxRows = db
        .prepare(
          `SELECT * FROM outbox WHERE event_type = 'order.payment_recorded.offline' AND aggregate_id = ?`
        )
        .all('order-pay-1') as Array<{ payload: string }>;
      expect(outboxRows).toHaveLength(1);
      const payload = JSON.parse(outboxRows[0].payload);
      expect(payload).toMatchObject({
        clientOrderId: 'order-pay-1',
        clientPaymentId: 'payment-1',
        tenantId: 'tenant-1',
        locationId: 'loc-1',
        methodType: 'cash',
        amountMinor: 100000,
        tipMinor: 500,
        currency: 'RSD',
        employeeId: 'emp-1',
      });
    });

    it('returns null for an unknown order id (route maps this to 404)', () => {
      const service = new LocalOrderService(db, logger);
      expect(service.recordPayment('nope', { amountMinor: 100 })).toBeNull();
    });

    it('is idempotent: recording with the same payment id twice enqueues only one outbox event and does not duplicate the row', () => {
      const service = new LocalOrderService(db, logger);
      service.createOrder(baseInput({ id: 'order-pay-2' }));
      seedItem(service, 'order-pay-2', 100000);

      service.recordPayment('order-pay-2', { id: 'payment-x', amountMinor: 100000 });
      // The same request again is a quiet replay.
      const second = service.recordPayment('order-pay-2', { id: 'payment-x', amountMinor: 100000 });
      expect(second!.payment.amount_minor).toBe(100000);
      // The same id with another amount is a conflict, not a replay (a 201 would tell the till
      // its new amount was recorded when it was not).
      expect(() =>
        service.recordPayment('order-pay-2', { id: 'payment-x', amountMinor: 999999 })
      ).toThrowError(expect.objectContaining({ code: 'PAYMENT_ID_CONFLICT' }));

      const paymentCount = db
        .prepare('SELECT COUNT(*) AS c FROM local_payments WHERE id = ?')
        .get('payment-x') as { c: number };
      expect(paymentCount.c).toBe(1);

      const outboxCount = db
        .prepare(
          `SELECT COUNT(*) AS c FROM outbox WHERE event_type = 'order.payment_recorded.offline' AND aggregate_id = ?`
        )
        .get('order-pay-2') as { c: number };
      expect(outboxCount.c).toBe(1);
    });

    it('leaves no payment row and no outbox row if the write fails (transactional)', () => {
      const service = new LocalOrderService(db, logger);
      service.createOrder(baseInput({ id: 'order-pay-3' }));
      seedItem(service, 'order-pay-3', 100000);
      db.exec('DROP TABLE outbox');

      expect(() =>
        service.recordPayment('order-pay-3', { id: 'payment-fail', amountMinor: 100000 })
      ).toThrow();

      const row = db.prepare('SELECT * FROM local_payments WHERE id = ?').get('payment-fail');
      expect(row).toBeUndefined();
    });

    it('defaults currency to the order currency and methodType to cash when omitted', () => {
      const service = new LocalOrderService(db, logger);
      service.createOrder(baseInput({ id: 'order-pay-4', currency: 'EUR' }));
      seedItem(service, 'order-pay-4', 500);

      const result = service.recordPayment('order-pay-4', { id: 'payment-4', amountMinor: 500 });

      expect(result!.payment.currency).toBe('EUR');
      expect(result!.payment.method_type).toBe('cash');
    });

    it('generates a client payment id when none is supplied', () => {
      const service = new LocalOrderService(db, logger);
      service.createOrder(baseInput({ id: 'order-pay-5' }));
      seedItem(service, 'order-pay-5', 500);
      const result = service.recordPayment('order-pay-5', { amountMinor: 500 });
      expect(result!.payment.id).toBeTruthy();
    });
  });

  describe('split bill guards and void (v13)', () => {
    let service: LocalOrderService;
    let seq = 0;

    beforeEach(() => {
      service = new LocalOrderService(db, logger);
    });

    function seedOrderWithItems(total: number): string {
      const id = `split-order-${++seq}`;
      service.createOrder(baseInput({ id }));
      seedItem(service, id, total);
      return id;
    }

    function countOutbox(eventType: string): number {
      return (
        db.prepare('SELECT COUNT(*) AS c FROM outbox WHERE event_type = ?').get(eventType) as {
          c: number;
        }
      ).c;
    }

    it('rejects a second payment beyond the remainder', () => {
      const orderId = seedOrderWithItems(10000);
      service.recordPayment(orderId, { amountMinor: 6000, methodType: 'cash' });
      expect(() =>
        service.recordPayment(orderId, { amountMinor: 4001, methodType: 'card' })
      ).toThrow(expect.objectContaining({ code: 'OVERPAYMENT', remainingMinor: 4000 }));
      expect(service.getPaymentSummary(orderId)).toMatchObject({
        paidMinor: 6000,
        remainingMinor: 4000,
        closed: false,
      });
      expect(countOutbox('order.payment_recorded.offline')).toBe(1);
    });

    it('closes the order when captured sum reaches the total, mixed tenders', () => {
      const orderId = seedOrderWithItems(10000);
      service.recordPayment(orderId, { amountMinor: 3334, methodType: 'cash' });
      const r = service.recordPayment(orderId, {
        amountMinor: 6666,
        methodType: 'card',
        reference: 'kartica;last4=1234',
      })!;
      expect(r.summary).toMatchObject({ paidMinor: 10000, remainingMinor: 0, closed: true });
      expect(r.summary.payments.map((p) => p.method_type)).toEqual(['cash', 'card']);
    });

    it('rejects any payment once closed', () => {
      const orderId = seedOrderWithItems(500);
      service.recordPayment(orderId, { amountMinor: 500 });
      expect(() => service.recordPayment(orderId, { amountMinor: 1 })).toThrow(
        expect.objectContaining({ code: 'ORDER_CLOSED' })
      );
    });

    it('replay after close returns existing', () => {
      const orderId = seedOrderWithItems(500);
      const first = service.recordPayment(orderId, { id: 'pay-a', amountMinor: 500 })!;
      const again = service.recordPayment(orderId, { id: 'pay-a', amountMinor: 500 })!;
      expect(again.payment.id).toBe(first.payment.id);
      expect(countOutbox('order.payment_recorded.offline')).toBe(1);
    });

    it('voids a payment before close, restores remainder, writes outbox', () => {
      const orderId = seedOrderWithItems(10000);
      const p = service.recordPayment(orderId, { amountMinor: 4000, methodType: 'card' })!;
      const v = service.voidPayment(orderId, p.payment.id, {
        ...ASSERTED,
        reason: 'Pogrešan iznos',
      })!;
      expect(v.payment.status).toBe('voided');
      expect(v.summary).toMatchObject({ paidMinor: 0, remainingMinor: 10000, payments: [] });
      expect(countOutbox('order.payment_voided.offline')).toBe(1);
      // idempotent second void: no second event
      service.voidPayment(orderId, p.payment.id, ASSERTED);
      expect(countOutbox('order.payment_voided.offline')).toBe(1);
    });

    it('refuses void after close', () => {
      const orderId = seedOrderWithItems(500);
      const p = service.recordPayment(orderId, { amountMinor: 500 })!;
      expect(() => service.voidPayment(orderId, p.payment.id, ASSERTED)).toThrow(
        expect.objectContaining({ code: 'ORDER_CLOSED' })
      );
      expect(countOutbox('order.payment_voided.offline')).toBe(0);
    });

    it('void of an unknown payment throws PAYMENT_NOT_FOUND; unknown order returns null', () => {
      const orderId = seedOrderWithItems(500);
      expect(() => service.voidPayment(orderId, 'nope', ASSERTED)).toThrow(
        expect.objectContaining({ code: 'PAYMENT_NOT_FOUND' })
      );
      expect(service.voidPayment('no-order', 'nope', ASSERTED)).toBeNull();
    });

    it('refuses a payment id already used on another order without echoing that payment', () => {
      const a = seedOrderWithItems(500);
      const b = seedOrderWithItems(500);
      service.recordPayment(a, { id: 'pay-shared', amountMinor: 200 });
      let caught: unknown;
      try {
        service.recordPayment(b, { id: 'pay-shared', amountMinor: 200 });
      } catch (e) {
        caught = e;
      }
      expect(caught).toMatchObject({ code: 'PAYMENT_ID_CONFLICT' });
      expect(JSON.stringify(caught)).not.toContain(a);
      expect(service.getPaymentSummary(b)).toMatchObject({ paidMinor: 0, payments: [] });
      expect(countOutbox('order.payment_recorded.offline')).toBe(1);
    });

    it('void claim re-checks closed state inside the transaction', () => {
      const orderId = seedOrderWithItems(10000);
      const p = service.recordPayment(orderId, { amountMinor: 4000 })!;
      // Close the order behind the service's back: the guarding UPDATE must still refuse.
      const realGetById = service.getById.bind(service);
      let calls = 0;
      service.getById = ((id: string, opts?: { tenantId?: string }) => {
        const row = realGetById(id, opts);
        if (++calls === 1) {
          db.prepare(`UPDATE local_orders SET closed_at = datetime('now') WHERE id = ?`).run(id);
        }
        return row;
      }) as typeof service.getById;
      expect(() => service.voidPayment(orderId, p.payment.id, ASSERTED)).toThrow(
        expect.objectContaining({ code: 'ORDER_CLOSED' })
      );
      expect(service.getPaymentById(p.payment.id)!.status).toBe('captured');
      expect(countOutbox('order.payment_voided.offline')).toBe(0);
    });

    it('rejects adding items to a paid order (ruling R2)', () => {
      const orderId = seedOrderWithItems(500);
      service.recordPayment(orderId, { amountMinor: 500 });
      expect(() =>
        service.addItem(orderId, { productName: 'Kasno', quantity: 1, unitPriceMinor: 100 })
      ).toThrow(expect.objectContaining({ code: 'ORDER_CLOSED' }));
      expect(service.getPaymentSummary(orderId)!.totalMinor).toBe(500);
    });
  });

  describe('getById / isSynced', () => {
    it('returns null for an unknown id', () => {
      const service = new LocalOrderService(db, logger);
      expect(service.getById('nope')).toBeNull();
    });

    it('is not synced until the outbox row is marked processed', () => {
      const service = new LocalOrderService(db, logger);
      const order = service.createOrder(baseInput({ id: 'client-order-3' }));
      expect(service.isSynced(order.id)).toBe(false);

      db.prepare(
        `UPDATE outbox SET processed_at = datetime('now') WHERE aggregate_type = 'order' AND aggregate_id = ?`
      ).run(order.id);

      expect(service.isSynced(order.id)).toBe(true);
    });
  });
});
