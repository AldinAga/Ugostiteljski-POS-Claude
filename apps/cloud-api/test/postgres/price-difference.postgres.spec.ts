import { and, eq } from 'drizzle-orm';
import * as crypto from 'node:crypto';
import * as schema from '../../src/database/schema';
import { InventoryService } from '../../src/modules/inventory/inventory.service';
import { OrderService } from '../../src/modules/orders/order.service';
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
  const service = () => new PriceDifferenceService(db);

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
    const manager = crypto.randomUUID();

    const done = await service().writeOff(diff.id, s.tenantId, manager, 'Cena promenjena offline');
    expect(done).toMatchObject({
      status: 'written_off',
      resolvedBy: manager,
      resolutionNote: 'Cena promenjena offline',
    });
    expect(done.resolvedAt).toBeInstanceOf(Date);
    await expect(service().writeOff(diff.id, s.tenantId, manager, 'again')).rejects.toMatchObject({
      status: 409,
    });
  });

  it("another restaurant cannot see or write off this one's gap", async () => {
    const s = await seed();
    const other = await seed();
    await ingest(s, itemEvent(s, crypto.randomUUID(), 45000));
    const [diff] = await rows(s);
    expect(await service().list(other.tenantId)).toEqual([]);
    await expect(
      service().writeOff(diff.id, other.tenantId, crypto.randomUUID(), 'x-tenant')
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
    await expect(
      service().writeOff(diff.id, s.tenantId, crypto.randomUUID(), 'try')
    ).rejects.toMatchObject({ status: 409 });
    expect((await rows(s))[0].status).toBe('open');
  });
});
