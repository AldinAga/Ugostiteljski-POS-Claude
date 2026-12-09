import { eq } from 'drizzle-orm';
import { ConflictException } from '@nestjs/common';
import * as schema from '../../src/database/schema';
import { InventoryService } from '../../src/modules/inventory/inventory.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

// PGlite applies every migration in beforeAll; the 5 s default is not enough.
jest.setTimeout(300_000);

/** Partial receipts of a purchase order, against real SQL. */
describe('InventoryService.receivePurchaseOrder — partial receipts (real Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: InventoryService;
  let tenantId: string;
  let warehouseId: string;
  let productId: string;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new InventoryService(db, undefined as never);
    const suffix = `por-${Date.now()}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: suffix })
      .returning();
    tenantId = tenant.id;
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
    warehouseId = wh.id;
    const [uom] = await db
      .insert(schema.unitsOfMeasure)
      .values({ tenantId, code: `kg-${suffix}`, name: 'Kg', abbreviation: 'kg', type: 'weight' })
      .returning();
    const [product] = await db
      .insert(schema.inventoryProducts)
      .values({ tenantId, unitOfMeasureId: uom.id, name: `P ${suffix}`, sku: suffix })
      .returning();
    productId = product.id;
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function newSubmittedPo(quantity = 10) {
    const po = await service.createPurchaseOrder({
      tenantId,
      lines: [{ inventoryProductId: productId, quantity, unitCostMinor: 100 }],
    });
    await service.submitPurchaseOrder(po.id, tenantId);
    const [line] = await db
      .select()
      .from(schema.purchaseOrderLines)
      .where(eq(schema.purchaseOrderLines.purchaseOrderId, po.id));
    return { id: po.id, lineId: line.id };
  }

  const receive = (id: string, lineId: string, qty: number) =>
    service.receivePurchaseOrder(id, tenantId, { warehouseId, receivedByLine: { [lineId]: qty } });

  async function received(lineId: string) {
    const [l] = await db
      .select()
      .from(schema.purchaseOrderLines)
      .where(eq(schema.purchaseOrderLines.id, lineId));
    return Number(l.receivedQuantity);
  }

  it('first partial receipt -> partially_received, second one accumulates and closes -> received', async () => {
    const { id, lineId } = await newSubmittedPo(10);
    expect((await receive(id, lineId, 4)).status).toBe('partially_received');
    expect(await received(lineId)).toBe(4);

    const second = await receive(id, lineId, 6);
    expect(second.status).toBe('received');
    expect(await received(lineId)).toBe(10);
  });

  it('second receipt over the ordered quantity is capped, not overshot', async () => {
    const { id, lineId } = await newSubmittedPo(10);
    await receive(id, lineId, 4);
    const second = await receive(id, lineId, 50);
    expect(second.status).toBe('received');
    expect(await received(lineId)).toBe(10);
  });

  it.each(['received', 'cancelled', 'draft'] as const)(
    'rejects receipt of a %s order',
    async (status) => {
      const { id, lineId } = await newSubmittedPo(10);
      await db
        .update(schema.purchaseOrders)
        .set({ status })
        .where(eq(schema.purchaseOrders.id, id));
      await expect(receive(id, lineId, 1)).rejects.toBeInstanceOf(ConflictException);
      expect(await received(lineId)).toBe(0);
    }
  );

  it('two concurrent receipts cannot both receive the same quantity', async () => {
    // Needs two real connections; the shared PGlite handle serialises them
    // trivially, so this proves the invariant but not the lock itself.
    const { id, lineId } = await newSubmittedPo(10);
    const results = await Promise.allSettled([receive(id, lineId, 10), receive(id, lineId, 10)]);
    expect(await received(lineId)).toBe(10);
    const movements = await db
      .select()
      .from(schema.inventoryMovements)
      .where(eq(schema.inventoryMovements.referenceId, id));
    expect(movements.reduce((s, m) => s + Number(m.quantity), 0)).toBe(10);
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(1);
  });
});
