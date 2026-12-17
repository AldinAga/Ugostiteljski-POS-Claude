import { and, eq } from 'drizzle-orm';
import { NotFoundException } from '@nestjs/common';
import * as schema from '../../src/database/schema';
import { InventoryService } from '../../src/modules/inventory/inventory.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

// PGlite applies every migration in beforeAll; the 5 s default is not enough.
jest.setTimeout(300_000);

/**
 * Two tenants, real SQL. The attacker (tenant A) sends the victim's (tenant B)
 * warehouse / inventory product ids in request bodies. Every write must be
 * refused AND the victim's quantity_on_hand must be unchanged. Asserting only
 * the exception would pass for a service that threw after writing.
 */
describe('InventoryService — foreign warehouse/product ids (real Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: InventoryService;

  interface Seeded {
    tenantId: string;
    warehouseId: string;
    productId: string;
  }
  let a: Seeded;
  let b: Seeded;

  async function seed(label: string): Promise<Seeded> {
    const suffix = `fk-${label}-${Date.now()}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: suffix })
      .returning();
    const tenantId = tenant.id;
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [loc] = await db
      .insert(schema.locations)
      .values({ tenantId, legalEntityId: le.id, name: `Loc ${suffix}`, code: suffix })
      .returning();
    const [wh] = await db
      .insert(schema.warehouses)
      .values({ tenantId, locationId: loc.id, name: `WH ${suffix}`, code: suffix })
      .returning();
    const [uom] = await db
      .insert(schema.unitsOfMeasure)
      .values({ tenantId, code: `kg-${suffix}`, name: 'Kg', abbreviation: 'kg', type: 'weight' })
      .returning();
    const [product] = await db
      .insert(schema.inventoryProducts)
      .values({ tenantId, unitOfMeasureId: uom.id, name: `P ${suffix}`, sku: suffix })
      .returning();
    return { tenantId, warehouseId: wh.id, productId: product.id };
  }

  async function victimQuantity(): Promise<string | undefined> {
    const [row] = await db
      .select()
      .from(schema.inventoryLevels)
      .where(
        and(
          eq(schema.inventoryLevels.warehouseId, b.warehouseId),
          eq(schema.inventoryLevels.inventoryProductId, b.productId)
        )
      );
    return row?.quantityOnHand;
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new InventoryService(db, undefined as never);
    a = await seed('a');
    b = await seed('b');
    await db.insert(schema.inventoryLevels).values({
      tenantId: b.tenantId,
      warehouseId: b.warehouseId,
      inventoryProductId: b.productId,
      quantityOnHand: '100',
    });
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  afterEach(async () => {
    // The victim's row must survive every attempt untouched.
    expect(await victimQuantity()).toBe('100.000000');
  });

  it('createStockCount rejects a foreign warehouseId', async () => {
    await expect(
      service.createStockCount({ tenantId: a.tenantId, warehouseId: b.warehouseId })
    ).rejects.toBeInstanceOf(NotFoundException);
    const counts = await db
      .select()
      .from(schema.stockCounts)
      .where(eq(schema.stockCounts.tenantId, a.tenantId));
    expect(counts).toHaveLength(0);
  });

  it('setStockCountLine rejects a foreign inventoryProductId', async () => {
    const count = await service.createStockCount({
      tenantId: a.tenantId,
      warehouseId: a.warehouseId,
    });
    // set-line only works on a count in progress; start it so the FK guard is what rejects.
    await service.startStockCount(count.id, a.tenantId);
    await expect(
      service.setStockCountLine(count.id, crypto.randomUUID(), a.tenantId, {
        inventoryProductId: b.productId,
        countedQuantity: 1,
      })
    ).rejects.toBeInstanceOf(NotFoundException);
    const lines = await db
      .select()
      .from(schema.stockCountLines)
      .where(eq(schema.stockCountLines.stockCountId, count.id));
    expect(lines).toHaveLength(0);
  });

  it('receivePurchaseOrder rejects a foreign warehouseId', async () => {
    const po = await service.createPurchaseOrder({
      tenantId: a.tenantId,
      lines: [{ inventoryProductId: a.productId, quantity: 5, unitCostMinor: 100 }],
    });
    await service.submitPurchaseOrder(po.id, a.tenantId);
    const lines = await db
      .select()
      .from(schema.purchaseOrderLines)
      .where(eq(schema.purchaseOrderLines.purchaseOrderId, po.id));
    await expect(
      service.receivePurchaseOrder(po.id, a.tenantId, {
        warehouseId: b.warehouseId,
        receivedByLine: { [lines[0].id]: 5 },
      })
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('createPurchaseOrder rejects a foreign inventoryProductId in a line', async () => {
    await expect(
      service.createPurchaseOrder({
        tenantId: a.tenantId,
        lines: [{ inventoryProductId: b.productId, quantity: 1, unitCostMinor: 1 }],
      })
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('adjustment, wastage, transfer and opening balance reject foreign warehouse ids', async () => {
    await expect(
      service.recordAdjustment({
        tenantId: a.tenantId,
        inventoryProductId: a.productId,
        warehouseId: b.warehouseId,
        quantityDelta: -50,
        reason: 'x',
      })
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.recordWastage({
        tenantId: a.tenantId,
        inventoryProductId: a.productId,
        warehouseId: b.warehouseId,
        quantityWasted: 50,
        reason: 'x',
      })
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.recordTransfer({
        tenantId: a.tenantId,
        inventoryProductId: a.productId,
        quantity: 5,
        fromWarehouseId: a.warehouseId,
        toWarehouseId: b.warehouseId,
      })
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.setOpeningBalance(a.productId, a.tenantId, {
        warehouseId: b.warehouseId,
        quantityOnHand: 1,
      })
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  // Defence in depth: even if a stock count row somehow references the victim's
  // pair (planted directly, bypassing the service checks), posting it must not
  // overwrite the victim's level — this is the applyLevelDelta setWhere guard.
  it('postStockCount cannot mutate a foreign level through a planted count', async () => {
    const [count] = await db
      .insert(schema.stockCounts)
      .values({ tenantId: a.tenantId, warehouseId: b.warehouseId, status: 'completed' })
      .returning();
    await db.insert(schema.stockCountLines).values({
      stockCountId: count.id,
      inventoryProductId: b.productId,
      systemQuantity: '0',
      countedQuantity: '-40',
    });
    await expect(service.postStockCount(count.id, a.tenantId)).rejects.toBeInstanceOf(
      NotFoundException
    );
    // Transaction rolled back: the count is still unposted.
    const [after] = await db
      .select()
      .from(schema.stockCounts)
      .where(eq(schema.stockCounts.id, count.id));
    expect(after.status).toBe('completed');
  });
});
