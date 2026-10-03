import { ConflictException, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { OrderService } from '../../src/modules/orders/order.service';
import {
  GUEST_ORDER_ADOPTED_MESSAGE,
  OrderAdoptionService,
  type DeviceScope,
} from '../../src/modules/sync/order-adoption.service';
import { SyncService } from '../../src/modules/sync/sync.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * A Site Gateway adopting a QR guest's order, on the real SQL (reviews C1/I1/N1/N2): the claim
 * UPDATE's tenant / location / table / version / open / not-adopted-elsewhere predicates, the
 * release, one open guest bill per table, and the guest refusals that ride on the row claims.
 */
describe('Order adoption by a Site Gateway on Postgres', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let adoption: OrderAdoptionService;
  let orders: OrderService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    adoption = new OrderAdoptionService(db);
    orders = new OrderService(db);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function seed() {
    const suffix = `adopt-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Tenant ${suffix}`, slug: `tenant-${suffix}` })
      .returning();
    const [legalEntity] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const location = async (code: string) =>
      (
        await db
          .insert(schema.locations)
          .values({
            tenantId: tenant.id,
            legalEntityId: legalEntity.id,
            name: `Location ${code}`,
            code: `${code}-${suffix}`,
          })
          .returning()
      )[0];
    const here = await location('a');
    const elsewhere = await location('b');
    const [area] = await db
      .insert(schema.areas)
      .values({ locationId: here.id, name: 'Sala', code: `sala-${suffix}` })
      .returning();
    const table = async (number: number) =>
      (await db.insert(schema.tables).values({ areaId: area.id, number }).returning())[0];
    const table1 = await table(1);
    const table2 = await table(2);
    const device = async (locationId: string, name: string) =>
      (
        await db
          .insert(schema.devices)
          .values({
            tenantId: tenant.id,
            locationId,
            deviceType: 'site_gateway',
            name,
            credentialHash: `hash-${name}-${suffix}`,
          })
          .returning()
      )[0];
    const gateway = await device(here.id, 'gw-1');
    const otherGateway = await device(here.id, 'gw-2');
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: tenant.id,
        locationId: here.id,
        tableId: table1.id,
        orderNumber: 1,
        businessDate: '2026-10-02',
        status: 'sent',
      })
      .returning();
    const scope: DeviceScope = { tenantId: tenant.id, locationId: here.id, deviceId: gateway.id };
    return { tenant, here, elsewhere, table1, table2, gateway, otherGateway, order, scope };
  }

  /** What the gateway does: read, (validate), then claim exactly what it read. */
  async function claim(scope: DeviceScope, orderId: string) {
    const snapshot = await adoption.getSnapshot(scope, orderId);
    return adoption.adoptForDevice(scope, orderId, {
      tableId: snapshot.tableId!,
      version: snapshot.version,
    });
  }

  async function adoptedBy(orderId: string) {
    const [row] = await db.select().from(schema.orders).where(eq(schema.orders.id, orderId));
    return row.adoptedByDeviceId as string | null;
  }

  function guestCreate(s: Awaited<ReturnType<typeof seed>>, tableId: string) {
    return orders.create(
      { tenantId: s.tenant.id, locationId: s.here.id, tableId, businessDate: '2026-10-02' },
      { guestTableId: tableId }
    );
  }

  it('snapshots items, held payments (net) and totals, and marks the order adopted', async () => {
    const s = await seed();
    await orders.addItem(
      s.order.id,
      { productName: 'Ćevapi', quantity: 2, unitPriceMinor: 90000 },
      { tenantId: s.tenant.id, priceSource: 'caller' }
    );
    const base = {
      tenantId: s.tenant.id,
      locationId: s.here.id,
      orderId: s.order.id,
      currency: 'RSD',
    };
    await db.insert(schema.payments).values([
      { ...base, methodType: 'online', status: 'captured', amountMinor: 50000 },
      {
        ...base,
        methodType: 'card',
        status: 'partially_refunded',
        amountMinor: 30000,
        metadata: { refundedMinor: 10000 },
      },
      { ...base, methodType: 'cash', status: 'voided', amountMinor: 99999 },
    ]);

    const snapshot = await claim(s.scope, s.order.id);

    expect(snapshot).toMatchObject({ id: s.order.id, status: 'sent', totalMinor: 180000 });
    expect(snapshot.items.map((i) => [i.productName, i.quantity, i.lineTotalMinor])).toEqual([
      ['Ćevapi', 2, 180000],
    ]);
    expect(snapshot.payments.map((p) => [p.methodType, p.amountMinor]).sort()).toEqual([
      ['card', 20000],
      ['online', 50000],
    ]);
    expect(await adoptedBy(s.order.id)).toBe(s.gateway.id);
  });

  it('is a 404 for an order of another location of the same tenant (and adopts nothing)', async () => {
    const s = await seed();
    const outside = { ...s.scope, locationId: s.elsewhere.id };
    await expect(adoption.getSnapshot(outside, s.order.id)).rejects.toBeInstanceOf(
      NotFoundException
    );
    const snapshot = await adoption.getSnapshot(s.scope, s.order.id);
    await expect(
      adoption.adoptForDevice(outside, s.order.id, {
        tableId: s.table1.id,
        version: snapshot.version,
      })
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(await adoptedBy(s.order.id)).toBeNull();
  });

  it("is a 404 for another tenant's order", async () => {
    const s = await seed();
    const other = await seed();
    const snapshot = await adoption.getSnapshot(s.scope, s.order.id);
    await expect(
      adoption.adoptForDevice({ ...other.scope, locationId: s.here.id }, s.order.id, {
        tableId: s.table1.id,
        version: snapshot.version,
      })
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(await adoptedBy(s.order.id)).toBeNull();
  });

  it('never claims at a table other than the one the gateway named (N1)', async () => {
    const s = await seed();
    const snapshot = await adoption.getSnapshot(s.scope, s.order.id);
    await expect(
      adoption.adoptForDevice(s.scope, s.order.id, {
        tableId: s.table2.id,
        version: snapshot.version,
      })
    ).rejects.toMatchObject({ response: { code: 'ORDER_TABLE_MISMATCH' } });
    expect(await adoptedBy(s.order.id)).toBeNull();
  });

  it('never claims an order that changed after the gateway validated it (N1)', async () => {
    const s = await seed();
    const snapshot = await adoption.getSnapshot(s.scope, s.order.id);
    // The guest adds an item between the gateway's read and its claim.
    await orders.addItem(
      s.order.id,
      { productName: 'Pivo', quantity: 1, unitPriceMinor: 30000 },
      { tenantId: s.tenant.id, priceSource: 'caller', guest: true }
    );
    await expect(
      adoption.adoptForDevice(s.scope, s.order.id, {
        tableId: s.table1.id,
        version: snapshot.version,
      })
    ).rejects.toMatchObject({ response: { code: 'ORDER_CHANGED' } });
    expect(await adoptedBy(s.order.id)).toBeNull();
    // Re-read, re-validate, claim: lands.
    await expect(claim(s.scope, s.order.id)).resolves.toMatchObject({ totalMinor: 30000 });
  });

  it('refuses a closed order, and an order another gateway already adopted', async () => {
    const s = await seed();
    await claim(s.scope, s.order.id);
    // The same gateway may repeat it (lost response) ...
    await expect(claim(s.scope, s.order.id)).resolves.toMatchObject({
      adoptedByDeviceId: s.gateway.id,
    });
    // ... another may not.
    await expect(
      claim({ ...s.scope, deviceId: s.otherGateway.id }, s.order.id)
    ).rejects.toBeInstanceOf(ConflictException);
    expect(await adoptedBy(s.order.id)).toBe(s.gateway.id);

    const closed = await seed();
    await db
      .update(schema.orders)
      .set({ status: 'closed' })
      .where(eq(schema.orders.id, closed.order.id));
    await expect(claim(closed.scope, closed.order.id)).rejects.toBeInstanceOf(ConflictException);
    expect(await adoptedBy(closed.order.id)).toBeNull();
  });

  it('release: only the claiming device can undo its claim (N1)', async () => {
    const s = await seed();
    await claim(s.scope, s.order.id);

    await expect(
      adoption.releaseForDevice({ ...s.scope, deviceId: s.otherGateway.id }, s.order.id)
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(await adoptedBy(s.order.id)).toBe(s.gateway.id);

    await expect(adoption.releaseForDevice(s.scope, s.order.id)).resolves.toEqual({
      released: true,
    });
    expect(await adoptedBy(s.order.id)).toBeNull();
    // The guest may order again once released.
    await expect(guestCreate(s, s.table1.id)).resolves.toMatchObject({ id: s.order.id });
  });

  it('keeps ONE open guest bill per table: a second guest submit continues it (N2a)', async () => {
    const s = await seed();
    const first = await guestCreate(s, s.table2.id);
    const second = await guestCreate(s, s.table2.id);
    expect(second.id).toBe(first.id);
    // A different table still gets its own.
    await db
      .update(schema.orders)
      .set({ status: 'closed' })
      .where(eq(schema.orders.id, s.order.id));
    const third = await guestCreate(s, s.table1.id);
    expect(third.id).not.toBe(first.id);
  });

  it("refuses a guest's new bill at a staff-managed table; other tables and staff unaffected", async () => {
    const s = await seed();
    await claim(s.scope, s.order.id);

    await expect(guestCreate(s, s.table1.id)).rejects.toThrow(GUEST_ORDER_ADOPTED_MESSAGE);
    await expect(guestCreate(s, s.table2.id)).resolves.toBeTruthy();
    await expect(
      orders.create({
        tenantId: s.tenant.id,
        locationId: s.here.id,
        tableId: s.table1.id,
        businessDate: '2026-10-02',
      })
    ).resolves.toBeTruthy();
  });

  it('refuses the guest further items and sends once adopted; staff still add', async () => {
    const s = await seed();
    const asGuest = () =>
      orders.addItem(
        s.order.id,
        { productName: 'Pivo', quantity: 1, unitPriceMinor: 30000 },
        { tenantId: s.tenant.id, priceSource: 'caller', guest: true }
      );
    await expect(asGuest()).resolves.toBeTruthy(); // positive control

    await claim(s.scope, s.order.id);

    await expect(asGuest()).rejects.toThrow(GUEST_ORDER_ADOPTED_MESSAGE);
    await expect(
      orders.sendItemsToKitchen(s.order.id, undefined, { tenantId: s.tenant.id, guest: true })
    ).rejects.toThrow(GUEST_ORDER_ADOPTED_MESSAGE);
    await expect(
      orders.addItem(
        s.order.id,
        { productName: 'Kafa', quantity: 1, unitPriceMinor: 20000 },
        { tenantId: s.tenant.id, priceSource: 'caller' }
      )
    ).resolves.toBeTruthy();
  });

  it("a till's synced table bill is staff-managed: the guest cannot open one beside it (N2b)", async () => {
    const s = await seed();
    const sync = new SyncService(db, orders, {} as any, {} as any);
    const clientOrderId = crypto.randomUUID();
    await (sync as any).applyOrderCreatedOffline(s.tenant.id, s.gateway.id, {
      eventId: crypto.randomUUID(),
      aggregateId: clientOrderId,
      eventType: 'order.created.offline',
      payload: {
        clientOrderId,
        locationId: s.here.id,
        tableId: s.table2.id,
        businessDate: '2026-10-02',
      },
    });

    expect(await adoptedBy(clientOrderId)).toBe(s.gateway.id);
    await expect(guestCreate(s, s.table2.id)).rejects.toThrow(GUEST_ORDER_ADOPTED_MESSAGE);

    // A bill without a table (counter sale) is not marked.
    const counterId = crypto.randomUUID();
    await (sync as any).applyOrderCreatedOffline(s.tenant.id, s.gateway.id, {
      eventId: crypto.randomUUID(),
      aggregateId: counterId,
      eventType: 'order.created.offline',
      payload: { clientOrderId: counterId, locationId: s.here.id, businessDate: '2026-10-02' },
    });
    expect(await adoptedBy(counterId)).toBeNull();
  });
});
