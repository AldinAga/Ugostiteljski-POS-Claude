import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { runMigrations } from '../../database/migrate.js';
import { LocalOrderService, STALE_DEAD_LETTER_REASON } from './local-order.service.js';
import { CONFIRM_TIMEOUT_MS, registerOrderRoutes } from './order-routes.js';
import {
  CloudConfigError,
  CloudOrderRefusedError,
  CloudUnreachableError,
  type CloudOrderClient,
  type CloudOrderSnapshot,
} from './cloud-order-client.js';
import {
  DeviceAuthService,
  registerDeviceAuth,
  generateDeviceCredential,
  sha256Hex,
} from '../../core/device-auth.js';
import { EmployeeAssertionVerifier } from '../../core/employee-assertion.js';
import { makeAssertion, makeKeyPair } from '../../test-support/employee-assertion.js';

/**
 * Reopening an occupied table from the till (offline-first):
 *   GET  /orders/open?tableId=…   the table's open LOCAL bill (reopens with the WAN down);
 *                                 online, confirmed against the cloud first (ruling R-C);
 *   POST /orders/:id/adopt        take over a cloud-only (QR guest) bill. The gateway reads it
 *                                 from the cloud ITSELF, validates it, and only then claims it
 *                                 at exactly that version (review N1); the till sends nothing but
 *                                 the table (ruling R-A, review C1).
 * Every refusal test also checks what the CLOUD was told: nothing claimed, or claim released.
 */

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

const TENANT = 'tenant-tbl-1';
const LOCATION = 'loc-tbl-1';
const OTHER_LOCATION = 'loc-tbl-9';
const OTHER_TENANT = 'tenant-tbl-2';
const TABLE = 'table-7';
// 2026-10-01 22:30 UTC = 2026-10-02 00:30 in Belgrade: the business day already turned there.
const NOW = new Date('2026-10-01T22:30:00Z');

const keys = makeKeyPair();
/** A manager allowed every void (voids need a cloud-signed employee assertion). */
const manager = () => ({
  'x-employee-assertion': makeAssertion(keys, {
    tenant_id: TENANT,
    employee_id: 'emp-manager',
    permissions: ['orders.add_item', 'orders.cancel_sent_item', 'payments.void'],
  }),
});

function sqliteTime(date: Date): string {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

function outboxEvents(db: Database.Database, orderId: string): string[] {
  return (
    db
      .prepare(`SELECT event_type FROM outbox WHERE aggregate_id = ? ORDER BY rowid`)
      .all(orderId) as Array<{ event_type: string }>
  ).map((r) => r.event_type);
}

function cloudOrder(id: string, overrides: Partial<CloudOrderSnapshot> = {}): CloudOrderSnapshot {
  return {
    id,
    status: 'sent',
    locationId: LOCATION,
    tableId: TABLE,
    areaId: null,
    currency: 'RSD',
    businessDate: '2026-10-02',
    totalMinor: 210000,
    paidMinor: 0,
    adoptedByDeviceId: null,
    version: '3@2026-10-02T09:00:00.000Z',
    items: [
      {
        id: randomUUID(),
        productId: 'prod-cevapi',
        productName: 'Ćevapi',
        quantity: 2,
        unitPriceMinor: 90000,
        lineTotalMinor: 180000,
        status: 'served',
        note: 'Bez luka',
        modifiers: [{ modifierId: null, name: 'Kajmak', priceDeltaMinor: 0, quantity: 1 }],
      },
      {
        id: randomUUID(),
        productId: 'prod-sok',
        productName: 'Sok',
        quantity: 1,
        unitPriceMinor: 25000,
        lineTotalMinor: 30000,
        status: 'pending',
        note: null,
        modifiers: [{ modifierId: 'm-led', name: 'Led', priceDeltaMinor: 5000, quantity: 1 }],
      },
      {
        id: randomUUID(),
        productId: 'prod-pivo',
        productName: 'Pivo',
        quantity: 1,
        unitPriceMinor: 35000,
        lineTotalMinor: 35000,
        status: 'voided',
        note: null,
        modifiers: [],
      },
    ],
    payments: [],
    ...overrides,
  };
}

describe('table orders: open lookup and cloud adoption', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let headers: Record<string, string>;
  let otherHeaders: Record<string, string>;
  let otherLocationHeaders: Record<string, string>;
  let cloud: {
    adopt: ReturnType<typeof vi.fn>;
    snapshot: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
  };
  let service: LocalOrderService;

  function addDevice(id: string, tenantId: string, locationId = LOCATION) {
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES (?, 'site-tbl', ?, ?, ?, ?, 'active')`
    ).run(id, id, sha256Hex(credential), tenantId, locationId);
    return { 'x-device-id': id, 'x-device-credential': credential };
  }

  async function openLocalOrder(tableId: string, h = headers, locationId = LOCATION) {
    const id = randomUUID();
    const res = await app.inject({
      method: 'POST',
      url: '/orders',
      headers: h,
      payload: { id, locationId, tableId },
    });
    expect(res.statusCode).toBe(201);
    return id;
  }

  async function addItem(orderId: string, unitPriceMinor = 20000) {
    const res = await app.inject({
      method: 'POST',
      url: `/orders/${orderId}/items`,
      headers,
      payload: { productId: randomUUID(), productName: 'Espresso', quantity: 1, unitPriceMinor },
    });
    expect(res.statusCode).toBe(201);
  }

  function setAge(orderId: string, createdAt: Date, businessDate: string) {
    db.prepare(`UPDATE local_orders SET created_at = ?, business_date = ? WHERE id = ?`).run(
      sqliteTime(createdAt),
      businessDate,
      orderId
    );
  }

  function markDelivered(orderId: string) {
    db.prepare(`UPDATE outbox SET processed_at = datetime('now') WHERE aggregate_id = ?`).run(
      orderId
    );
  }

  function lookup(h = headers) {
    return app.inject({ method: 'GET', url: `/orders/open?tableId=${TABLE}`, headers: h });
  }

  function adopt(orderId: string, payload: Record<string, unknown> = { tableId: TABLE }) {
    return app.inject({ method: 'POST', url: `/orders/${orderId}/adopt`, headers, payload });
  }

  /** The cloud holds `snapshot`; a claim at its version succeeds. */
  function cloudHas(snapshot: CloudOrderSnapshot) {
    cloud.snapshot.mockResolvedValue(snapshot);
    cloud.adopt.mockResolvedValue({ ...snapshot, adoptedByDeviceId: 'gw' });
  }

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    headers = addDevice('pos-tbl-1', TENANT);
    otherHeaders = addDevice('pos-tbl-2', OTHER_TENANT);
    otherLocationHeaders = addDevice('pos-tbl-3', TENANT, OTHER_LOCATION);
    cloud = { adopt: vi.fn(), snapshot: vi.fn(), release: vi.fn().mockResolvedValue(undefined) };
    // Default: the cloud is unreachable, so the lookup keeps local bills (offline behaviour).
    cloud.snapshot.mockRejectedValue(new CloudUnreachableError('down'));
    cloud.adopt.mockRejectedValue(new CloudUnreachableError('down'));
    service = new LocalOrderService(db, logger, { timeZone: 'Europe/Belgrade', now: () => NOW });
    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger);
    registerOrderRoutes(
      app,
      service,
      logger,
      new EmployeeAssertionVerifier({
        publicKey: keys.publicKey,
        now: () => new Date(),
        logger,
        observeIssuedAt: () => {},
      }),
      cloud as unknown as CloudOrderClient
    );
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  describe('GET /orders/open', () => {
    it("returns the table's open local bill with its items (cloud unreachable: kept)", async () => {
      const orderId = await openLocalOrder(TABLE);
      await addItem(orderId);
      const res = await lookup();
      expect(res.statusCode).toBe(200);
      expect(res.json().order).toMatchObject({ id: orderId, totalMinor: 20000 });
    });

    it('answers null when the table has no open local bill', async () => {
      await openLocalOrder('another-table');
      expect((await lookup()).json()).toEqual({ order: null, orders: [] });
    });

    it('skips a bill that is already paid (closed locally)', async () => {
      const orderId = await openLocalOrder(TABLE);
      await addItem(orderId);
      await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/payments`,
        headers,
        payload: { amountMinor: 20000 },
      });
      expect((await lookup()).json()).toEqual({ order: null, orders: [] });
    });

    it("never returns another tenant's or another location's bill for the same table id", async () => {
      const liveItem = db.prepare(
        `INSERT INTO local_order_items (id, local_order_id, product_name, quantity,
           unit_price_minor, line_total_minor) VALUES (?, ?, 'X', 1, 100, 100)`
      );
      // Both have a live item, so only the tenant / location predicates can exclude them.
      liveItem.run(randomUUID(), await openLocalOrder(TABLE, otherHeaders));
      liveItem.run(randomUUID(), await openLocalOrder(TABLE, otherLocationHeaders, OTHER_LOCATION));
      expect((await lookup()).json()).toEqual({ order: null, orders: [] });
    });

    it('requires an authenticated device', async () => {
      const res = await app.inject({ method: 'GET', url: `/orders/open?tableId=${TABLE}` });
      expect(res.statusCode).toBe(401);
    });

    it("ignores an empty bill from before today's business day in the location's time zone", async () => {
      const old = await openLocalOrder(TABLE);
      setAge(old, new Date(NOW.getTime() - 60 * 60 * 1000), '2026-10-01');
      expect((await lookup()).json()).toEqual({ order: null, orders: [] });

      setAge(old, new Date(NOW.getTime() - 60 * 60 * 1000), '2026-10-02');
      expect((await lookup()).json().order.id).toBe(old);
    });

    it('ignores an empty bill older than 12 hours even on the same business day', async () => {
      const old = await openLocalOrder(TABLE);
      setAge(old, new Date(NOW.getTime() - 13 * 60 * 60 * 1000), '2026-10-02');
      expect((await lookup()).json()).toEqual({ order: null, orders: [] });

      await addItem(old);
      expect((await lookup()).json().order.id).toBe(old);
    });

    it('does not let a newer abandoned empty bill shadow an older real one', async () => {
      const real = await openLocalOrder(TABLE);
      await addItem(real);
      setAge(real, new Date(NOW.getTime() - 20 * 60 * 60 * 1000), '2026-10-01');
      const abandoned = await openLocalOrder(TABLE);
      setAge(abandoned, new Date(NOW.getTime() - 13 * 60 * 60 * 1000), '2026-10-01');
      expect((await lookup()).json().order.id).toBe(real);
    });

    it('online: drops a local bill the cloud has closed, dead-letters its undelivered events, never offers it again', async () => {
      const orderId = await openLocalOrder(TABLE);
      markDelivered(orderId); // the create reached the cloud ...
      await addItem(orderId); // ... this item did not, before the bill was cancelled there
      cloud.snapshot.mockResolvedValue(cloudOrder(orderId, { status: 'cancelled' }));

      expect((await lookup()).json()).toEqual({ order: null, orders: [] });
      expect(cloud.snapshot).toHaveBeenCalledWith(orderId, { timeoutMs: CONFIRM_TIMEOUT_MS });
      const pending = db
        .prepare(
          `SELECT event_type, last_error, dead_lettered_at FROM outbox
            WHERE aggregate_id = ? AND processed_at IS NULL`
        )
        .all(orderId) as Array<{
        event_type: string;
        last_error: string;
        dead_lettered_at: string;
      }>;
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        event_type: 'order.item_added.offline',
        last_error: STALE_DEAD_LETTER_REASON,
      });
      expect(pending[0].dead_lettered_at).toBeTruthy();

      cloud.snapshot.mockRejectedValue(new CloudUnreachableError('down'));
      expect((await lookup()).json()).toEqual({ order: null, orders: [] });
    });

    it('online: keeps a local bill the cloud still has open', async () => {
      const orderId = await openLocalOrder(TABLE);
      await addItem(orderId);
      markDelivered(orderId);
      cloud.snapshot.mockResolvedValue(cloudOrder(orderId, { status: 'sent' }));
      expect((await lookup()).json().order.id).toBe(orderId);
    });

    it('keeps the local bill when the cloud refuses the gateway credential (configuration)', async () => {
      const orderId = await openLocalOrder(TABLE);
      await addItem(orderId);
      markDelivered(orderId);
      cloud.snapshot.mockRejectedValue(new CloudConfigError('401'));
      expect((await lookup()).json().order.id).toBe(orderId);
    });

    it("returns EVERY open bill of the table, oldest first -- the waiter's bill is never hidden by an adopted QR bill (R2)", async () => {
      const waiters = await openLocalOrder(TABLE);
      await addItem(waiters);
      setAge(waiters, new Date(NOW.getTime() - 60 * 60 * 1000), '2026-10-02');
      const qrId = randomUUID();
      cloudHas(cloudOrder(qrId));
      expect((await adopt(qrId)).statusCode).toBe(201);
      cloud.snapshot.mockRejectedValue(new CloudUnreachableError('down'));

      const body = (await lookup()).json();

      expect(body.orders.map((o: { id: string; adopted: boolean }) => [o.id, o.adopted])).toEqual([
        [waiters, false],
        [qrId, true],
      ]);
      expect(body.order.id).toBe(waiters);
    });

    it("re-adopts a bill the cloud already marks as this gateway's when the claim response was lost", async () => {
      const orderId = randomUUID();
      // The earlier claim landed in the cloud, but its response never arrived: nothing local.
      cloudHas({ ...cloudOrder(orderId), adoptedByDeviceId: 'gw' });

      const res = await adopt(orderId);

      expect(res.statusCode).toBe(201);
      expect(cloud.adopt).toHaveBeenCalledTimes(1);
      expect(service.getById(orderId)).not.toBeNull();
    });

    it('does not ask the cloud about a bill it has not received yet', async () => {
      const orderId = await openLocalOrder(TABLE);
      await addItem(orderId);
      expect((await lookup()).json().order.id).toBe(orderId);
      expect(cloud.snapshot).not.toHaveBeenCalled();
    });
  });

  describe('POST /orders/:id/adopt', () => {
    it("reads, validates, then claims at that table and version; mirrors the cloud's bill, emitting nothing", async () => {
      const orderId = randomUUID();
      const snapshot = cloudOrder(orderId, {
        paidMinor: 50000,
        payments: [
          { id: randomUUID(), methodType: 'online', status: 'captured', amountMinor: 50000 },
        ],
      });
      cloudHas(snapshot);

      const res = await adopt(orderId);

      expect(res.statusCode).toBe(201);
      expect(cloud.adopt).toHaveBeenCalledWith(orderId, {
        tableId: TABLE,
        version: snapshot.version,
      });
      expect(cloud.snapshot.mock.invocationCallOrder[0]).toBeLessThan(
        cloud.adopt.mock.invocationCallOrder[0]
      );
      expect(cloud.release).not.toHaveBeenCalled();
      const body = res.json();
      expect(body).toMatchObject({ id: orderId, totalMinor: 210000, synced: true });
      expect(body.items.map((i: { status: string }) => i.status)).toEqual([
        'sent',
        'pending',
        'voided',
      ]);
      expect(outboxEvents(db, orderId)).toEqual([]);

      const summary = (
        await app.inject({ method: 'GET', url: `/orders/${orderId}/payments`, headers })
      ).json();
      expect(summary).toMatchObject({
        totalMinor: 210000,
        paidMinor: 50000,
        remainingMinor: 160000,
      });
      expect(summary.payments[0]).toMatchObject({ methodType: 'online', adopted: true });

      expect((await lookup()).json().order.id).toBe(orderId);
    });

    it("keeps the cloud's opening time as created_at, so a bill opened before a licence lock stays older than the lock", async () => {
      const orderId = randomUUID();
      cloudHas(cloudOrder(orderId, { createdAt: '2026-10-02T08:15:30.000Z' }));
      expect((await adopt(orderId)).statusCode).toBe(201);
      const row = db
        .prepare('SELECT created_at, adopted_at FROM local_orders WHERE id = ?')
        .get(orderId) as { created_at: string; adopted_at: string };
      expect(row.created_at).toBe('2026-10-02 08:15:30');
      // The adoption itself happened now, which is exactly what created_at must NOT be.
      expect(row.adopted_at).not.toBe(row.created_at);
    });

    it('falls back to the adoption time when the cloud sends no usable opening time', async () => {
      for (const createdAt of [undefined, 'not-a-date']) {
        const orderId = randomUUID();
        cloudHas(cloudOrder(orderId, { createdAt }));
        expect((await adopt(orderId)).statusCode).toBe(201);
        const row = db
          .prepare('SELECT created_at, adopted_at FROM local_orders WHERE id = ?')
          .get(orderId) as { created_at: string; adopted_at: string };
        expect(row.created_at).toBe(row.adopted_at);
      }
    });

    it('re-reads and re-validates when the order changed between read and claim', async () => {
      const orderId = await Promise.resolve(randomUUID());
      const first = cloudOrder(orderId);
      const changed = { ...cloudOrder(orderId), version: '4@2026-10-02T09:01:00.000Z' };
      cloud.snapshot.mockResolvedValueOnce(first).mockResolvedValueOnce(changed);
      cloud.adopt
        .mockRejectedValueOnce(new CloudOrderRefusedError(409, 'ORDER_CHANGED', 'changed'))
        .mockResolvedValueOnce({ ...changed, adoptedByDeviceId: 'gw' });

      const res = await adopt(orderId);

      expect(res.statusCode).toBe(201);
      expect(cloud.adopt.mock.calls.map((c) => c[1].version)).toEqual([
        first.version,
        changed.version,
      ]);
    });

    it('takes nothing but the table from the till: money facts in the body are ignored', async () => {
      const orderId = randomUUID();
      cloudHas(cloudOrder(orderId));
      const res = await adopt(orderId, {
        tableId: TABLE,
        items: [{ id: 'x', productName: 'Free', quantity: 1, lineTotalMinor: 1 }],
        payments: [{ id: 'p', methodType: 'cash', amountMinor: 210000 }],
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().totalMinor).toBe(210000);
      const summary = (
        await app.inject({ method: 'GET', url: `/orders/${orderId}/payments`, headers })
      ).json();
      expect(summary).toMatchObject({ paidMinor: 0, payments: [] });
    });

    it('offline: refuses with a clear message, claims nothing, stores nothing', async () => {
      const orderId = randomUUID();
      const res = await adopt(orderId);
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({
        code: 'CLOUD_UNREACHABLE',
        error: 'Račun je otvoren preko QR menija — potrebna je veza sa serverom.',
      });
      expect(cloud.adopt).not.toHaveBeenCalled();
      expect(service.getById(orderId)).toBeNull();
    });

    it('a refused credential is reported as a configuration error, not as "offline"', async () => {
      cloud.snapshot.mockRejectedValue(new CloudConfigError('403'));
      const res = await adopt(randomUUID());
      expect(res.statusCode).toBe(502);
      expect(res.json().code).toBe('CLOUD_CONFIG');
      expect(cloud.adopt).not.toHaveBeenCalled();
    });

    it.each([
      [404, 'NOT_FOUND'],
      [409, 'ORDER_ADOPTED_ELSEWHERE'],
    ])('passes a cloud claim refusal through (%s %s); nothing to release', async (status, code) => {
      const orderId = randomUUID();
      cloud.snapshot.mockResolvedValue(cloudOrder(orderId));
      cloud.adopt.mockRejectedValue(new CloudOrderRefusedError(status, code, 'ne'));
      const res = await adopt(orderId);
      expect(res.statusCode).toBe(status);
      expect(res.json().code).toBe(code);
      expect(cloud.release).not.toHaveBeenCalled();
      expect(service.getById(orderId)).toBeNull();
    });

    // Each corruption is the ONLY thing wrong with its snapshot, and the refusal text is asserted,
    // so deleting any one guard fails exactly its own case (reviews N4, c26d5c5).
    it.each<[string, (s: CloudOrderSnapshot) => void, string]>([
      [
        'the order is at another table',
        (s) => void (s.tableId = 'table-99'),
        'Porudžbina pripada drugom stolu',
      ],
      [
        'the order is at another location',
        (s) => void (s.locationId = OTHER_LOCATION),
        'Porudžbina pripada drugoj lokaciji',
      ],
      [
        'the order is no longer open',
        (s) => void (s.status = 'closed'),
        'Porudžbina više nije otvorena',
      ],
      [
        'the lines do not add up to the total',
        (s) => void (s.totalMinor += 1),
        'Ukupan iznos se ne poklapa sa stavkama (popust ili napojnica na računu)',
      ],
      [
        'a line total is not quantity × price',
        (s) => {
          s.items[0].lineTotalMinor += 100;
          s.totalMinor += 100;
        },
        'Iznos stavke ne odgovara ceni — naplatite račun na serveru',
      ],
      [
        // Price −100 but a +500 modifier: the unit stays positive and the line still adds up.
        'a price is negative',
        (s) => {
          s.items[0].unitPriceMinor = -100;
          s.items[0].modifiers = [
            { modifierId: null, name: 'X', priceDeltaMinor: 500, quantity: 1 },
          ];
          s.items[0].lineTotalMinor = 2 * 400;
          s.totalMinor = 800 + 30000;
        },
        'Neispravna cena stavke',
      ],
      [
        'a quantity is zero',
        (s) => {
          s.items[0].quantity = 0;
          s.items[0].lineTotalMinor = 0;
          s.totalMinor = 30000;
        },
        'Neispravna količina stavke',
      ],
      [
        // A negative modifier larger than the price: unit −200, line −200, total adjusted.
        'a modifier makes the unit price negative',
        (s) => {
          s.items[0].quantity = 1;
          s.items[0].unitPriceMinor = 100;
          s.items[0].modifiers = [
            { modifierId: null, name: 'Popust', priceDeltaMinor: -300, quantity: 1 },
          ];
          s.items[0].lineTotalMinor = -200;
          s.totalMinor = -200 + 30000;
        },
        'Cena stavke sa modifikatorima je negativna',
      ],
      [
        'held payments exceed the total',
        (s) =>
          void (s.payments = [
            { id: randomUUID(), methodType: 'cash', status: 'captured', amountMinor: 210001 },
          ]),
        'Uplaćeno je više od iznosa računa',
      ],
      [
        'a payment method is unknown',
        (s) =>
          void (s.payments = [
            { id: randomUUID(), methodType: 'crypto', status: 'captured', amountMinor: 1 },
          ]),
        'Nepoznat način plaćanja',
      ],
    ])('refuses BEFORE claiming when %s (cloud untouched)', async (_label, corrupt, message) => {
      const orderId = randomUUID();
      const snapshot = cloudOrder(orderId);
      corrupt(snapshot);
      cloud.snapshot.mockResolvedValue(snapshot);

      const res = await adopt(orderId);

      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ code: 'ADOPT_REFUSED', error: message });
      expect(cloud.adopt).not.toHaveBeenCalled();
      expect(cloud.release).not.toHaveBeenCalled();
      expect(service.getById(orderId)).toBeNull();
    });

    it('returns a bill it already holds without asking the cloud again', async () => {
      const orderId = randomUUID();
      cloudHas(cloudOrder(orderId));
      await adopt(orderId);
      cloud.adopt.mockClear();
      cloud.snapshot.mockClear();

      const again = await adopt(orderId);
      expect(again.statusCode).toBe(200);
      expect(again.json().items).toHaveLength(3);
      expect(cloud.adopt).not.toHaveBeenCalled();
      expect(cloud.snapshot).not.toHaveBeenCalled();
      expect(outboxEvents(db, orderId)).toEqual([]);
    });

    it('will not hand back a bill already paid here (ORDER_CLOSED_LOCALLY)', async () => {
      const orderId = await openLocalOrder(TABLE);
      await addItem(orderId);
      await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/payments`,
        headers,
        payload: { amountMinor: 20000 },
      });
      const res = await adopt(orderId);
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('ORDER_CLOSED_LOCALLY');
      expect(cloud.adopt).not.toHaveBeenCalled();
    });

    it('is a 404 for a bill of another location or tenant held here', async () => {
      const elsewhere = await openLocalOrder(TABLE, otherLocationHeaders, OTHER_LOCATION);
      expect((await adopt(elsewhere)).statusCode).toBe(404);
      const foreign = await openLocalOrder(TABLE, otherHeaders);
      expect((await adopt(foreign)).statusCode).toBe(404);
      expect(cloud.adopt).not.toHaveBeenCalled();
    });

    it('item id collisions after the claim: released in the cloud; another tenant is a 404, the same tenant a 409', async () => {
      const first = randomUUID();
      const snapshot = cloudOrder(first);
      cloudHas(snapshot);
      await adopt(first);

      const second = randomUUID();
      cloudHas({ ...snapshot, id: second });
      const sameTenant = await adopt(second);
      expect(sameTenant.statusCode).toBe(409);
      expect(sameTenant.json().code).toBe('ADOPT_REFUSED');
      expect(cloud.release).toHaveBeenCalledWith(second);

      const third = randomUUID();
      cloudHas({ ...snapshot, id: third });
      const res = await app.inject({
        method: 'POST',
        url: `/orders/${third}/adopt`,
        headers: otherHeaders,
        payload: { tableId: TABLE },
      });
      expect(res.statusCode).toBe(404);
      expect(cloud.release).toHaveBeenCalledWith(third);
    });

    it('payment id collision within the tenant is refused and the claim released', async () => {
      const paymentId = randomUUID();
      const first = randomUUID();
      cloudHas(
        cloudOrder(first, {
          payments: [{ id: paymentId, methodType: 'card', status: 'captured', amountMinor: 1000 }],
        })
      );
      await adopt(first);
      const second = randomUUID();
      cloudHas({
        ...cloudOrder(second),
        payments: [{ id: paymentId, methodType: 'card', status: 'captured', amountMinor: 1000 }],
      });
      const res = await adopt(second);
      expect(res.statusCode).toBe(409);
      expect(cloud.release).toHaveBeenCalledWith(second);
      expect(service.getById(second)).toBeNull();
    });

    it('syncs only what the till does afterwards; the closing receipt lists every tender', async () => {
      const orderId = randomUUID();
      const snapshot = cloudOrder(orderId, {
        paidMinor: 10000,
        payments: [
          { id: randomUUID(), methodType: 'online', status: 'captured', amountMinor: 10000 },
        ],
      });
      cloudHas(snapshot);
      await adopt(orderId);

      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/orders/${orderId}/items`,
            headers,
            payload: {
              productId: randomUUID(),
              productName: 'Kafa',
              quantity: 1,
              unitPriceMinor: 20000,
            },
          })
        ).statusCode
      ).toBe(201);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/orders/${orderId}/items/${snapshot.items[1].id}/void`,
            headers: { ...headers, ...manager() },
            payload: {},
          })
        ).statusCode
      ).toBe(200);
      const overpay = await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/payments`,
        headers,
        payload: { amountMinor: 190001 },
      });
      expect(overpay.statusCode).toBe(409);
      const pay = await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/payments`,
        headers,
        payload: { amountMinor: 190000 },
      });
      const closing = pay.json().summary;
      expect(closing).toMatchObject({ paidMinor: 200000, closed: true });
      expect(
        closing.payments.map((p: { methodType: string; amountMinor: number }) => [
          p.methodType,
          p.amountMinor,
        ])
      ).toEqual([
        ['online', 10000],
        ['cash', 190000],
      ]);
      expect(outboxEvents(db, orderId)).toEqual([
        'order.item_added.offline',
        'order.item_voided.offline',
        'order.payment_recorded.offline',
      ]);
    });

    it('refuses to void a payment taken in the cloud, and emits nothing', async () => {
      const orderId = randomUUID();
      const paymentId = randomUUID();
      cloudHas(
        cloudOrder(orderId, {
          payments: [{ id: paymentId, methodType: 'card', status: 'captured', amountMinor: 10000 }],
        })
      );
      await adopt(orderId);
      const res = await app.inject({
        method: 'POST',
        url: `/orders/${orderId}/payments/${paymentId}/void`,
        headers: { ...headers, ...manager() },
        payload: {},
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('PAYMENT_ADOPTED');
      expect(outboxEvents(db, orderId)).toEqual([]);
      expect(db.prepare(`SELECT status FROM local_payments WHERE id = ?`).get(paymentId)).toEqual({
        status: 'captured',
      });
    });
  });
});
