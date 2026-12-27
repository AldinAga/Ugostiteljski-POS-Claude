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
import { makeAssertion, makeKeyPair } from '../../test-support/employee-assertion.js';

/**
 * Removing an item on the POS (final review C1). The item used to be voided on the cloud only,
 * so the gateway's own total -- the one every payment is guarded against and the fiscal receipt
 * is issued for -- still counted it and the guest was charged for a removed line. The void now
 * happens on the gateway (local status + outbox event) and every total excludes voided lines.
 */

function makeLogger() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
}

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

/** Permission flags for service-level tests that are not about permissions. */
const ASSERTED = { employeeAssertion: 'signed-assertion-placeholder' };
const MAY_VOID_ANY = { mayVoidPending: true, mayVoidSent: true, ...ASSERTED };

const TENANT_A = 'tenant-itemvoid-a';
const TENANT_B = 'tenant-itemvoid-b';
const LOCATION_A = 'loc-itemvoid-a';

function pairDevice(db: Database.Database, id: string, tenantId: string) {
  const credential = generateDeviceCredential();
  db.prepare(
    `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
     VALUES (?, 'site-itemvoid', 'POS', ?, ?, ?, 'active')`
  ).run(id, sha256Hex(credential), tenantId, LOCATION_A);
  return { 'x-device-id': id, 'x-device-credential': credential };
}

function outboxEvents(db: Database.Database, orderId: string, eventType: string) {
  return (
    db
      .prepare(`SELECT payload FROM outbox WHERE aggregate_id = ? AND event_type = ?`)
      .all(orderId, eventType) as Array<{ payload: string }>
  ).map((r) => JSON.parse(r.payload));
}

describe('LocalOrderService.voidItem', () => {
  let db: Database.Database;
  let service: LocalOrderService;
  const orderId = 'order-itemvoid-1';

  beforeEach(() => {
    db = makeDb();
    service = new LocalOrderService(db, makeLogger());
    service.createOrder({ id: orderId, tenantId: TENANT_A, locationId: LOCATION_A });
    service.addItem(orderId, {
      id: 'item-keep',
      productName: 'Pivo',
      quantity: 1,
      unitPriceMinor: 4000,
    });
    service.addItem(orderId, {
      id: 'item-drop',
      productName: 'Burger',
      quantity: 1,
      unitPriceMinor: 6000,
    });
  });

  afterEach(() => db.close());

  it('excludes a voided item from the total, the remainder and the payment guard', () => {
    expect(service.getPaymentSummary(orderId)!.totalMinor).toBe(10000);

    service.voidItem(orderId, 'item-drop', { employeeId: 'emp-1', ...MAY_VOID_ANY });

    const summary = service.getPaymentSummary(orderId)!;
    expect(summary.totalMinor).toBe(4000);
    expect(summary.remainingMinor).toBe(4000);
    // The guard compares against the same figure: 4000 closes the bill, 4001 is an overpayment.
    expect(() => service.recordPayment(orderId, { amountMinor: 4001 })).toThrow(PaymentGuardError);
    const paid = service.recordPayment(orderId, { amountMinor: 4000 })!;
    expect(paid.summary.closed).toBe(true);
  });

  it('writes one order.item_voided.offline outbox event, and a repeat void writes none', () => {
    service.voidItem(orderId, 'item-drop', {
      employeeId: 'emp-1',
      reason: 'Gost se predomislio',
      ...MAY_VOID_ANY,
    });
    service.voidItem(orderId, 'item-drop', { employeeId: 'emp-1', ...MAY_VOID_ANY });

    const events = outboxEvents(db, orderId, 'order.item_voided.offline');
    expect(events).toEqual([
      {
        clientOrderId: orderId,
        clientItemId: 'item-drop',
        tenantId: TENANT_A,
        locationId: LOCATION_A,
        employeeId: 'emp-1',
        reason: 'Gost se predomislio',
        wasSent: false,
        employeeAssertion: ASSERTED.employeeAssertion,
      },
    ]);
    const item = service.getItemById('item-drop')!;
    expect(item.status).toBe('voided');
  });

  it('refuses to void an item of a closed order', () => {
    service.recordPayment(orderId, { amountMinor: 10000 });
    expect(() => service.voidItem(orderId, 'item-drop', MAY_VOID_ANY)).toThrow(
      expect.objectContaining({ code: 'ORDER_CLOSED' })
    );
    expect(service.getItemById('item-drop')!.status).not.toBe('voided');
    expect(outboxEvents(db, orderId, 'order.item_voided.offline')).toHaveLength(0);
  });

  it('refuses a void that would leave more paid than the bill is worth', () => {
    service.recordPayment(orderId, { amountMinor: 7000 });
    expect(() => service.voidItem(orderId, 'item-drop', MAY_VOID_ANY)).toThrow(
      expect.objectContaining({ code: 'ITEM_VOID_BELOW_PAID' })
    );
    expect(service.getPaymentSummary(orderId)!.totalMinor).toBe(10000);
  });

  it('closes the order when the void drops the total to what was already paid', () => {
    service.recordPayment(orderId, { amountMinor: 4000 });
    const result = service.voidItem(orderId, 'item-drop', MAY_VOID_ANY)!;
    expect(result.summary.closed).toBe(true);
    expect(service.getById(orderId)!.closed_at).not.toBeNull();
  });

  it('throws ITEM_NOT_FOUND for an item that is not on this order', () => {
    service.createOrder({ id: 'order-other', tenantId: TENANT_A, locationId: LOCATION_A });
    service.addItem('order-other', {
      id: 'item-foreign',
      productName: 'X',
      quantity: 1,
      unitPriceMinor: 1,
    });
    expect(() => service.voidItem(orderId, 'item-foreign', MAY_VOID_ANY)).toThrow(
      expect.objectContaining({ code: 'ITEM_NOT_FOUND' })
    );
    expect(service.getItemById('item-foreign')!.status).toBe('pending');
  });

  it('decides the permission on the status inside the write: sent needs mayVoidSent', () => {
    service.sendToKitchen(orderId);
    const pendingOnly = { mayVoidPending: true, mayVoidSent: false, ...ASSERTED };

    expect(() => service.voidItem(orderId, 'item-drop', pendingOnly)).toThrow(
      expect.objectContaining({ permission: 'orders.cancel_sent_item' })
    );
    expect(service.getItemById('item-drop')!.status).toBe('sent');
    expect(outboxEvents(db, orderId, 'order.item_voided.offline')).toHaveLength(0);

    service.voidItem(orderId, 'item-drop', {
      mayVoidPending: false,
      mayVoidSent: true,
      ...ASSERTED,
    });
    expect(outboxEvents(db, orderId, 'order.item_voided.offline')[0].wasSent).toBe(true);
  });

  it('a pending item needs mayVoidPending', () => {
    expect(() =>
      service.voidItem(orderId, 'item-drop', {
        mayVoidPending: false,
        mayVoidSent: true,
        ...ASSERTED,
      })
    ).toThrow(expect.objectContaining({ permission: 'orders.add_item' }));
    expect(service.getItemById('item-drop')!.status).toBe('pending');
  });

  it('does not send a voided pending item to the kitchen', () => {
    service.voidItem(orderId, 'item-drop', MAY_VOID_ANY);
    service.sendToKitchen(orderId);
    const [sent] = outboxEvents(db, orderId, 'order.sent_to_kitchen.offline');
    expect(sent.itemIds).toEqual(['item-keep']);
  });
});

describe('POST /orders/:localOrderId/items/:itemId/void', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let deviceA: Record<string, string>;
  let orderId: string;
  const keys = makeKeyPair();
  /** Device headers plus an assertion for a manager of `tenantId` who may remove items. */
  const asManager = (device: Record<string, string>, tenantId = TENANT_A) => ({
    ...device,
    'x-employee-assertion': makeAssertion(keys, {
      tenant_id: tenantId,
      employee_id: 'emp-1',
      permissions: ['orders.add_item', 'orders.cancel_sent_item'],
    }),
  });

  beforeEach(async () => {
    db = makeDb();
    const logger = makeLogger();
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
    deviceA = pairDevice(db, 'dev-itemvoid-a', TENANT_A);

    orderId = randomUUID();
    await app.inject({
      method: 'POST',
      url: '/orders',
      headers: deviceA,
      payload: { id: orderId, locationId: LOCATION_A },
    });
    for (const [id, price] of [
      ['item-keep', 4000],
      ['item-drop', 6000],
    ] as const) {
      await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/items`,
        headers: deviceA,
        payload: {
          id,
          productId: randomUUID(),
          productName: id,
          quantity: 1,
          unitPriceMinor: price,
        },
      });
    }
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('answers 409 ITEM_HAS_PAYMENT for an item with a captured payment', async () => {
    const paid = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/payments`,
      headers: deviceA,
      payload: {
        amountMinor: 1000,
        allocations: [{ orderItemId: 'item-drop', amountMinor: 1000 }],
      },
    });
    expect(paid.statusCode).toBe(201);
    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items/item-drop/void`,
      headers: asManager(deviceA),
      payload: { employeeId: 'emp-1' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('ITEM_HAS_PAYMENT');
  });

  it('voids the item and answers with an order whose total excludes it', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items/item-drop/void`,
      headers: asManager(deviceA),
      payload: { employeeId: 'emp-1', reason: 'Uklonjeno pre slanja u kuhinju' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.totalMinor).toBe(4000);
    expect(body.items.find((i: any) => i.id === 'item-drop').status).toBe('voided');

    const summary = await app.inject({
      method: 'GET',
      url: `/orders/${orderId}/payments`,
      headers: deviceA,
    });
    expect(summary.json()).toMatchObject({ totalMinor: 4000, remainingMinor: 4000 });
  });

  it('404s an order of another tenant and leaves the item untouched', async () => {
    const deviceB = pairDevice(db, 'dev-itemvoid-b', TENANT_B);
    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items/item-drop/void`,
      // A legitimately authorised employee of tenant B: what stops them is order ownership.
      headers: asManager(deviceB, TENANT_B),
      payload: {},
    });
    expect(res.statusCode).toBe(404);
    // The route's own refusal, not fastify's "route not found".
    expect(res.json().error).toBe('Porudžbina nije pronađena');
    const row = db.prepare('SELECT status FROM local_order_items WHERE id = ?').get('item-drop');
    expect(row).toEqual({ status: 'pending' });
  });

  it('answers 409 ORDER_CLOSED once the bill is paid', async () => {
    await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/payments`,
      headers: deviceA,
      payload: { amountMinor: 10000 },
    });
    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items/item-drop/void`,
      headers: asManager(deviceA),
      payload: {},
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('ORDER_CLOSED');
  });

  it('answers 404 ITEM_NOT_FOUND for an unknown item', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items/nope/void`,
      headers: asManager(deviceA),
      payload: {},
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('ITEM_NOT_FOUND');
  });

  it('requires device authentication', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items/item-drop/void`,
      payload: {},
    });
    expect(res.statusCode).toBe(401);
  });
});
