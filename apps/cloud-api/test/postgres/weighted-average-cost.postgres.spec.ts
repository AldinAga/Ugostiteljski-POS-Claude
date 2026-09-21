import { and, eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { InventoryService } from '../../src/modules/inventory/inventory.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Real-Postgres cover for `InventoryService`'s weighted-average cost recompute
 * (Phase 4 §51) inside `applyLevelDelta`'s `onConflictDoUpdate`.
 *
 * WHY THIS NEEDS A REAL DATABASE: the formula lives entirely inside a raw
 * `sql` CASE/ROUND expression passed to Drizzle's `set` clause. The service's
 * own mock-DB spec (`inventory.service.spec.ts`) records which arguments were
 * passed to `.onConflictDoUpdate()` — it never evaluates the SQL string, so a
 * malformed CASE expression, a wrong table reference, or an inverted formula
 * would all pass there. Only a real engine parses and executes it.
 */
describe('InventoryService — weighted average cost (real Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: InventoryService;

  let tenantId: string;
  let warehouseId: string;
  let productId: string;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new InventoryService(db, undefined as never);

    const suffix = `wac-${Date.now()}`;

    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `WAC ${suffix}`, slug: suffix })
      .returning();
    tenantId = tenant.id;

    const [legalEntity] = await db
      .insert(schema.legalEntities)
      .values({ tenantId, name: `LE ${suffix}`, isDefault: true })
      .returning();

    const [location] = await db
      .insert(schema.locations)
      .values({ tenantId, legalEntityId: legalEntity.id, name: `Loc ${suffix}`, code: suffix })
      .returning();

    const [warehouse] = await db
      .insert(schema.warehouses)
      .values({ tenantId, locationId: location.id, name: `WH ${suffix}`, code: suffix })
      .returning();
    warehouseId = warehouse.id;

    const [uom] = await db
      .insert(schema.unitsOfMeasure)
      .values({
        tenantId,
        code: `kg-${suffix}`,
        name: 'Kilogram',
        abbreviation: 'kg',
        type: 'weight',
      })
      .returning();

    const [product] = await db
      .insert(schema.inventoryProducts)
      .values({
        tenantId,
        unitOfMeasureId: uom.id,
        name: `Kafa ${suffix}`,
        sku: suffix,
        defaultCostMinor: 1000,
      })
      .returning();
    productId = product.id;
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function readLevel() {
    const [row] = await db
      .select()
      .from(schema.inventoryLevels)
      .where(
        and(
          eq(schema.inventoryLevels.warehouseId, warehouseId),
          eq(schema.inventoryLevels.inventoryProductId, productId)
        )
      );
    return row;
  }

  it('first incoming movement sets average cost to that movement cost', async () => {
    await service.recordAdjustment({
      tenantId,
      inventoryProductId: productId,
      warehouseId,
      quantityDelta: 10,
      reason: 'opening',
    });

    const row = await readLevel();
    expect(row?.quantityOnHand).toBe('10.000000');
    // recordAdjustment feeds product.defaultCostMinor (1000) as the movement cost.
    expect(row?.averageCostMinor).toBe(1000);
  });

  it('an outgoing movement leaves the average cost untouched', async () => {
    await service.recordWastage({
      tenantId,
      inventoryProductId: productId,
      warehouseId,
      quantityWasted: 3,
      reason: 'spoiled',
    });

    const row = await readLevel();
    expect(row?.quantityOnHand).toBe('7.000000');
    // Before the fix, `average_cost_minor` was never touched by this UPDATE at
    // all — so this assertion alone wouldn't distinguish "correctly preserved"
    // from "never recomputed since the row's first INSERT". The next test's
    // real cost-blend is what actually proves the recompute path runs.
    expect(row?.averageCostMinor).toBe(1000);
  });

  it('a receipt at a different cost blends into a real weighted average', async () => {
    // Real callers (receivePurchaseOrder) carry a per-line unitCostMinor that
    // can differ from the product's defaultCostMinor — exercise that exact path
    // end to end instead of recordAdjustment (which always costs at
    // defaultCostMinor and so can only prove the same-cost stability case).
    const po = await service.createPurchaseOrder({
      tenantId,
      warehouseId,
      lines: [{ inventoryProductId: productId, quantity: 8, unitCostMinor: 2500 }],
    });
    await service.submitPurchaseOrder(po.id, tenantId);

    const [line] = await db
      .select()
      .from(schema.purchaseOrderLines)
      .where(eq(schema.purchaseOrderLines.purchaseOrderId, po.id));

    await service.receivePurchaseOrder(po.id, tenantId, {
      warehouseId,
      receivedByLine: { [line.id]: 8 },
    });

    const row = await readLevel();
    expect(row?.quantityOnHand).toBe('15.000000');
    // (7 * 1000 + 8 * 2500) / 15 = (7000 + 20000) / 15 = 1800.
    expect(row?.averageCostMinor).toBe(1800);
  });
});
