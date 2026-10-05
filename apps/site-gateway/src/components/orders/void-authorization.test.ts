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
import {
  makeAssertion,
  makeKeyPair,
  SIGNING_PREFIX_LITERAL,
  type TestKeyPair,
} from '../../test-support/employee-assertion.js';

/**
 * Who may void (security hardening). Payment and item voids used to check only the DEVICE
 * credential, and the employee was whatever `employeeId` the body named. So a waiter without
 * payments.void could void a payment from the till -- the permission lived only in pos-web's
 * UI -- and could write a manager's id into the audit trail while doing it.
 *
 * The void routes now require a cloud-signed employee assertion (X-Employee-Assertion), verified
 * offline against the entitlement public key. The employee written to the outbox is the
 * assertion's, never the body's.
 */

const TENANT_A = 'tenant-voidauthz-a';
const TENANT_B = 'tenant-voidauthz-b';
const LOCATION = 'loc-voidauthz';
// Distinct ids on purpose: a test that confused "the body's employee" with "the asserted
// employee" must be able to tell them apart.
const MANAGER = 'emp-manager-1';
const WAITER = 'emp-waiter-1';

function makeLogger() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
}

describe('void routes require an authorised employee', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let keys: TestKeyPair;
  let device: Record<string, string>;
  let orderId: string;
  let paymentId: string;
  let now: Date;
  const observedIssuedAt: string[] = [];

  const assertion = (overrides: Parameters<typeof makeAssertion>[1] = {}) =>
    makeAssertion(keys, { tenant_id: TENANT_A, ...overrides });

  const voidPayment = (headers: Record<string, string>, payload: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: `/orders/${orderId}/payments/${paymentId}/void`,
      headers: { ...device, ...headers },
      payload,
    });

  const voidItem = (headers: Record<string, string>, payload: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items/item-drop/void`,
      headers: { ...device, ...headers },
      payload,
    });

  const paymentStatus = () =>
    (db.prepare('SELECT status FROM local_payments WHERE id = ?').get(paymentId) as any).status;
  const itemStatus = () =>
    (db.prepare(`SELECT status FROM local_order_items WHERE id = 'item-drop'`).get() as any).status;
  const outbox = (eventType: string) =>
    (
      db.prepare('SELECT payload FROM outbox WHERE event_type = ?').all(eventType) as Array<{
        payload: string;
      }>
    ).map((r) => JSON.parse(r.payload));

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    const logger = makeLogger();
    keys = makeKeyPair();
    now = new Date();

    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES ('dev-voidauthz', 'site', 'POS', ?, ?, ?, 'active')`
    ).run(sha256Hex(credential), TENANT_A, LOCATION);
    device = { 'x-device-id': 'dev-voidauthz', 'x-device-credential': credential };

    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger);
    registerOrderRoutes(
      app,
      new LocalOrderService(db, logger),
      logger,
      new EmployeeAssertionVerifier({
        publicKey: keys.publicKey,
        now: () => now,
        logger,
        observeIssuedAt: (issuedAt) => observedIssuedAt.push(issuedAt.toISOString()),
      })
    );
    observedIssuedAt.length = 0;

    orderId = randomUUID();
    paymentId = randomUUID();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/orders',
          headers: device,
          payload: { id: orderId, locationId: LOCATION },
        })
      ).statusCode
    ).toBe(201);
    for (const [id, price] of [
      ['item-keep', 4000],
      ['item-drop', 6000],
    ] as const) {
      await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/items`,
        headers: device,
        payload: {
          id,
          productId: randomUUID(),
          productName: id,
          quantity: 1,
          unitPriceMinor: price,
        },
      });
    }
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/orders/${orderId}/payments`,
          headers: device,
          payload: { id: paymentId, amountMinor: 1000 },
        })
      ).statusCode
    ).toBe(201);
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  describe('payment void', () => {
    it('voids for an employee holding payments.void and records THAT employee', async () => {
      const res = await voidPayment(
        {
          'x-employee-assertion': assertion({
            employee_id: MANAGER,
            permissions: ['payments.void'],
          }),
        },
        { reason: 'Pogrešan iznos' }
      );

      expect(res.statusCode).toBe(200);
      expect(paymentStatus()).toBe('voided');
      const [event] = outbox('order.payment_voided.offline');
      expect(event.employeeId).toBe(MANAGER);
    });

    it('refuses 403 a waiter without payments.void and leaves the payment captured', async () => {
      const res = await voidPayment({
        'x-employee-assertion': assertion({
          employee_id: WAITER,
          permissions: ['orders.cancel_sent_item'],
        }),
      });

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({
        code: 'PERMISSION_DENIED',
        error: 'Nemate dozvolu za storniranje uplate.',
      });
      expect(paymentStatus()).toBe('captured');
      expect(outbox('order.payment_voided.offline')).toHaveLength(0);
    });

    it('refuses 403 with no employee assertion at all (device credential alone is not enough)', async () => {
      const res = await voidPayment({}, { employeeId: MANAGER });

      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('EMPLOYEE_REQUIRED');
      expect(paymentStatus()).toBe('captured');
    });

    it('refuses 403 when the body names a different employee than the assertion', async () => {
      const res = await voidPayment(
        {
          'x-employee-assertion': assertion({
            employee_id: WAITER,
            permissions: ['payments.void'],
          }),
        },
        { employeeId: MANAGER }
      );

      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('EMPLOYEE_MISMATCH');
      expect(paymentStatus()).toBe('captured');
    });

    it('refuses 403 an assertion issued for another tenant', async () => {
      const res = await voidPayment({
        'x-employee-assertion': assertion({
          tenant_id: TENANT_B,
          employee_id: MANAGER,
          permissions: ['payments.void'],
        }),
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('EMPLOYEE_ASSERTION_INVALID');
      expect(paymentStatus()).toBe('captured');
    });

    it('refuses 403 an assertion signed by a key the gateway does not trust', async () => {
      const forged = makeAssertion(makeKeyPair(), {
        tenant_id: TENANT_A,
        employee_id: WAITER,
        permissions: ['payments.void'],
      });
      const res = await voidPayment({ 'x-employee-assertion': forged });

      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('EMPLOYEE_ASSERTION_INVALID');
      expect(paymentStatus()).toBe('captured');
    });

    it('refuses 403 a payload edited after signing (permission added by the till)', async () => {
      const genuine = assertion({ employee_id: WAITER, permissions: [] });
      const decoded = JSON.parse(Buffer.from(genuine, 'base64url').toString('utf8'));
      decoded.payload.permissions = ['payments.void'];
      const tampered = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url');

      const res = await voidPayment({ 'x-employee-assertion': tampered });

      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('EMPLOYEE_ASSERTION_INVALID');
      expect(paymentStatus()).toBe('captured');
    });

    it('refuses 403 a signature made over a different message (no prefix), e.g. an entitlement', async () => {
      expect(SIGNING_PREFIX_LITERAL).not.toBe('');
      const res = await voidPayment({
        'x-employee-assertion': assertion({
          employee_id: MANAGER,
          permissions: ['payments.void'],
          prefix: '',
        }),
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('EMPLOYEE_ASSERTION_INVALID');
    });

    it('refuses 403 an expired assertion, judged by the gateway trusted clock', async () => {
      const header = assertion({
        employee_id: MANAGER,
        permissions: ['payments.void'],
        expires_at: new Date(now.getTime() + 60_000).toISOString(),
      });
      now = new Date(now.getTime() + 2 * 60_000);

      const res = await voidPayment({ 'x-employee-assertion': header });

      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('EMPLOYEE_ASSERTION_INVALID');
      expect(paymentStatus()).toBe('captured');
    });

    it('refuses 403 garbage in the header instead of 500ing', async () => {
      const res = await voidPayment({ 'x-employee-assertion': 'not-an-assertion' });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('EMPLOYEE_ASSERTION_INVALID');
    });

    it('carries the signed assertion in the outbox event, so the cloud can verify it', async () => {
      const header = assertion({ employee_id: MANAGER, permissions: ['payments.void'] });
      expect((await voidPayment({ 'x-employee-assertion': header })).statusCode).toBe(200);

      const [event] = outbox('order.payment_voided.offline');
      expect(event.employeeAssertion).toBe(header);
    });

    it.each([
      ['an unknown typ', { typ: 'pos.something_else' }],
      ['an unknown version', { v: 2 }],
    ])('refuses 403 a validly signed assertion with %s', async (_label, override) => {
      const res = await voidPayment({
        'x-employee-assertion': assertion({
          employee_id: MANAGER,
          permissions: ['payments.void'],
          ...override,
        }),
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('EMPLOYEE_ASSERTION_INVALID');
      expect(paymentStatus()).toBe('captured');
    });

    it('refuses 403 an assertion issued more than 5 minutes in the future (clock rolled back)', async () => {
      const res = await voidPayment({
        'x-employee-assertion': assertion({
          employee_id: MANAGER,
          permissions: ['payments.void'],
          issued_at: new Date(now.getTime() + 6 * 60_000).toISOString(),
          expires_at: new Date(now.getTime() + 12 * 60 * 60_000).toISOString(),
        }),
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('EMPLOYEE_ASSERTION_INVALID');
    });

    it('accepts small skew (issued 2 minutes ahead) and reports issued_at to raise the clock floor', async () => {
      const issuedAt = new Date(now.getTime() + 2 * 60_000).toISOString();
      const res = await voidPayment({
        'x-employee-assertion': assertion({
          employee_id: MANAGER,
          permissions: ['payments.void'],
          issued_at: issuedAt,
        }),
      });
      expect(res.statusCode).toBe(200);
      expect(observedIssuedAt).toEqual([issuedAt]);
    });

    // Ruling N1: no location binding. Roles are tenant-wide and an owner covering several venues
    // must be able to void at any till of the tenant.
    it('accepts the assertion on a device of another location of the same tenant', async () => {
      const credential = generateDeviceCredential();
      db.prepare(
        `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
         VALUES ('dev-other-loc', 'site', 'POS', ?, ?, 'loc-other-venue', 'active')`
      ).run(sha256Hex(credential), TENANT_A);

      // The order belongs to LOCATION; the tenant is what scopes it, so the other venue's till
      // reaches it -- and the void is not refused for the location.
      const res = await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/payments/${paymentId}/void`,
        headers: {
          'x-device-id': 'dev-other-loc',
          'x-device-credential': credential,
          'x-employee-assertion': assertion({
            employee_id: MANAGER,
            permissions: ['payments.void'],
          }),
        },
        payload: {},
      });
      expect(res.statusCode).toBe(200);
    });

    it('never answers 401, which the till treats as "device unpaired"', async () => {
      const res = await voidPayment({});
      expect(res.statusCode).not.toBe(401);
    });
  });

  /**
   * Ruling: a NOT-yet-sent item is taken back with orders.add_item (whoever may add it may
   * remove it); an item already sent to the kitchen needs orders.cancel_sent_item. Decided on
   * the item's status at void time, and the event records which case it was.
   */
  describe('item void', () => {
    // WAITER holds orders.add_item only; MANAGER holds both item keys.
    const asWaiter = () => ({
      'x-employee-assertion': assertion({ employee_id: WAITER, permissions: ['orders.add_item'] }),
    });
    const asManager = () => ({
      'x-employee-assertion': assertion({
        employee_id: MANAGER,
        permissions: ['orders.add_item', 'orders.cancel_sent_item'],
      }),
    });
    const sendToKitchen = () =>
      app.inject({
        method: 'POST',
        url: `/orders/${orderId}/send-to-kitchen`,
        headers: device,
        payload: {},
      });

    it('a waiter removes a PENDING item (orders.add_item), recorded as theirs and not sent', async () => {
      const res = await voidItem(asWaiter());

      expect(res.statusCode).toBe(200);
      expect(itemStatus()).toBe('voided');
      const [event] = outbox('order.item_voided.offline');
      expect(event).toMatchObject({ employeeId: WAITER, wasSent: false });
    });

    it('a waiter may NOT void an item already SENT to the kitchen (403), item stays sent', async () => {
      expect((await sendToKitchen()).statusCode).toBe(200);
      expect(itemStatus()).toBe('sent');

      const res = await voidItem(asWaiter());

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({
        code: 'PERMISSION_DENIED',
        error: 'Nemate dozvolu za storniranje stavke poslate u kuhinju.',
      });
      expect(itemStatus()).toBe('sent');
      expect(outbox('order.item_voided.offline')).toHaveLength(0);
    });

    it('a manager voids a SENT item (orders.cancel_sent_item), event marked wasSent', async () => {
      expect((await sendToKitchen()).statusCode).toBe(200);

      const res = await voidItem(asManager());

      expect(res.statusCode).toBe(200);
      expect(itemStatus()).toBe('voided');
      const [event] = outbox('order.item_voided.offline');
      expect(event).toMatchObject({ employeeId: MANAGER, wasSent: true });
    });

    it('cancel_sent_item alone does not cover a pending item: that is orders.add_item', async () => {
      const res = await voidItem({
        'x-employee-assertion': assertion({
          employee_id: MANAGER,
          permissions: ['orders.cancel_sent_item'],
        }),
      });

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({
        code: 'PERMISSION_DENIED',
        error: 'Nemate dozvolu za uklanjanje stavke.',
      });
      expect(itemStatus()).toBe('pending');
    });

    it('refuses 403 an employee with neither item key and leaves the item on the bill', async () => {
      const res = await voidItem({
        'x-employee-assertion': assertion({
          employee_id: WAITER,
          permissions: ['payments.void'],
        }),
      });

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({
        code: 'PERMISSION_DENIED',
        error: 'Nemate dozvolu za uklanjanje stavke.',
      });
      expect(itemStatus()).toBe('pending');
      expect(outbox('order.item_voided.offline')).toHaveLength(0);
    });

    it('refuses 403 with no employee assertion', async () => {
      const res = await voidItem({}, { employeeId: MANAGER });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('EMPLOYEE_REQUIRED');
      expect(itemStatus()).toBe('pending');
    });

    it('refuses 403 an assertion issued for another tenant', async () => {
      const res = await voidItem({
        'x-employee-assertion': assertion({
          tenant_id: TENANT_B,
          employee_id: MANAGER,
          permissions: ['orders.cancel_sent_item'],
        }),
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('EMPLOYEE_ASSERTION_INVALID');
      expect(itemStatus()).toBe('pending');
    });
  });

  it('works with the WAN down: verification needs no cloud call', async () => {
    // The verifier only has the public key and a clock; there is no fetch to fail. Pinned so a
    // future "re-check with the cloud" does not quietly turn voids into an online-only action.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error('WAN is down');
    }) as typeof fetch;
    try {
      const res = await voidPayment({
        'x-employee-assertion': assertion({
          employee_id: MANAGER,
          permissions: ['payments.void'],
        }),
      });
      expect(res.statusCode).toBe(200);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('a gateway with no entitlement public key', () => {
  it('refuses every void (fail closed) rather than trusting unsigned assertions', async () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const logger = makeLogger();
    const keys = makeKeyPair();
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES ('dev-nokey', 'site', 'POS', ?, ?, ?, 'active')`
    ).run(sha256Hex(credential), TENANT_A, LOCATION);
    const device = { 'x-device-id': 'dev-nokey', 'x-device-credential': credential };
    const app = Fastify();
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
    const orderId = randomUUID();
    await app.inject({
      method: 'POST',
      url: '/orders',
      headers: device,
      payload: { id: orderId, locationId: LOCATION },
    });
    await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items`,
      headers: device,
      payload: {
        id: 'i1',
        productId: randomUUID(),
        productName: 'x',
        quantity: 1,
        unitPriceMinor: 100,
      },
    });

    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items/i1/void`,
      headers: {
        ...device,
        'x-employee-assertion': makeAssertion(keys, {
          tenant_id: TENANT_A,
          employee_id: MANAGER,
          permissions: ['orders.add_item', 'orders.cancel_sent_item'],
        }),
      },
      payload: {},
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('EMPLOYEE_ASSERTION_INVALID');
    await app.close();
    db.close();
  });
});
