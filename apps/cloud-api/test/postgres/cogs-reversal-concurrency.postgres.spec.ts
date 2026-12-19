import { and, eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { InventoryService } from '../../src/modules/inventory/inventory.service';
import { closeOrderIfFullyPaid } from '../../src/modules/orders/close-order';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Two refund documents for the same bill arriving at once must reverse it once. The unique
 * reversal_key is the claim; this proves it under real concurrent transactions (PGlite refuses).
 */
describe('COGS reversal concurrency (real Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let inventory: InventoryService;

  beforeAll(async () => {
    requireRealConcurrency();
    db = await getPostgresTestDb();
    inventory = new InventoryService(db as any, undefined as any);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('reverses the bill exactly once and restocks exactly once', async () => {
    const suffix = `crc-${crypto.randomUUID()}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: suffix })
      .returning();
    const tenantId = tenant!.id as string;
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [location] = await db
      .insert(schema.locations)
      .values({ tenantId, legalEntityId: le!.id, name: `L ${suffix}`, code: suffix })
      .returning();
    const [wh] = await db
      .insert(schema.warehouses)
      .values({ tenantId, locationId: location!.id, name: 'W', code: suffix })
      .returning();
    const [kg] = await db
      .insert(schema.unitsOfMeasure)
      .values({
        tenantId,
        code: `kg-${suffix}`,
        name: 'kg',
        abbreviation: 'kg',
        type: 'weight',
        isBaseUnit: true,
      } as any)
      .returning();
    const [ing] = await db
      .insert(schema.inventoryProducts)
      .values({ tenantId, unitOfMeasureId: kg!.id, name: 'Meso', sku: `m-${suffix}` })
      .returning();
    await db.insert(schema.inventoryLevels).values({
      tenantId,
      warehouseId: wh!.id,
      inventoryProductId: ing!.id,
      quantityOnHand: '100',
      averageCostMinor: 400,
      averageCostMicro: 400_000_000n,
    });
    const [product] = await db
      .insert(schema.products)
      .values({
        tenantId,
        name: 'Gulas',
        sku: `g-${suffix}`,
        basePriceMinor: 500,
        refundDisposition: 'restocked',
      })
      .returning();
    await db.insert(schema.productIngredients).values({
      tenantId,
      productId: product!.id,
      inventoryProductId: ing!.id,
      quantityPerUnit: '0.5',
      unitOfMeasureId: kg!.id,
    });
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId,
        locationId: location!.id,
        orderNumber: Math.floor(Math.random() * 1_000_000_000),
        businessDate: '2026-12-10',
        status: 'open',
        totalMinor: 1000,
        paidMinor: 1000,
      } as any)
      .returning();
    await db.insert(schema.orderItems).values({
      orderId: order!.id,
      productId: product!.id,
      productName: 'Gulas',
      quantity: 2,
      lineTotalMinor: 1000,
      status: 'served' as any,
    });
    await db.transaction((tx) =>
      closeOrderIfFullyPaid(tx, { orderId: order!.id, tenantId, inventory })
    );

    const results = await Promise.all(
      [1, 2, 3].map((n) =>
        inventory.reverseOrderCogs({
          tenantId,
          orderId: order!.id,
          refundTotalMinor: 1000,
          sourceRef: `doc-${n}`,
        })
      )
    );
    expect(results.filter((r) => r.result === 'reversed')).toHaveLength(1);
    expect(results.filter((r) => r.result === 'already_reversed')).toHaveLength(2);

    const reversals = await db
      .select()
      .from(schema.orderItemCogs)
      .where(
        and(eq(schema.orderItemCogs.orderId, order!.id), eq(schema.orderItemCogs.kind, 'reversal'))
      );
    expect(reversals).toHaveLength(1);
    const [level] = await db
      .select()
      .from(schema.inventoryLevels)
      .where(eq(schema.inventoryLevels.warehouseId, wh!.id));
    expect(Number(level!.quantityOnHand)).toBe(100);
  });
});
