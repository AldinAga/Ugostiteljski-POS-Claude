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
import { EmployeeAssertionVerifier } from '../../core/employee-assertion.js';
import { makeAssertion, makeKeyPair } from '../../test-support/employee-assertion.js';

/**
 * Route-level tests for POST /orders/:localOrderId/items — modifiers + note (schema v12, see
 * task-4-brief.md). Same real fastify.inject() + real better-sqlite3 harness as
 * chaos-wan-partition.test.ts, scoped down to just this route since order-routes.ts has no
 * dedicated test file of its own yet.
 */

function makeLogger() {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  } as any;
}

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

const DEVICE_ID = 'dev-modnote-pos-1';
const TENANT_ID = 'tenant-modnote-1';
const LOCATION_ID = 'loc-modnote-1';

describe('POST /orders/:localOrderId/items — modifiers and note (v12)', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let credential: string;
  let authHeaders: Record<string, string>;
  let orderId: string;

  beforeEach(async () => {
    db = makeDb();
    const logger = makeLogger();
    const localOrderService = new LocalOrderService(db, logger);

    credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES (?, 'site-modnote', 'POS 1', ?, ?, ?, 'active')`
    ).run(DEVICE_ID, sha256Hex(credential), TENANT_ID, LOCATION_ID);
    authHeaders = { 'x-device-id': DEVICE_ID, 'x-device-credential': credential };

    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger);
    registerOrderRoutes(
      app,
      localOrderService,
      logger,
      new EmployeeAssertionVerifier({
        publicKey: undefined,
        now: () => new Date(),
        logger,
        observeIssuedAt: () => {},
      })
    );

    orderId = randomUUID();
    const createRes = await app.inject({
      method: 'POST',
      url: '/orders',
      headers: authHeaders,
      payload: { id: orderId, tenantId: TENANT_ID, locationId: LOCATION_ID },
    });
    expect(createRes.statusCode).toBe(201);
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('accepts modifiers and note, and the response item carries them back', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items`,
      headers: authHeaders,
      payload: {
        productId: randomUUID(),
        productName: 'Kapučino',
        quantity: 2,
        unitPriceMinor: 25000,
        modifiers: [
          { modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, quantity: 1 },
          { modifierId: 'm-m', name: 'Srednja', priceDeltaMinor: 10000, quantity: 1 },
        ],
        note: 'Bez šećera',
      },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    const item = body.items[0];
    expect(item.modifiers).toEqual([
      { modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, quantity: 1 },
      { modifierId: 'm-m', name: 'Srednja', priceDeltaMinor: 10000, quantity: 1 },
    ]);
    expect(item.note).toBe('Bez šećera');
    expect(item.lineTotalMinor).toBe((25000 + 5000 + 10000) * 2);
  });

  // The till re-reads the bill through this route after a lost answer, so it must carry the
  // same OrderResponse the write routes return -- items, total and revision -- not the raw row.
  it('GET /orders/:id/local returns the full order response with items and total', async () => {
    const add = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items`,
      headers: authHeaders,
      payload: {
        productId: randomUUID(),
        productName: 'Espreso',
        quantity: 2,
        unitPriceMinor: 15000,
      },
    });
    expect(add.statusCode).toBe(201);

    const res = await app.inject({
      method: 'GET',
      url: `/orders/${orderId}/local`,
      headers: authHeaders,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.id).toBe(orderId);
    expect(body.totalMinor).toBe(30000);
    expect(body.revision).toBe(add.json().revision);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ productName: 'Espreso', quantity: 2 });
    expect(body.synced).toBe(false);
    expect(body.order).toBeUndefined();
  });

  it('rejects more than 20 modifiers with 400', async () => {
    const modifiers = Array.from({ length: 21 }, (_, i) => ({
      modifierId: `m-${i}`,
      name: `Modifier ${i}`,
      priceDeltaMinor: 100,
      quantity: 1,
    }));

    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items`,
      headers: authHeaders,
      payload: {
        productId: randomUUID(),
        productName: 'Kapučino',
        quantity: 1,
        unitPriceMinor: 25000,
        modifiers,
      },
    });

    expect(res.statusCode).toBe(400);
  });

  it('rejects a note longer than 200 characters with 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items`,
      headers: authHeaders,
      payload: {
        productId: randomUUID(),
        productName: 'Kapučino',
        quantity: 1,
        unitPriceMinor: 25000,
        note: 'x'.repeat(201),
      },
    });

    expect(res.statusCode).toBe(400);
  });

  it('accepts a negative modifier delta (e.g. "Bez sira") and totals it correctly', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items`,
      headers: authHeaders,
      payload: {
        productId: randomUUID(),
        productName: 'Pica',
        quantity: 2,
        unitPriceMinor: 80000,
        modifiers: [
          { modifierId: 'm-nosir', name: 'Bez sira', priceDeltaMinor: -5000, quantity: 1 },
        ],
      },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    const item = body.items[0];
    expect(item.modifiers).toEqual([
      { modifierId: 'm-nosir', name: 'Bez sira', priceDeltaMinor: -5000, quantity: 1 },
    ]);
    // (unit + Σdelta×qty) × quantity
    expect(item.lineTotalMinor).toBe((80000 + -5000 * 1) * 2);
  });

  it('rejects a negative modifier delta that would push the line total negative', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items`,
      headers: authHeaders,
      payload: {
        productId: randomUUID(),
        productName: 'Pica',
        quantity: 1,
        unitPriceMinor: 3000,
        modifiers: [
          { modifierId: 'm-nosir', name: 'Bez sira', priceDeltaMinor: -5000, quantity: 1 },
        ],
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'Cena stavke ne može biti negativna' });
  });

  it('falls back to [] instead of 500ing when modifiers_json is corrupt', async () => {
    const addRes = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items`,
      headers: authHeaders,
      payload: {
        productId: randomUUID(),
        productName: 'Kapučino',
        quantity: 1,
        unitPriceMinor: 25000,
      },
    });
    expect(addRes.statusCode).toBe(201);
    const itemId = addRes.json().items[0].id;

    // Simulate a corrupt row -- e.g. written by a path that bypassed addItem's JSON.stringify.
    db.prepare(`UPDATE local_order_items SET modifiers_json = ? WHERE id = ?`).run(
      'not valid json{{',
      itemId
    );

    // send-to-kitchen re-serializes all items through toOrderResponse -- this is where a
    // corrupt modifiers_json used to throw and 500 the whole order.
    const sendRes = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/send-to-kitchen`,
      headers: authHeaders,
      payload: {},
    });

    expect(sendRes.statusCode).toBe(200);
    const item = sendRes.json().items.find((i: { id: string }) => i.id === itemId);
    expect(item.modifiers).toEqual([]);
  });

  // Review D2: cloud-api refuses every item that is not a catalog product ("Stavka mora biti
  // artikal iz kataloga"), so an item accepted here without one could never sync -- it sat on the
  // bill locally, its event dead-lettered, and a later void of it could never land either.
  describe('productId is required, as on the cloud', () => {
    const itemRows = () =>
      db
        .prepare(`SELECT COUNT(*) AS n FROM local_order_items WHERE local_order_id = ?`)
        .get(orderId) as { n: number };
    const itemEvents = () =>
      db
        .prepare(`SELECT COUNT(*) AS n FROM outbox WHERE event_type = 'order.item_added.offline'`)
        .get() as { n: number };

    it.each([
      ['missing', {}],
      ['empty', { productId: '' }],
      ['not a uuid', { productId: 'prod-espresso' }],
    ])('rejects an item whose productId is %s with 400 and writes nothing', async (_, extra) => {
      const res = await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/items`,
        headers: authHeaders,
        payload: { productName: 'Espresso', quantity: 1, unitPriceMinor: 20000, ...extra },
      });

      expect(res.statusCode).toBe(400);
      expect(itemRows().n).toBe(0);
      expect(itemEvents().n).toBe(0);
    });

    it('accepts a catalog product id and puts it on the synced event', async () => {
      const productId = randomUUID();
      const res = await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/items`,
        headers: authHeaders,
        payload: { productId, productName: 'Espresso', quantity: 1, unitPriceMinor: 20000 },
      });

      expect(res.statusCode).toBe(201);
      expect(itemRows().n).toBe(1);
      const [event] = db
        .prepare(`SELECT payload FROM outbox WHERE event_type = 'order.item_added.offline'`)
        .all() as Array<{ payload: string }>;
      expect(JSON.parse(event.payload).productId).toBe(productId);
    });
  });
});

describe('payments — card, split bill, void (v13)', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let authHeaders: Record<string, string>;
  let authHeadersB: Record<string, string>;
  let orderId: string;
  const TOTAL = 10000;
  const keys = makeKeyPair();
  /** Device headers plus an assertion for an employee of `tenantId` holding payments.void. */
  const withVoider = (headers: Record<string, string>, tenantId = TENANT_ID) => ({
    ...headers,
    'x-employee-assertion': makeAssertion(keys, {
      tenant_id: tenantId,
      employee_id: 'emp-cashier',
      permissions: ['payments.void'],
    }),
  });

  function addDevice(id: string, tenantId: string): Record<string, string> {
    const cred = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES (?, 'site-pay', 'POS', ?, ?, ?, 'active')`
    ).run(id, sha256Hex(cred), tenantId, LOCATION_ID);
    return { 'x-device-id': id, 'x-device-credential': cred };
  }

  async function newOrder(headers: Record<string, string>, tenantId: string): Promise<string> {
    const id = randomUUID();
    const c = await app.inject({
      method: 'POST',
      url: '/orders',
      headers,
      payload: { id, tenantId, locationId: LOCATION_ID },
    });
    expect(c.statusCode).toBe(201);
    const i = await app.inject({
      method: 'POST',
      url: `/orders/${id}/items`,
      headers,
      payload: {
        productId: randomUUID(),
        productName: 'Ručak',
        quantity: 1,
        unitPriceMinor: TOTAL,
      },
    });
    expect(i.statusCode).toBe(201);
    return id;
  }

  const pay = (id: string, payload: Record<string, unknown>, headers = authHeaders) =>
    app.inject({ method: 'POST', url: `/orders/${id}/payments`, headers, payload });

  beforeEach(async () => {
    db = makeDb();
    const logger = makeLogger();
    authHeaders = addDevice('dev-pay-a', TENANT_ID);
    authHeadersB = addDevice('dev-pay-b', 'tenant-pay-b');
    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger);
    registerOrderRoutes(
      app,
      new LocalOrderService(db, logger),
      logger,
      new EmployeeAssertionVerifier({
        publicKey: keys.publicKey,
        now: () => new Date(),
        logger,
        observeIssuedAt: () => {},
      })
    );
    orderId = await newOrder(authHeaders, TENANT_ID);
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('accepts a card payment offline', async () => {
    const res = await pay(orderId, { methodType: 'card', amountMinor: 4000 });
    expect(res.statusCode).toBe(201);
    expect(res.json().methodType).toBe('card');
    expect(res.json().summary.remainingMinor).toBe(TOTAL - 4000);
  });

  it('still rejects voucher', async () => {
    const res = await pay(orderId, { methodType: 'voucher', amountMinor: 1000 });
    expect(res.statusCode).toBe(400);
  });

  it('maps OVERPAYMENT to 409 with remainingMinor', async () => {
    expect((await pay(orderId, { amountMinor: 6000 })).statusCode).toBe(201);
    const res = await pay(orderId, { methodType: 'card', amountMinor: 5000 });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'OVERPAYMENT', remainingMinor: 4000 });
  });

  it('GET payments returns totals and captured payments only', async () => {
    const p = (await pay(orderId, { methodType: 'card', amountMinor: 3000 })).json();
    const v = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/payments/${p.id}/void`,
      headers: withVoider(authHeaders),
      payload: { reason: 'Pogrešan iznos' },
    });
    expect(v.statusCode).toBe(200);
    expect(v.json().payment.status).toBe('voided');

    const res = await app.inject({
      method: 'GET',
      url: `/orders/${orderId}/payments`,
      headers: authHeaders,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      totalMinor: TOTAL,
      paidMinor: 0,
      remainingMinor: TOTAL,
      closed: false,
      payments: [],
    });
  });

  it('void route returns 409 after close and 404 for another tenant', async () => {
    const p = (await pay(orderId, { amountMinor: TOTAL })).json();
    expect(p.summary.closed).toBe(true);
    const closed = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/payments/${p.id}/void`,
      headers: withVoider(authHeaders),
      payload: {},
    });
    expect(closed.statusCode).toBe(409);
    expect(closed.json().code).toBe('ORDER_CLOSED');

    const orderB = await newOrder(authHeadersB, 'tenant-pay-b');
    const pB = (await pay(orderB, { amountMinor: 1000 }, authHeadersB)).json();
    const cross = await app.inject({
      method: 'POST',
      url: `/orders/${orderB}/payments/${pB.id}/void`,
      headers: withVoider(authHeaders),
      payload: {},
    });
    expect(cross.statusCode).toBe(404);
    expect(cross.json().error).toBe('Porudžbina nije pronađena');
    const crossGet = await app.inject({
      method: 'GET',
      url: `/orders/${orderB}/payments`,
      headers: authHeaders,
    });
    expect(crossGet.statusCode).toBe(404);
  });

  it('a payment id retried on another tenant order is 409 and does not leak the payment', async () => {
    const pid = randomUUID();
    expect((await pay(orderId, { id: pid, amountMinor: 1000 })).statusCode).toBe(201);
    const orderB = await newOrder(authHeadersB, 'tenant-pay-b');
    const res = await pay(orderB, { id: pid, amountMinor: 1000 }, authHeadersB);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('PAYMENT_ID_CONFLICT');
    expect(res.body).not.toContain(orderId);
  });

  it('adding an item to a paid order is 409 (ruling R2)', async () => {
    await pay(orderId, { amountMinor: TOTAL });
    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items`,
      headers: authHeaders,
      payload: { productId: randomUUID(), productName: 'Kasno', quantity: 1, unitPriceMinor: 100 },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'ORDER_CLOSED', error: 'Račun je plaćen' });
  });
});

describe('order route copy', () => {
  it('does not send the cashier to an administrator', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const source = readFileSync(join(__dirname, 'order-routes.ts'), 'utf8');
    expect(source).not.toMatch(/administrator/i);
    expect(source).toContain('obratite se menadžeru.');
  });
});
