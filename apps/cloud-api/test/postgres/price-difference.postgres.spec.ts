import { and, eq } from 'drizzle-orm';
import * as crypto from 'node:crypto';
import * as schema from '../../src/database/schema';
import { InventoryService } from '../../src/modules/inventory/inventory.service';
import { OrderService } from '../../src/modules/orders/order.service';
import { pinLookup } from '../../src/common/auth/pin-lookup';
import { PasswordHasherService } from '../../src/common/security/password-hasher.service';
import { EmployeeService } from '../../src/modules/auth/employee.service';
import { RbacService } from '../../src/modules/auth/rbac.service';
import { PriceDifferenceService } from '../../src/modules/orders/price-difference.service';
import { PaymentService } from '../../src/modules/payments/payment.service';
import { SyncService } from '../../src/modules/sync/sync.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Owner decision "nova cena": a till sells offline at its price (45000), the catalog says 98000
 * when the event arrives. The cloud keeps 98000 and records the gap as an OPEN item; only a manager
 * writes it off, with who and when. Real SQL, real SyncService.
 */
describe('Price difference of an offline sale (real Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  beforeAll(async () => {
    db = await getPostgresTestDb();
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  const sync = () => {
    const inventory = new InventoryService(db, undefined as any);
    return new SyncService(
      db,
      new OrderService(db, undefined, inventory),
      new PaymentService(db, undefined, inventory),
      {} as any,
      {} as any
    );
  };
  const KEY = 'price-diff-spec-key-0123456789abcdef';
  const employees = () => new EmployeeService(db, new PasswordHasherService(), KEY);
  const service = () =>
    new PriceDifferenceService(
      db,
      employees(),
      new RbacService(db),
      new OrderService(db, undefined, new InventoryService(db, undefined as any))
    );

  // A supervisor with the write-off permission and a PIN, optionally limited to one location.
  async function supervisor(
    s: { tenantId: string; locationId: string },
    pin: string,
    granted = true,
    locationId?: string
  ) {
    const e = await employees().create({
      tenantId: s.tenantId,
      firstName: 'S',
      lastName: 'S',
      employeeCode: 'E' + Math.random().toString(36).slice(2, 8),
      pin,
      ...(locationId ? { locationId } : {}),
    } as any);
    const [role] = await db
      .insert(schema.roles)
      .values({
        tenantId: s.tenantId,
        name: 'sup-' + pin,
        permissions: granted ? { 'orders.force_close': true } : {},
      })
      .returning();
    await db.insert(schema.employeeRoles).values({ employeeId: e.id, roleId: role.id });
    return e.id as string;
  }

  async function seed(catalogPrice = 98000) {
    const suffix = `pdiff-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: `t-${suffix}` })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [loc] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenant.id,
        legalEntityId: le.id,
        name: `L ${suffix}`,
        code: `l-${suffix}`,
      })
      .returning();
    const [product] = await db
      .insert(schema.products)
      .values({ tenantId: tenant.id, name: 'Rucak', basePriceMinor: catalogPrice })
      .returning();
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: tenant.id,
        locationId: loc.id,
        orderNumber: 1,
        businessDate: '2026-12-23',
        status: 'open',
      })
      .returning();
    return {
      tenantId: tenant.id as string,
      locationId: loc.id as string,
      orderId: order.id as string,
      productId: product.id as string,
    };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  const itemEvent = (s: Seed, itemId: string, tillPrice: number, quantity = 2) =>
    ({
      eventId: crypto.randomUUID(),
      tenantId: s.tenantId,
      gatewayId: 'gw-test',
      aggregateType: 'order',
      aggregateId: s.orderId,
      eventType: 'order.item_added.offline',
      occurredAt: new Date().toISOString(),
      payload: {
        clientOrderId: s.orderId,
        clientItemId: itemId,
        productId: s.productId,
        productName: 'Rucak',
        quantity,
        unitPriceMinor: tillPrice,
      },
    }) as any;

  const ingest = (s: Seed, event: any) =>
    sync().ingestEvent(s.tenantId, crypto.randomUUID(), event, s.locationId);
  const rows = (s: Seed) =>
    db
      .select()
      .from(schema.orderPriceDifferences)
      .where(eq(schema.orderPriceDifferences.orderId, s.orderId));

  it('keeps the catalog price and records the gap as an open item (sold 45000, catalog 98000, x2)', async () => {
    const s = await seed();
    const itemId = crypto.randomUUID();
    expect((await ingest(s, itemEvent(s, itemId, 45000))).status).toBe('accepted');

    const [item] = await db
      .select()
      .from(schema.orderItems)
      .where(eq(schema.orderItems.id, itemId));
    expect(item.unitPriceMinor).toBe(98000);
    const [diff, ...rest] = await rows(s);
    expect(rest).toHaveLength(0);
    expect(diff).toMatchObject({
      tenantId: s.tenantId,
      orderItemId: itemId,
      tillUnitPriceMinor: 45000,
      catalogUnitPriceMinor: 98000,
      differenceMinor: 106000,
      status: 'open',
      resolvedBy: null,
    });
  });

  it('a redelivery of the same event adds no second row', async () => {
    const s = await seed();
    const itemId = crypto.randomUUID();
    const event = itemEvent(s, itemId, 45000);
    await ingest(s, event);
    await ingest(s, event);
    expect(await rows(s)).toHaveLength(1);
  });

  it('no gap, no row', async () => {
    const s = await seed();
    await ingest(s, itemEvent(s, crypto.randomUUID(), 98000));
    expect(await rows(s)).toHaveLength(0);
  });

  it('only a manager call writes it off, recording who, when and why; once', async () => {
    const s = await seed();
    await ingest(s, itemEvent(s, crypto.randomUUID(), 45000));
    const [diff] = await rows(s);
    const manager = await supervisor(s, '4711');

    const done = await service().writeOff(
      diff.id,
      s.tenantId,
      manager,
      '4711',
      'Cena promenjena offline'
    );
    expect(done).toMatchObject({
      status: 'written_off',
      resolvedBy: manager,
      resolutionNote: 'Cena promenjena offline',
    });
    expect(done.resolvedAt).toBeInstanceOf(Date);
    await expect(
      service().writeOff(diff.id, s.tenantId, manager, '4711', 'again')
    ).rejects.toMatchObject({
      status: 409,
    });
  });

  it("another restaurant cannot see or write off this one's gap", async () => {
    const s = await seed();
    const other = await seed();
    await ingest(s, itemEvent(s, crypto.randomUUID(), 45000));
    const [diff] = await rows(s);
    const otherBoss = await supervisor(other, '4712');
    expect(await service().list(other.tenantId, otherBoss)).toEqual([]);
    await expect(
      service().writeOff(diff.id, other.tenantId, otherBoss, '4712', 'x-tenant')
    ).rejects.toMatchObject({ status: 404 });
    const [still] = await db
      .select()
      .from(schema.orderPriceDifferences)
      .where(and(eq(schema.orderPriceDifferences.id, diff.id)));
    expect(still.status).toBe('open');
  });

  it('a negative gap (guest paid more) cannot be written off: 409 and it stays open', async () => {
    const s = await seed(30000);
    await ingest(s, itemEvent(s, crypto.randomUUID(), 45000));
    const [diff] = await rows(s);
    expect(diff.differenceMinor).toBe(-30000);
    const boss = await supervisor(s, '4713');
    await expect(
      service().writeOff(diff.id, s.tenantId, boss, '4713', 'try')
    ).rejects.toMatchObject({ status: 409 });
    expect((await rows(s))[0].status).toBe('open');
  });

  it('a wrong PIN, or a PIN without the permission, writes nothing off (403)', async () => {
    const s = await seed();
    await ingest(s, itemEvent(s, crypto.randomUUID(), 45000));
    const [diff] = await rows(s);
    const caller = await supervisor(s, '5001', false);
    await expect(
      service().writeOff(diff.id, s.tenantId, caller, '0000', 'x')
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      service().writeOff(diff.id, s.tenantId, caller, '5001', 'x')
    ).rejects.toMatchObject({ status: 403 });
    expect((await rows(s))[0].status).toBe('open');
  });

  it('the supervisor whose PIN was used is the one recorded, not the caller', async () => {
    const s = await seed();
    await ingest(s, itemEvent(s, crypto.randomUUID(), 45000));
    const [diff] = await rows(s);
    const caller = await supervisor(s, '5002', false);
    const boss = await supervisor(s, '5003');
    const done = await service().writeOff(diff.id, s.tenantId, caller, '5003', 'odobrio sef');
    expect(done.resolvedBy).toBe(boss);
  });

  it('modifier prices count: same item price, dearer modifier in the catalog is a gap', async () => {
    const s = await seed(98000);
    const [group] = await db
      .insert(schema.modifierGroups)
      .values({ tenantId: s.tenantId, name: 'G', code: 'g-' + Date.now() } as any)
      .returning();
    const [mod] = await db
      .insert(schema.modifiers)
      .values({
        groupId: group.id,
        name: 'Sir',
        priceDeltaMinor: 20000,
      } as any)
      .returning();
    await db
      .insert(schema.productModifierGroups)
      .values({ productId: s.productId, groupId: group.id });
    const itemId = crypto.randomUUID();
    const ev = itemEvent(s, itemId, 98000, 2);
    ev.payload.modifiers = [
      { modifierId: mod.id, name: 'Sir', priceDeltaMinor: 5000, quantity: 1 },
    ];
    await ingest(s, ev);
    const [diff] = await rows(s);
    expect(diff).toMatchObject({
      tillUnitPriceMinor: 103000,
      catalogUnitPriceMinor: 118000,
      differenceMinor: 30000,
    });
  });

  it('voiding the item closes its open gap', async () => {
    const s = await seed();
    const itemId = crypto.randomUUID();
    await ingest(s, itemEvent(s, itemId, 45000));
    const orders = new OrderService(db, undefined, new InventoryService(db, undefined as any));
    await orders.voidItem(s.orderId, itemId, {
      tenantId: s.tenantId,
      reason: 'greska',
      allowSent: true,
    } as any);
    expect((await rows(s))[0].status).toBe('written_off');
  });

  it('writing off the only gap that keeps the bill unpaid closes the bill', async () => {
    const s = await seed();
    await ingest(s, itemEvent(s, crypto.randomUUID(), 45000, 1));
    await db
      .update(schema.orders)
      .set({ status: 'served', totalMinor: 98000, paidMinor: 45000 })
      .where(eq(schema.orders.id, s.orderId));
    const [diff] = await rows(s);
    const boss = await supervisor(s, '5004');
    await service().writeOff(diff.id, s.tenantId, boss, '5004', 'otpis');
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, s.orderId));
    expect(o.status).toBe('closed');
  });

  it('a supervisor limited to one location cannot list or write off another location', async () => {
    const s = await seed();
    await ingest(s, itemEvent(s, crypto.randomUUID(), 45000));
    const [diff] = await rows(s);
    const [le] = await db
      .select()
      .from(schema.legalEntities)
      .where(eq(schema.legalEntities.tenantId, s.tenantId));
    const [loc2] = await db
      .insert(schema.locations)
      .values({ tenantId: s.tenantId, legalEntityId: le.id, name: 'L2', code: 'l2-' + Date.now() })
      .returning();
    const boss = await supervisor(s, '5005', true, loc2.id);
    expect(await service().list(s.tenantId, boss)).toEqual([]);
    await expect(service().writeOff(diff.id, s.tenantId, boss, '5005', 'x')).rejects.toMatchObject({
      status: 404,
    });
  });
});
