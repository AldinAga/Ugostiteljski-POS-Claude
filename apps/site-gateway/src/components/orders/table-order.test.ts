import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { runMigrations } from '../../database/migrate.js';
import { LocalOrderService } from './local-order.service.js';
import { registerOrderRoutes } from './order-routes.js';
import {
  DeviceAuthService,
  registerDeviceAuth,
  generateDeviceCredential,
  sha256Hex,
} from '../../core/device-auth.js';

/**
 * Reopening an occupied table from the till (offline-first):
 *   GET  /orders/open?tableId=…   the table's open LOCAL order, so a bill opened on this gateway
 *                                 reopens with the WAN down;
 *   POST /orders/:id/adopt        mirror a bill that exists only in the cloud (QR guest order)
 *                                 so add / pay / void go through the gateway like any other bill,
 *                                 WITHOUT re-emitting events for what the cloud already has.
 */

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

const TENANT = 'tenant-tbl-1';
const LOCATION = 'loc-tbl-1';
const OTHER_TENANT = 'tenant-tbl-2';
const TABLE = 'table-7';

function outboxEvents(db: Database.Database, orderId: string): string[] {
  return (
    db
      .prepare(`SELECT event_type FROM outbox WHERE aggregate_id = ? ORDER BY rowid`)
      .all(orderId) as Array<{ event_type: string }>
  ).map((r) => r.event_type);
}

function cloudSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    tableId: TABLE,
    currency: 'RSD',
    payments: [] as Array<Record<string, unknown>>,
    items: [
      {
        id: randomUUID(),
        productId: 'prod-cevapi',
        productName: 'Ćevapi',
        quantity: 2,
        unitPriceMinor: 90000,
        lineTotalMinor: 180000,
        status: 'sent',
        modifiers: [{ name: 'Kajmak', priceDeltaMinor: 0 }],
        note: 'Bez luka',
      },
      {
        id: randomUUID(),
        productId: 'prod-sok',
        productName: 'Sok',
        quantity: 1,
        unitPriceMinor: 30000,
        lineTotalMinor: 30000,
        status: 'pending',
        modifiers: [],
        note: null,
      },
      {
        id: randomUUID(),
        productId: 'prod-pivo',
        productName: 'Pivo',
        quantity: 1,
        unitPriceMinor: 35000,
        lineTotalMinor: 35000,
        status: 'voided',
        modifiers: [],
        note: null,
      },
    ],
    ...overrides,
  };
}

describe('table orders: open lookup and cloud adoption', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let headers: Record<string, string>;
  let otherHeaders: Record<string, string>;

  function addDevice(id: string, tenantId: string): Record<string, string> {
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES (?, 'site-tbl', ?, ?, ?, ?, 'active')`
    ).run(id, id, sha256Hex(credential), tenantId, LOCATION);
    return { 'x-device-id': id, 'x-device-credential': credential };
  }

  async function openLocalOrder(tableId: string, h = headers): Promise<string> {
    const id = randomUUID();
    const res = await app.inject({
      method: 'POST',
      url: '/orders',
      headers: h,
      payload: { id, locationId: LOCATION, tableId },
    });
    expect(res.statusCode).toBe(201);
    return id;
  }

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    headers = addDevice('pos-tbl-1', TENANT);
    otherHeaders = addDevice('pos-tbl-2', OTHER_TENANT);
    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger);
    registerOrderRoutes(app, new LocalOrderService(db, logger), logger);
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  describe('GET /orders/open', () => {
    it("returns the table's open local order with its items", async () => {
      const orderId = await openLocalOrder(TABLE);
      await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/items`,
        headers,
        payload: { productName: 'Espresso', quantity: 2, unitPriceMinor: 20000 },
      });

      const res = await app.inject({
        method: 'GET',
        url: `/orders/open?tableId=${TABLE}`,
        headers,
      });

      expect(res.statusCode).toBe(200);
      const { order } = res.json();
      expect(order.id).toBe(orderId);
      expect(order.totalMinor).toBe(40000);
      expect(order.items.map((i: { productName: string }) => i.productName)).toEqual(['Espresso']);
    });

    it('answers null when the table has no open local order', async () => {
      await openLocalOrder('another-table');
      const res = await app.inject({
        method: 'GET',
        url: `/orders/open?tableId=${TABLE}`,
        headers,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ order: null });
    });

    it('skips a bill that is already paid (closed)', async () => {
      const orderId = await openLocalOrder(TABLE);
      await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/items`,
        headers,
        payload: { productName: 'Espresso', quantity: 1, unitPriceMinor: 20000 },
      });
      const paid = await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/payments`,
        headers,
        payload: { amountMinor: 20000 },
      });
      expect(paid.statusCode).toBe(201);

      const res = await app.inject({
        method: 'GET',
        url: `/orders/open?tableId=${TABLE}`,
        headers,
      });
      expect(res.json()).toEqual({ order: null });
    });

    it('ignores an abandoned empty bill from an earlier day, but keeps an old bill with items', async () => {
      const abandoned = await openLocalOrder(TABLE);
      db.prepare(
        `UPDATE local_orders SET business_date = date('now', '-1 day'),
           created_at = datetime('now', '-20 hours') WHERE id = ?`
      ).run(abandoned);

      const res = await app.inject({
        method: 'GET',
        url: `/orders/open?tableId=${TABLE}`,
        headers,
      });
      expect(res.json()).toEqual({ order: null });

      // The same age with a live item is a real bill left open overnight: still reopened.
      await app.inject({
        method: 'POST',
        url: `/orders/${abandoned}/items`,
        headers,
        payload: { productName: 'Espresso', quantity: 1, unitPriceMinor: 20000 },
      });
      const again = await app.inject({
        method: 'GET',
        url: `/orders/open?tableId=${TABLE}`,
        headers,
      });
      expect(again.json().order.id).toBe(abandoned);
    });

    it('does not let a newer abandoned empty bill shadow an older real one', async () => {
      // A real bill left open overnight (has items) ...
      const real = randomUUID();
      await app.inject({
        method: 'POST',
        url: `/orders/${real}/adopt`,
        headers,
        payload: cloudSnapshot(),
      });
      db.prepare(
        `UPDATE local_orders SET created_at = datetime('now', '-20 hours') WHERE id = ?`
      ).run(real);
      // ... and a later, empty, abandoned one (13 h old) on the same table.
      const abandoned = await openLocalOrder(TABLE);
      db.prepare(
        `UPDATE local_orders SET created_at = datetime('now', '-13 hours') WHERE id = ?`
      ).run(abandoned);

      const res = await app.inject({
        method: 'GET',
        url: `/orders/open?tableId=${TABLE}`,
        headers,
      });
      expect(res.json().order.id).toBe(real);
    });

    it("never returns another tenant's order for the same table id", async () => {
      await openLocalOrder(TABLE, otherHeaders);
      const res = await app.inject({
        method: 'GET',
        url: `/orders/open?tableId=${TABLE}`,
        headers,
      });
      expect(res.json()).toEqual({ order: null });
    });

    it('requires an authenticated device', async () => {
      const res = await app.inject({ method: 'GET', url: `/orders/open?tableId=${TABLE}` });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('POST /orders/:id/adopt', () => {
    it('mirrors the cloud bill (items, totals, paid amount) without emitting any sync event', async () => {
      const orderId = randomUUID();
      const snapshot = cloudSnapshot({
        payments: [{ id: randomUUID(), methodType: 'card', amountMinor: 50000, reference: '4242' }],
      });

      const res = await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/adopt`,
        headers,
        payload: snapshot,
      });

      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.id).toBe(orderId);
      // The voided line stays visible for audit but is not part of the bill.
      expect(body.totalMinor).toBe(210000);
      expect(body.items.map((i: { status: string }) => i.status)).toEqual([
        'sent',
        'pending',
        'voided',
      ]);
      expect(body.items[0].note).toBe('Bez luka');
      expect(outboxEvents(db, orderId)).toEqual([]);

      const summary = await app.inject({
        method: 'GET',
        url: `/orders/${orderId}/payments`,
        headers,
      });
      expect(summary.json()).toMatchObject({
        totalMinor: 210000,
        paidMinor: 50000,
        remainingMinor: 160000,
        closed: false,
      });

      // And the table lookup now finds it, so it reopens with the WAN down too.
      const open = await app.inject({
        method: 'GET',
        url: `/orders/open?tableId=${TABLE}`,
        headers,
      });
      expect(open.json().order.id).toBe(orderId);
    });

    it('refuses to void a payment taken in the cloud, and emits nothing', async () => {
      const orderId = randomUUID();
      const cloudPaymentId = randomUUID();
      await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/adopt`,
        headers,
        payload: cloudSnapshot({
          payments: [{ id: cloudPaymentId, methodType: 'card', amountMinor: 10000 }],
        }),
      });

      const res = await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/payments/${cloudPaymentId}/void`,
        headers,
        payload: {},
      });

      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('PAYMENT_ADOPTED');
      expect(outboxEvents(db, orderId)).toEqual([]);
    });

    it('is idempotent: a repeated adopt changes nothing and emits nothing', async () => {
      const orderId = randomUUID();
      const snapshot = cloudSnapshot();
      await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/adopt`,
        headers,
        payload: snapshot,
      });

      const again = await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/adopt`,
        headers,
        payload: { ...snapshot, items: [] },
      });

      expect(again.statusCode).toBe(200);
      expect(again.json().items).toHaveLength(3);
      expect(outboxEvents(db, orderId)).toEqual([]);
    });

    it('syncs only what the till does afterwards: one item_added, one payment, one void', async () => {
      const orderId = randomUUID();
      const cloudPaymentId = randomUUID();
      const snapshot = cloudSnapshot({
        payments: [{ id: cloudPaymentId, methodType: 'card', amountMinor: 10000 }],
      });
      await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/adopt`,
        headers,
        payload: snapshot,
      });

      const add = await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/items`,
        headers,
        payload: { productName: 'Kafa', quantity: 1, unitPriceMinor: 20000 },
      });
      expect(add.statusCode).toBe(201);
      const voided = await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/items/${snapshot.items[1].id}/void`,
        headers,
        payload: {},
      });
      expect(voided.statusCode).toBe(200);
      // 180000 + 20000 (Sok voided) = 200000 owed, 10000 already paid in the cloud.
      const overpay = await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/payments`,
        headers,
        payload: { amountMinor: 200000 },
      });
      expect(overpay.statusCode).toBe(409);
      const pay = await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/payments`,
        headers,
        payload: { amountMinor: 190000 },
      });
      expect(pay.statusCode).toBe(201);
      const closing = pay.json().summary;
      expect(closing).toMatchObject({ paidMinor: 200000, closed: true });
      // The closing receipt's tenders: the cloud card payment AND the till's cash, summing to
      // the bill -- the fiscal request is built from exactly this list.
      expect(
        closing.payments.map((p: { methodType: string; amountMinor: number; adopted: boolean }) => [
          p.methodType,
          p.amountMinor,
          p.adopted,
        ])
      ).toEqual([
        ['card', 10000, true],
        ['cash', 190000, false],
      ]);
      expect(
        closing.payments.reduce((s: number, p: { amountMinor: number }) => s + p.amountMinor, 0)
      ).toBe(closing.totalMinor);

      expect(outboxEvents(db, orderId)).toEqual([
        'order.item_added.offline',
        'order.item_voided.offline',
        'order.payment_recorded.offline',
      ]);
    });

    it("refuses to adopt over another tenant's order id", async () => {
      const orderId = await openLocalOrder(TABLE, otherHeaders);
      const res = await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/adopt`,
        headers,
        payload: cloudSnapshot(),
      });
      expect(res.statusCode).toBe(404);
    });

    it('rejects an item id already used on another order', async () => {
      const first = randomUUID();
      const snapshot = cloudSnapshot();
      await app.inject({
        method: 'POST',
        url: `/orders/${first}/adopt`,
        headers,
        payload: snapshot,
      });

      const res = await app.inject({
        method: 'POST',
        url: `/orders/${randomUUID()}/adopt`,
        headers,
        payload: snapshot,
      });
      expect(res.statusCode).toBe(409);
    });
  });
});
