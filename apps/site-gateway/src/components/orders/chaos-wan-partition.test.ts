import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { runMigrations } from '../../database/migrate.js';
import { LocalOrderService } from './local-order.service.js';
import { registerOrderRoutes } from './order-routes.js';
import { OutboxWorker } from '../outbox-worker.js';
import {
  DeviceAuthService,
  registerDeviceAuth,
  generateDeviceCredential,
  sha256Hex,
} from '../../core/device-auth.js';
import { EmployeeAssertionVerifier } from '../../core/employee-assertion.js';

/**
 * CHAOS TEST 1 of 2 — "cloud-api unreachable / WAN partition simulation".
 *
 * What this proves, for real, in this sandbox:
 *
 *   Site Gateway's real HTTP routes (the same ones apps/pos-web calls — see
 *   apps/pos-web/src/stores/cart.ts's `gatewayClient` usage and
 *   apps/site-gateway/src/components/orders/order-routes.ts) accept and durably persist a
 *   full order-create -> add-item -> send-to-kitchen -> cash-payment flow via real
 *   `fastify.inject()` HTTP calls against a real Fastify instance and a real better-sqlite3
 *   database, with ZERO dependency on cloud-api being reachable. `OutboxWorker` is then pointed
 *   at a real closed TCP port (nothing listens there in this sandbox — verified via a real
 *   `fetch()` call, not a mock) to prove the local flow's success does not depend on that call
 *   ever succeeding, and that a real connection failure against that unreachable endpoint is
 *   handled exactly the way `outbox-worker.test.ts`'s mocked-fetch tests already assert (row
 *   kept, retry metadata written, nothing lost) -- except here the failure is a genuine OS-level
 *   ECONNREFUSED from a real socket, not a mocked rejection.
 *
 * What this does NOT prove (be honest about the boundary):
 *
 *   - This does not start a second real process for pos-web or a real cloud-api and route
 *     traffic between them over an actual LAN/WAN link with real latency/packet loss. It proves
 *     the Gateway's own HTTP surface + SQLite writes are cloud-independent, using the exact
 *     route handlers pos-web calls, not a simulation of pos-web itself.
 *   - "Unreachable" here is modeled by pointing at a closed local TCP port, which is a
 *     real, verifiable network failure (ECONNREFUSED) but is not the same failure mode as a
 *     silently-dropped WAN link (which would time out rather than refuse immediately). See
 *     `docs/runbooks/chaos-testing.md` for how to test the timeout/black-hole variant against a
 *     real deployed stack with `tc netem`/toxiproxy.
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

/** A TCP port on localhost that is guaranteed to have nothing listening on it in this sandbox
 * (Node itself refuses to bind to port 0 meaning "unreachable" in URL form, so we pick a
 * high, unprivileged, unassigned port -- port 65533 -- rather than relying on any well-known
 * service being absent). A real `fetch()` against this will get a real OS-level ECONNREFUSED,
 * not a simulated one. */
const UNREACHABLE_CLOUD_URL = 'http://127.0.0.1:65533/api/v1/sync/events';

const DEVICE_ID = 'dev-chaos-pos-1';
const TENANT_ID = 'tenant-chaos-1';
const LOCATION_ID = 'loc-chaos-1';

describe('CHAOS: cloud-api unreachable / WAN partition simulation', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let localOrderService: LocalOrderService;
  let outboxWorker: OutboxWorker;
  let credential: string;
  /** Every request now carries the pairing-issued device credential (core/device-auth.ts). */
  let authHeaders: Record<string, string>;

  beforeEach(() => {
    db = makeDb();
    const logger = makeLogger();
    localOrderService = new LocalOrderService(db, logger);

    // A really-paired device, as DevicePairingService writes one (only the credential digest).
    credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES (?, 'site-chaos', 'POS 1', ?, ?, ?, 'active')`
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

    // Point the real OutboxWorker at a real, verifiably-unreachable endpoint -- no mocked
    // fetch. This is the "cloud-api is unreachable" condition, produced by a real closed port.
    outboxWorker = new OutboxWorker(
      db,
      logger,
      {
        syncEndpointUrl: UNREACHABLE_CLOUD_URL,
        gatewayId: 'chaos-test-gateway',
        tenantId: TENANT_ID,
        requestTimeoutMs: 2000,
      },
      fetch // real global fetch, not a mock
    );
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('completes the full local order lifecycle over real HTTP routes with cloud-api completely unreachable', async () => {
    const orderId = randomUUID();
    const itemId = randomUUID();
    const paymentId = randomUUID();

    // 1. Create order -- POST /orders (real HTTP, real SQLite write)
    const createRes = await app.inject({
      method: 'POST',
      url: '/orders',
      headers: authHeaders,
      payload: {
        id: orderId,
        tenantId: TENANT_ID,
        locationId: LOCATION_ID,
        employeeId: 'emp-1',
        type: 'dine_in',
        currency: 'RSD',
        businessDate: '2026-08-18',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json();
    expect(created.id).toBe(orderId);
    expect(created.synced).toBe(false); // honest -- nothing has synced, cloud was never contacted

    // 2. Add an item -- POST /orders/:id/items
    const addItemRes = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items`,
      headers: authHeaders,
      payload: {
        id: itemId,
        productId: 'a5a5a5a5-0000-4000-8000-00000000e5e5',
        productName: 'Espresso',
        quantity: 2,
        unitPriceMinor: 25000,
        kitchenStation: 'bar',
        employeeId: 'emp-1',
      },
    });
    expect(addItemRes.statusCode).toBe(201);
    expect(addItemRes.json().totalMinor).toBe(50000);

    // 3. Send to kitchen -- POST /orders/:id/send-to-kitchen
    const sendRes = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/send-to-kitchen`,
      headers: authHeaders,
      payload: { employeeId: 'emp-1' },
    });
    expect(sendRes.statusCode).toBe(200);
    expect(sendRes.json().status).toBe('sent');

    // 4. Capture cash payment -- POST /orders/:id/payments
    const payRes = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/payments`,
      headers: authHeaders,
      payload: {
        id: paymentId,
        methodType: 'cash',
        amountMinor: 50000,
        employeeId: 'emp-1',
      },
    });
    expect(payRes.statusCode).toBe(201);
    expect(payRes.json().status).toBe('captured');

    // --- Assert real rows landed in real SQLite tables, independent of cloud-api ---
    const orderRow = db.prepare('SELECT * FROM local_orders WHERE id = ?').get(orderId);
    expect(orderRow).toBeTruthy();

    const itemRow = db.prepare('SELECT * FROM local_order_items WHERE id = ?').get(itemId) as any;
    expect(itemRow).toBeTruthy();
    expect(itemRow.status).toBe('sent');

    const paymentRow = db
      .prepare('SELECT * FROM local_payments WHERE id = ?')
      .get(paymentId) as any;
    expect(paymentRow).toBeTruthy();
    expect(paymentRow.amount_minor).toBe(50000);

    // Four outbox events queued (create, add-item, send-to-kitchen, payment), all undelivered --
    // this is expected and correct while cloud is unreachable, not a bug.
    const pendingOutbox = db
      .prepare('SELECT event_type FROM outbox WHERE processed_at IS NULL ORDER BY created_at ASC')
      .all() as Array<{ event_type: string }>;
    expect(pendingOutbox.map((r) => r.event_type)).toEqual([
      'order.created.offline',
      'order.item_added.offline',
      'order.sent_to_kitchen.offline',
      'order.payment_recorded.offline',
    ]);

    // --- Now actually attempt delivery against the real unreachable endpoint ---
    // This is a real fetch() to a real closed port -- proves the failure is a genuine network
    // failure, not a stubbed rejection, and that the Gateway handles it exactly as designed:
    // nothing lost, nothing double-applied, no crash.
    await outboxWorker.pollOnce();

    const afterAttempt = db
      .prepare(
        'SELECT id, processed_at, retry_count, last_error FROM outbox ORDER BY created_at ASC'
      )
      .all() as Array<{
      id: string;
      processed_at: string | null;
      retry_count: number;
      last_error: string | null;
    }>;

    expect(afterAttempt).toHaveLength(4);
    for (const row of afterAttempt) {
      expect(row.processed_at).toBeNull(); // nothing falsely marked delivered
    }
    // All four events belong to one order, and the worker keeps an aggregate in order: only its
    // oldest event is sent while it is undelivered. One real attempt, one real failure, recorded;
    // the other three wait their turn rather than racing ahead of order.created.offline.
    const [head, ...followers] = afterAttempt;
    expect(head.retry_count).toBe(1);
    expect(head.last_error).toBeTruthy(); // a real error message from a real failed connection
    for (const row of followers) {
      expect(row.retry_count).toBe(0);
    }

    // The local order is still fully usable/readable via the Gateway's own local-read route,
    // completely independent of whether cloud-api ever comes back.
    const localReadRes = await app.inject({
      method: 'GET',
      url: `/orders/${orderId}/local`,
      headers: authHeaders,
    });
    expect(localReadRes.statusCode).toBe(200);
    expect(localReadRes.json().synced).toBe(false);
  });

  // Card is recorded offline: the standalone terminal authorises with its own acquirer, the
  // gateway only records the confirmed outcome (card split-bill spec §3.3).
  it('records a card payment with cloud-api unreachable', async () => {
    const orderId = randomUUID();
    await app.inject({
      method: 'POST',
      url: '/orders',
      headers: authHeaders,
      payload: { id: orderId, tenantId: TENANT_ID, locationId: LOCATION_ID },
    });
    await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items`,
      headers: authHeaders,
      payload: {
        productId: randomUUID(),
        productName: 'Espreso',
        quantity: 1,
        unitPriceMinor: 1000,
      },
    });

    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/payments`,
      headers: authHeaders,
      payload: { methodType: 'card', amountMinor: 1000 },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().methodType).toBe('card');
    expect(res.json().summary).toMatchObject({ remainingMinor: 0, closed: true });
  });

  it('still rejects a voucher payment with 400', async () => {
    const orderId = randomUUID();
    await app.inject({
      method: 'POST',
      url: '/orders',
      headers: authHeaders,
      payload: { id: orderId, tenantId: TENANT_ID, locationId: LOCATION_ID },
    });

    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/payments`,
      headers: authHeaders,
      payload: { methodType: 'voucher', amountMinor: 1000 },
    });

    expect(res.statusCode).toBe(400);
  });
});
