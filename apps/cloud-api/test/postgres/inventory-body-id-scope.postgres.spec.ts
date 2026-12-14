import { ValidationPipe } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import * as schema from '../../src/database/schema';
import { InventoryService } from '../../src/modules/inventory/inventory.service';
import { UpdatePurchaseOrderDto } from '../../src/modules/inventory/inventory.dto';
import { closePostgresTestDb, getPostgresTestDb } from './db';

jest.setTimeout(300_000);

/**
 * Tenant A (attacker) writes with ids / fields taken from the request body that
 * belong to, or reassign rows to, tenant B (victim). Every case asserts the DB
 * state afterwards, not only the thrown exception.
 */
describe('InventoryService — body ids and mass assignment (real Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: InventoryService;

  interface Seeded {
    tenantId: string;
    locationId: string;
    warehouseId: string;
    uomId: string;
    productId: string;
    supplierId: string;
  }
  let a: Seeded;
  let b: Seeded;
  let seq = 0;

  async function seed(label: string): Promise<Seeded> {
    const suffix = `bs-${label}-${Date.now()}-${seq++}`;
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
    const [supplier] = await db
      .insert(schema.suppliers)
      .values({ tenantId, name: `S ${suffix}`, code: suffix })
      .returning();
    return {
      tenantId,
      locationId: loc.id,
      warehouseId: wh.id,
      uomId: uom.id,
      productId: product.id,
      supplierId: supplier.id,
    };
  }

  async function newPo(s: Seeded) {
    return service.createPurchaseOrder({
      tenantId: s.tenantId,
      supplierId: s.supplierId,
      warehouseId: s.warehouseId,
      lines: [{ inventoryProductId: s.productId, quantity: 5, unitCostMinor: 100 }],
    });
  }

  async function poRow(id: string) {
    const [row] = await db
      .select()
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, id));
    return row;
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new InventoryService(db, undefined as never);
    b = await seed('b');
  });

  // A fresh attacker tenant per test: a baseline run that mass-assigns tenantId
  // would otherwise move tenant A's rows away and cascade into unrelated tests.
  beforeEach(async () => {
    a = await seed('a');
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  describe('inventory products', () => {
    it('updateInventoryProduct rejects a foreign unitOfMeasureId and writes nothing', async () => {
      await expect(
        service.updateInventoryProduct(a.productId, a.tenantId, { unitOfMeasureId: b.uomId })
      ).rejects.toBeInstanceOf(NotFoundException);
      const [row] = await db
        .select()
        .from(schema.inventoryProducts)
        .where(eq(schema.inventoryProducts.id, a.productId));
      expect(row.unitOfMeasureId).toBe(a.uomId);
    });

    it('updateInventoryProduct accepts an own unitOfMeasureId', async () => {
      const row = await service.updateInventoryProduct(a.productId, a.tenantId, {
        unitOfMeasureId: a.uomId,
        name: 'renamed',
      });
      expect(row.name).toBe('renamed');
    });

    it('updateInventoryProduct ignores a smuggled tenantId', async () => {
      await service.updateInventoryProduct(a.productId, a.tenantId, {
        tenantId: b.tenantId,
        name: 'still-a',
      } as never);
      const [row] = await db
        .select()
        .from(schema.inventoryProducts)
        .where(eq(schema.inventoryProducts.id, a.productId));
      expect(row.tenantId).toBe(a.tenantId);
      expect(row.name).toBe('still-a');
    });

    it('createInventoryProduct rejects a foreign unitOfMeasureId and inserts nothing', async () => {
      await expect(
        service.createInventoryProduct({
          tenantId: a.tenantId,
          name: 'evil',
          sku: 'evil-sku',
          purchasePriceMinor: 1,
          defaultCostMinor: 1,
          unitOfMeasureId: b.uomId,
        })
      ).rejects.toBeInstanceOf(NotFoundException);
      const rows = await db
        .select()
        .from(schema.inventoryProducts)
        .where(
          and(
            eq(schema.inventoryProducts.tenantId, a.tenantId),
            eq(schema.inventoryProducts.sku, 'evil-sku')
          )
        );
      expect(rows).toHaveLength(0);
    });
  });

  describe('warehouses, suppliers, units of measure', () => {
    it('createWarehouse and updateWarehouse reject a foreign locationId', async () => {
      await expect(
        service.createWarehouse({
          tenantId: a.tenantId,
          name: 'evil',
          code: 'evil-wh',
          locationId: b.locationId,
        })
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.updateWarehouse(a.warehouseId, a.tenantId, { locationId: b.locationId })
      ).rejects.toBeInstanceOf(NotFoundException);
      const [row] = await db
        .select()
        .from(schema.warehouses)
        .where(eq(schema.warehouses.id, a.warehouseId));
      expect(row.locationId).toBe(a.locationId);
    });

    it('updateWarehouse / updateSupplier / updateUnitOfMeasure ignore a smuggled tenantId', async () => {
      await service.updateWarehouse(a.warehouseId, a.tenantId, {
        tenantId: b.tenantId,
        name: 'wh-a',
      } as never);
      await service.updateSupplier(a.supplierId, a.tenantId, {
        tenantId: b.tenantId,
        name: 'sup-a',
      } as never);
      await service.updateUnitOfMeasure(a.uomId, a.tenantId, {
        tenantId: b.tenantId,
        name: 'uom-a',
      } as never);
      const [wh] = await db
        .select()
        .from(schema.warehouses)
        .where(eq(schema.warehouses.id, a.warehouseId));
      const [sup] = await db
        .select()
        .from(schema.suppliers)
        .where(eq(schema.suppliers.id, a.supplierId));
      const [uom] = await db
        .select()
        .from(schema.unitsOfMeasure)
        .where(eq(schema.unitsOfMeasure.id, a.uomId));
      expect([wh.tenantId, sup.tenantId, uom.tenantId]).toEqual([
        a.tenantId,
        a.tenantId,
        a.tenantId,
      ]);
      expect([wh.name, sup.name, uom.name]).toEqual(['wh-a', 'sup-a', 'uom-a']);
    });
  });

  describe('purchase orders', () => {
    it('updatePurchaseOrder rejects foreign supplierId / warehouseId and writes nothing', async () => {
      const po = await newPo(a);
      await expect(
        service.updatePurchaseOrder(po.id, a.tenantId, { supplierId: b.supplierId })
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.updatePurchaseOrder(po.id, a.tenantId, { warehouseId: b.warehouseId })
      ).rejects.toBeInstanceOf(NotFoundException);
      const after = await poRow(po.id);
      expect(after.supplierId).toBe(a.supplierId);
      expect(after.warehouseId).toBe(a.warehouseId);
    });

    it('updatePurchaseOrder cannot set status or tenantId', async () => {
      const po = await newPo(a);
      await service.updatePurchaseOrder(po.id, a.tenantId, {
        status: 'received',
        tenantId: b.tenantId,
        note: 'edited',
      } as never);
      const after = await poRow(po.id);
      expect(after.status).toBe('draft');
      expect(after.tenantId).toBe(a.tenantId);
      expect(after.note).toBe('edited');
    });

    it('updatePurchaseOrder refuses a non-draft order with 409', async () => {
      const po = await newPo(a);
      await service.submitPurchaseOrder(po.id, a.tenantId);
      await expect(
        service.updatePurchaseOrder(po.id, a.tenantId, { note: 'late edit' })
      ).rejects.toBeInstanceOf(ConflictException);
      expect((await poRow(po.id)).note).toBeNull();
    });

    it('updatePurchaseOrder on a foreign order is a 404', async () => {
      const po = await newPo(b);
      await expect(
        service.updatePurchaseOrder(po.id, a.tenantId, { note: 'x' })
      ).rejects.toBeInstanceOf(NotFoundException);
      expect((await poRow(po.id)).note).toBeNull();
    });

    it('submitPurchaseOrder claims from draft only: cancelled and received stay put', async () => {
      const cancelled = await newPo(a);
      await service.cancelPurchaseOrder(cancelled.id, a.tenantId);
      await expect(service.submitPurchaseOrder(cancelled.id, a.tenantId)).rejects.toBeInstanceOf(
        ConflictException
      );
      expect((await poRow(cancelled.id)).status).toBe('cancelled');

      const received = await newPo(a);
      await service.submitPurchaseOrder(received.id, a.tenantId);
      const lines = await db
        .select()
        .from(schema.purchaseOrderLines)
        .where(eq(schema.purchaseOrderLines.purchaseOrderId, received.id));
      await service.receivePurchaseOrder(received.id, a.tenantId, {
        warehouseId: a.warehouseId,
        receivedByLine: { [lines[0].id]: 5 },
      });
      await expect(service.submitPurchaseOrder(received.id, a.tenantId)).rejects.toBeInstanceOf(
        ConflictException
      );
      expect((await poRow(received.id)).status).toBe('received');
    });

    it('submitPurchaseOrder on a foreign order is a 404', async () => {
      const po = await newPo(b);
      await expect(service.submitPurchaseOrder(po.id, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );
      expect((await poRow(po.id)).status).toBe('draft');
    });
  });

  describe('stock receipts', () => {
    it('createStockReceipt rejects a foreign supplierId and a foreign purchaseOrderId', async () => {
      const foreignPo = await newPo(b);
      await expect(
        service.createStockReceipt({
          tenantId: a.tenantId,
          warehouseId: a.warehouseId,
          supplierId: b.supplierId,
          totalMinor: 1,
        })
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.createStockReceipt({
          tenantId: a.tenantId,
          warehouseId: a.warehouseId,
          purchaseOrderId: foreignPo.id,
          totalMinor: 1,
        })
      ).rejects.toBeInstanceOf(NotFoundException);
      const rows = await db
        .select()
        .from(schema.stockReceipts)
        .where(eq(schema.stockReceipts.tenantId, a.tenantId));
      expect(rows).toHaveLength(0);
    });

    it('createStockReceipt always starts as draft, whatever status the body carries', async () => {
      const row = await service.createStockReceipt({
        tenantId: a.tenantId,
        warehouseId: a.warehouseId,
        status: 'posted',
        totalMinor: 1,
      } as never);
      expect(row.status).toBe('draft');
    });
  });

  describe('UpdatePurchaseOrderDto', () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    });
    const meta = { type: 'body' as const, metatype: UpdatePurchaseOrderDto };

    it('rejects status and tenantId with 400', async () => {
      await expect(pipe.transform({ status: 'received' }, meta)).rejects.toBeInstanceOf(
        BadRequestException
      );
      await expect(pipe.transform({ tenantId: crypto.randomUUID() }, meta)).rejects.toBeInstanceOf(
        BadRequestException
      );
    });

    it('accepts the editable fields', async () => {
      const out = await pipe.transform(
        { supplierId: crypto.randomUUID(), note: 'n', expectedDeliveryDate: '2026-12-31' },
        meta
      );
      expect(out).toBeInstanceOf(UpdatePurchaseOrderDto);
    });
  });
});
