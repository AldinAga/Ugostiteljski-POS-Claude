import { ConflictException, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { OrderService } from '../../src/modules/orders/order.service';
import {
  GUEST_ORDER_ADOPTED_MESSAGE,
  OrderAdoptionService,
} from '../../src/modules/sync/order-adoption.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * A Site Gateway adopting a QR guest's order (review C1/I1, rulings R-A/R-B), on the real SQL:
 * the claim UPDATE's tenant / location / open / not-adopted-elsewhere predicates and the guest
 * refusal that rides on add-item's own row claim.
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
        orderNumber: 1,
        businessDate: '2026-10-02',
        status: 'sent',
      })
      .returning();
    const scope = { tenantId: tenant.id, locationId: here.id, deviceId: gateway.id };
    return { tenant, here, elsewhere, gateway, otherGateway, order, scope };
  }

  async function addAsGuest(tenantId: string, orderId: string) {
    return orders.addItem(
      orderId,
      { productName: 'Pivo', quantity: 1, unitPriceMinor: 30000 },
      { tenantId, priceSource: 'caller', guest: true }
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

    const snapshot = await adoption.adoptForDevice(s.scope, s.order.id);

    expect(snapshot).toMatchObject({ id: s.order.id, status: 'sent', totalMinor: 180000 });
    expect(snapshot.items.map((i) => [i.productName, i.quantity, i.lineTotalMinor])).toEqual([
      ['Ćevapi', 2, 180000],
    ]);
    expect(snapshot.payments.map((p) => [p.methodType, p.amountMinor]).sort()).toEqual([
      ['card', 20000],
      ['online', 50000],
    ]);
    const [row] = await db.select().from(schema.orders).where(eq(schema.orders.id, s.order.id));
    expect(row.adoptedByDeviceId).toBe(s.gateway.id);
    expect(row.adoptedAt).toBeTruthy();
  });

  it('is a 404 for an order of another location of the same tenant (and adopts nothing)', async () => {
    const s = await seed();
    const outside = { ...s.scope, locationId: s.elsewhere.id };
    await expect(adoption.adoptForDevice(outside, s.order.id)).rejects.toBeInstanceOf(
      NotFoundException
    );
    await expect(adoption.getSnapshot(outside, s.order.id)).rejects.toBeInstanceOf(
      NotFoundException
    );
    const [row] = await db.select().from(schema.orders).where(eq(schema.orders.id, s.order.id));
    expect(row.adoptedByDeviceId).toBeNull();
  });

  it("is a 404 for another tenant's order", async () => {
    const s = await seed();
    const other = await seed();
    await expect(
      adoption.adoptForDevice({ ...other.scope, locationId: s.here.id }, s.order.id)
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses a closed order, and an order another gateway already adopted', async () => {
    const s = await seed();
    await adoption.adoptForDevice(s.scope, s.order.id);
    // The same gateway may repeat it (lost response) ...
    await expect(adoption.adoptForDevice(s.scope, s.order.id)).resolves.toMatchObject({
      adoptedByDeviceId: s.gateway.id,
    });
    // ... another may not.
    await expect(
      adoption.adoptForDevice({ ...s.scope, deviceId: s.otherGateway.id }, s.order.id)
    ).rejects.toBeInstanceOf(ConflictException);

    const closed = await seed();
    await db
      .update(schema.orders)
      .set({ status: 'closed' })
      .where(eq(schema.orders.id, closed.order.id));
    await expect(adoption.adoptForDevice(closed.scope, closed.order.id)).rejects.toBeInstanceOf(
      ConflictException
    );
  });

  it("refuses a guest's NEW bill at a table whose bill a till adopted; other tables unaffected", async () => {
    const s = await seed();
    const [area] = await db
      .insert(schema.areas)
      .values({ locationId: s.here.id, name: 'Sala', code: `sala-${s.order.id}` })
      .returning();
    const [table] = await db
      .insert(schema.tables)
      .values({ areaId: area.id, number: 1, status: 'occupied' })
      .returning();
    const [freeTable] = await db
      .insert(schema.tables)
      .values({ areaId: area.id, number: 2 })
      .returning();
    await db
      .update(schema.orders)
      .set({ tableId: table.id })
      .where(eq(schema.orders.id, s.order.id));
    const guestCreate = (tableId: string) =>
      orders.create(
        { tenantId: s.tenant.id, locationId: s.here.id, tableId, businessDate: '2026-10-02' },
        { guestTableId: tableId }
      );

    // Before adoption the guest opens bills freely (positive control).
    await expect(guestCreate(table.id)).resolves.toBeTruthy();

    await adoption.adoptForDevice(s.scope, s.order.id);

    await expect(guestCreate(table.id)).rejects.toThrow(GUEST_ORDER_ADOPTED_MESSAGE);
    await expect(guestCreate(freeTable.id)).resolves.toBeTruthy();
    // Staff (no guest claim) may still open a bill there.
    await expect(
      orders.create({
        tenantId: s.tenant.id,
        locationId: s.here.id,
        tableId: table.id,
        businessDate: '2026-10-02',
      })
    ).resolves.toBeTruthy();
  });

  it('refuses the guest further items and sends once adopted; staff still add', async () => {
    const s = await seed();
    // Before adoption the guest orders normally (positive control).
    await expect(addAsGuest(s.tenant.id, s.order.id)).resolves.toBeTruthy();

    await adoption.adoptForDevice(s.scope, s.order.id);

    await expect(addAsGuest(s.tenant.id, s.order.id)).rejects.toThrow(GUEST_ORDER_ADOPTED_MESSAGE);
    await expect(
      orders.sendItemsToKitchen(s.order.id, undefined, { tenantId: s.tenant.id, guest: true })
    ).rejects.toThrow(GUEST_ORDER_ADOPTED_MESSAGE);
    // The till's own writes (they arrive through sync, as staff) are unaffected.
    await expect(
      orders.addItem(
        s.order.id,
        { productName: 'Kafa', quantity: 1, unitPriceMinor: 20000 },
        { tenantId: s.tenant.id, priceSource: 'caller' }
      )
    ).resolves.toBeTruthy();
  });
});
