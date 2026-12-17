import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { InventoryService } from '../../src/modules/inventory/inventory.service';
import { closeOrderIfFullyPaid } from '../../src/modules/orders/close-order';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * COGS snapshot under genuine concurrency. Needs a real server (DATABASE_URL): PGlite is one
 * connection and would let both callers "win" without ever contending, so the guard refuses it.
 *
 * Two layers are proved separately on purpose. The close itself is a claim (UPDATE ... WHERE open),
 * so two parallel closes already have one winner. The snapshot has its own claim (the partial
 * unique index) for callers that bypass the close - a replayed event, a manual call, a future
 * caller - and that one is only reached by calling consumeForOrder twice at the same time.
 */
describe('COGS snapshot under real concurrency (Postgres)', () => {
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

  async function seed() {
    const suffix = `cc-${crypto.randomUUID()}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: suffix })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant!.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [location] = await db
      .insert(schema.locations)
      .values({ tenantId: tenant!.id, legalEntityId: le!.id, name: `L ${suffix}`, code: suffix })
      .returning();
    const [warehouse] = await db
      .insert(schema.warehouses)
      .values({ tenantId: tenant!.id, locationId: location!.id, name: 'W', code: suffix })
      .returning();
    const [uom] = await db
      .insert(schema.unitsOfMeasure)
      .values({ tenantId: tenant!.id, code: `k-${suffix}`, name: 'kom', abbreviation: 'kom' })
      .returning();
    const [ing] = await db
      .insert(schema.inventoryProducts)
      .values({
        tenantId: tenant!.id,
        unitOfMeasureId: uom!.id,
        name: 'Sastojak',
        sku: `s-${suffix}`,
        defaultCostMinor: 100,
      })
      .returning();
    await db.insert(schema.inventoryLevels).values({
      tenantId: tenant!.id,
      warehouseId: warehouse!.id,
      inventoryProductId: ing!.id,
      quantityOnHand: '50',
      averageCostMinor: 10,
      averageCostMicro: 10_000_000n,
    });
    const [product] = await db
      .insert(schema.products)
      .values({ tenantId: tenant!.id, name: 'Jelo', sku: `p-${suffix}`, basePriceMinor: 100 })
      .returning();
    await db.insert(schema.productIngredients).values({
      tenantId: tenant!.id,
      productId: product!.id,
      inventoryProductId: ing!.id,
      quantityPerUnit: '2',
      unitOfMeasureId: uom!.id,
    });
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: tenant!.id,
        locationId: location!.id,
        orderNumber: Math.floor(Math.random() * 1_000_000_000),
        businessDate: '2026-12-10',
        status: 'open',
        totalMinor: 1000,
        paidMinor: 1000,
      } as any)
      .returning();
    for (let i = 0; i < 2; i++) {
      await db.insert(schema.orderItems).values({
        orderId: order!.id,
        productId: product!.id,
        productName: 'Jelo',
        quantity: 1,
        lineTotalMinor: 500,
      });
    }
    return { tenantId: tenant!.id, locationId: location!.id, orderId: order!.id, ingId: ing!.id };
  }

  async function outcome(s: Awaited<ReturnType<typeof seed>>) {
    const headers = await db
      .select()
      .from(schema.orderItemCogs)
      .where(eq(schema.orderItemCogs.orderId, s.orderId));
    let lineCount = 0;
    for (const h of headers) {
      lineCount += (
        await db
          .select()
          .from(schema.orderItemCogsLines)
          .where(eq(schema.orderItemCogsLines.cogsId, h.id))
      ).length;
    }
    const moves = await db
      .select()
      .from(schema.inventoryMovements)
      .where(eq(schema.inventoryMovements.referenceId, s.orderId));
    const [level] = await db
      .select()
      .from(schema.inventoryLevels)
      .where(eq(schema.inventoryLevels.inventoryProductId, s.ingId));
    return {
      headers: headers.length,
      lineCount,
      moves: moves.length,
      onHand: Number(level!.quantityOnHand),
    };
  }

  it('two parallel closes of one bill give exactly one snapshot and one stock deduction', async () => {
    const s = await seed();
    const results = await Promise.all(
      [1, 2].map(() =>
        db.transaction((tx) =>
          closeOrderIfFullyPaid(tx, { orderId: s.orderId, tenantId: s.tenantId, inventory })
        )
      )
    );
    expect(results.filter((r) => r !== null)).toHaveLength(1);
    // 2 items * 1 sold, 1 ingredient line each, 2 units per item.
    expect(await outcome(s)).toEqual({ headers: 2, lineCount: 2, moves: 2, onHand: 46 });
  });

  it('two parallel consumeForOrder calls (bypassing the close claim) still snapshot and deduct once', async () => {
    const s = await seed();
    await Promise.all(
      [1, 2].map(() =>
        db.transaction((tx) =>
          inventory.consumeForOrder(tx, {
            tenantId: s.tenantId,
            orderId: s.orderId,
            locationId: s.locationId,
          })
        )
      )
    );
    expect(await outcome(s)).toEqual({ headers: 2, lineCount: 2, moves: 2, onHand: 46 });
  });
});
