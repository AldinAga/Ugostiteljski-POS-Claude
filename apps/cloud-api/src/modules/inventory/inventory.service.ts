import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Inject } from '@nestjs/common';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';

const PG_UNIQUE_VIOLATION = '23505';

@Injectable()
export class InventoryService {
  constructor(@Inject(DRIZZLE_DB) private db: NodePgDatabase<typeof schema>) {}

  // -------------------------------------------------------------------------
  // Numeric helpers — Postgres `numeric` columns round-trip as strings.
  // -------------------------------------------------------------------------

  private num(value: unknown): number {
    const n = Number(value ?? 0);
    return Number.isFinite(n) ? n : 0;
  }

  private minorCost(quantity: number, unitCostMinor: number): number {
    return Math.round(this.num(quantity) * this.num(unitCostMinor));
  }

  // -------------------------------------------------------------------------
  // Units of measure
  // -------------------------------------------------------------------------

  async createUnitOfMeasure(data: {
    tenantId: string;
    code: string;
    name: string;
    abbreviation: string;
    type?: string;
    baseUnitId?: string;
    conversionFactorToBase?: number;
    isBaseUnit?: boolean;
  }) {
    if (data.baseUnitId) {
      const base = await this.ensureUom(data.baseUnitId, data.tenantId);
      if (!base.isBaseUnit) {
        throw new BadRequestException('baseUnitId must reference a base unit');
      }
    }
    try {
      const [row] = await this.db
        .insert(schema.unitsOfMeasure)
        .values({
          id: crypto.randomUUID(),
          tenantId: data.tenantId,
          code: data.code,
          name: data.name,
          abbreviation: data.abbreviation,
          type: data.type as typeof schema.unitsOfMeasure.$inferInsert.type,
          baseUnitId: data.baseUnitId,
          conversionFactorToBase:
            data.conversionFactorToBase !== undefined ? String(data.conversionFactorToBase) : undefined,
          isBaseUnit: data.isBaseUnit,
        })
        .returning();
      return row;
    } catch (err: any) {
      if (err.code === PG_UNIQUE_VIOLATION) {
        throw new ConflictException('Unit of measure with this code already exists');
      }
      throw err;
    }
  }

  private async ensureUom(id: string, tenantId: string) {
    const [row] = await this.db
      .select()
      .from(schema.unitsOfMeasure)
      .where(
        and(
          eq(schema.unitsOfMeasure.id, id),
          eq(schema.unitsOfMeasure.tenantId, tenantId)
        )
      );
    if (!row) {
      throw new NotFoundException('Unit of measure not found');
    }
    return row;
  }

  async listUnitsOfMeasure(tenantId: string, activeOnly?: boolean) {
    return this.db
      .select()
      .from(schema.unitsOfMeasure)
      .where(
        and(
          eq(schema.unitsOfMeasure.tenantId, tenantId),
          activeOnly === false ? undefined : eq(schema.unitsOfMeasure.isActive, true)
        )
      )
      .orderBy(asc(schema.unitsOfMeasure.name));
  }

  async getUnitOfMeasure(id: string, tenantId?: string) {
    const where = and(
      eq(schema.unitsOfMeasure.id, id),
      tenantId ? eq(schema.unitsOfMeasure.tenantId, tenantId) : undefined
    );
    const [row] = await this.db.select().from(schema.unitsOfMeasure).where(where);
    if (!row) {
      throw new NotFoundException('Unit of measure not found');
    }
    return row;
  }

  async updateUnitOfMeasure(
    id: string,
    tenantId: string,
    data: {
      name?: string;
      abbreviation?: string;
      conversionFactorToBase?: number;
      isBaseUnit?: boolean;
      isActive?: boolean;
    }
  ) {
    const [row] = await this.db
      .update(schema.unitsOfMeasure)
      .set({
        ...data,
        conversionFactorToBase:
          data.conversionFactorToBase !== undefined ? String(data.conversionFactorToBase) : undefined,
      })
      .where(
        and(
          eq(schema.unitsOfMeasure.id, id),
          eq(schema.unitsOfMeasure.tenantId, tenantId)
        )
      )
      .returning();
    if (!row) {
      throw new NotFoundException('Unit of measure not found');
    }
    return row;
  }

  async deleteUnitOfMeasure(id: string, tenantId: string) {
    const [row] = await this.db
      .delete(schema.unitsOfMeasure)
      .where(
        and(
          eq(schema.unitsOfMeasure.id, id),
          eq(schema.unitsOfMeasure.tenantId, tenantId)
        )
      )
      .returning();
    if (!row) {
      throw new NotFoundException('Unit of measure not found');
    }
    return row;
  }

  // -------------------------------------------------------------------------
  // Warehouses
  // -------------------------------------------------------------------------

  async createWarehouse(data: {
    tenantId: string;
    name: string;
    code: string;
    locationId?: string;
    isActive?: boolean;
  }) {
    try {
      const [row] = await this.db
        .insert(schema.warehouses)
        .values({
          id: crypto.randomUUID(),
          tenantId: data.tenantId,
          name: data.name,
          code: data.code,
          locationId: data.locationId,
          isActive: data.isActive ?? true,
        })
        .returning();
      return row;
    } catch (err: any) {
      if (err.code === PG_UNIQUE_VIOLATION) {
        throw new ConflictException('Warehouse with this code already exists');
      }
      throw err;
    }
  }

  async listWarehouses(tenantId: string) {
    return this.db
      .select()
      .from(schema.warehouses)
      .where(eq(schema.warehouses.tenantId, tenantId))
      .orderBy(asc(schema.warehouses.name));
  }

  async getWarehouse(id: string, tenantId?: string) {
    const where = and(
      eq(schema.warehouses.id, id),
      tenantId ? eq(schema.warehouses.tenantId, tenantId) : undefined
    );
    const [row] = await this.db.select().from(schema.warehouses).where(where);
    if (!row) {
      throw new NotFoundException('Warehouse not found');
    }
    return row;
  }

  async updateWarehouse(
    id: string,
    tenantId: string,
    data: {
      name?: string;
      code?: string;
      locationId?: string;
      isActive?: boolean;
    }
  ) {
    const where = and(
      eq(schema.warehouses.id, id),
      eq(schema.warehouses.tenantId, tenantId)
    );
    const [row] = await this.db
      .update(schema.warehouses)
      .set(data)
      .where(where)
      .returning();
    if (!row) {
      throw new NotFoundException('Warehouse not found');
    }
    return row;
  }

  async deleteWarehouse(id: string, tenantId: string) {
    const where = and(
      eq(schema.warehouses.id, id),
      eq(schema.warehouses.tenantId, tenantId)
    );
    const [row] = await this.db
      .delete(schema.warehouses)
      .where(where)
      .returning();
    if (!row) {
      throw new NotFoundException('Warehouse not found');
    }
    return row;
  }

  // -------------------------------------------------------------------------
  // Suppliers
  // -------------------------------------------------------------------------

  async createSupplier(data: {
    tenantId: string;
    name: string;
    code: string;
    contactEmail?: string;
    phone?: string;
    address?: string;
  }) {
    try {
      const [row] = await this.db
        .insert(schema.suppliers)
        .values({
          id: crypto.randomUUID(),
          tenantId: data.tenantId,
          name: data.name,
          code: data.code,
          contactEmail: data.contactEmail,
          contactPhone: data.phone,
          address: data.address,
        })
        .returning();
      return row;
    } catch (err: any) {
      if (err.code === PG_UNIQUE_VIOLATION) {
        throw new ConflictException('Supplier with this code already exists');
      }
      throw err;
    }
  }

  async listSuppliers(tenantId: string) {
    return this.db
      .select()
      .from(schema.suppliers)
      .where(eq(schema.suppliers.tenantId, tenantId))
      .orderBy(asc(schema.suppliers.name));
  }

  async getSupplier(id: string, tenantId?: string) {
    const where = and(
      eq(schema.suppliers.id, id),
      tenantId ? eq(schema.suppliers.tenantId, tenantId) : undefined
    );
    const [row] = await this.db.select().from(schema.suppliers).where(where);
    if (!row) {
      throw new NotFoundException('Supplier not found');
    }
    return row;
  }

  async updateSupplier(
    id: string,
    tenantId: string,
    data: {
      name?: string;
      code?: string;
      contactEmail?: string;
      phone?: string;
      address?: string;
    }
  ) {
    const where = and(
      eq(schema.suppliers.id, id),
      eq(schema.suppliers.tenantId, tenantId)
    );
    const [row] = await this.db
      .update(schema.suppliers)
      .set(data)
      .where(where)
      .returning();
    if (!row) {
      throw new NotFoundException('Supplier not found');
    }
    return row;
  }

  async deleteSupplier(id: string, tenantId: string) {
    const where = and(
      eq(schema.suppliers.id, id),
      eq(schema.suppliers.tenantId, tenantId)
    );
    const [row] = await this.db
      .delete(schema.suppliers)
      .where(where)
      .returning();
    if (!row) {
      throw new NotFoundException('Supplier not found');
    }
    return row;
  }

  // -------------------------------------------------------------------------
  // Inventory Products
  // -------------------------------------------------------------------------

  async createInventoryProduct(data: {
    tenantId: string;
    name: string;
    sku?: string;
    barcode?: string;
    category?: string;
    description?: string;
    purchasePriceMinor: number;
    defaultCostMinor: number;
    reorderLevel?: number;
    unitOfMeasureId: string;
    isActive?: boolean;
    isPerishable?: boolean;
    isTracked?: boolean;
  }) {
    const [row] = await this.db
      .insert(schema.inventoryProducts)
      .values({
        id: crypto.randomUUID(),
        tenantId: data.tenantId,
        name: data.name,
        sku: data.sku,
        barcode: data.barcode,
        category: data.category,
        description: data.description,
        purchasePriceMinor: data.purchasePriceMinor,
        defaultCostMinor: data.defaultCostMinor,
        reorderLevel: data.reorderLevel !== undefined ? String(data.reorderLevel) : undefined,
        unitOfMeasureId: data.unitOfMeasureId,
        isActive: data.isActive ?? true,
        isPerishable: data.isPerishable ?? false,
        isTracked: data.isTracked ?? true,
      })
      .returning();
    return row;
  }

  async listInventoryProducts(
    tenantId: string,
    params?: {
      category?: string;
      activeOnly?: boolean;
      page?: number;
      limit?: number;
    }
  ) {
    const where = and(
      eq(schema.inventoryProducts.tenantId, tenantId),
      params?.category ? eq(schema.inventoryProducts.category, params.category) : undefined,
      params?.activeOnly === false
        ? undefined
        : eq(schema.inventoryProducts.isActive, true)
    );

    const query = this.db
      .select()
      .from(schema.inventoryProducts)
      .where(where)
      .orderBy(asc(schema.inventoryProducts.name));

    if (params?.page && params?.limit) {
      const offset = (params.page - 1) * params.limit;
      query.limit(params.limit).offset(offset);
    }

    const rows = await query;

    let total = 0;
    if (params?.page && params?.limit) {
      const countQuery = this.db
        .select({ count: sql<number>`COUNT(*)` })
        .from(schema.inventoryProducts)
        .where(where);
      const [{ count }] = await countQuery;
      total = Number(count) || 0;
    }

    return { data: rows, meta: { page: params?.page ?? 1, limit: params?.limit ?? 10, total } };
  }

  async getInventoryProduct(id: string, tenantId?: string) {
    const where = and(
      eq(schema.inventoryProducts.id, id),
      tenantId ? eq(schema.inventoryProducts.tenantId, tenantId) : undefined
    );
    const [row] = await this.db
      .select()
      .from(schema.inventoryProducts)
      .where(where);
    if (!row) {
      throw new NotFoundException('Inventory product not found');
    }
    return row;
  }

  async updateInventoryProduct(
    id: string,
    tenantId: string,
    data: {
      name?: string;
      sku?: string;
      barcode?: string;
      category?: string;
      description?: string;
      purchasePriceMinor?: number;
      defaultCostMinor?: number;
      reorderLevel?: number;
      unitOfMeasureId?: string;
      isActive?: boolean;
      isPerishable?: boolean;
      isTracked?: boolean;
    }
  ) {
    const where = and(
      eq(schema.inventoryProducts.id, id),
      eq(schema.inventoryProducts.tenantId, tenantId)
    );
    const [row] = await this.db
      .update(schema.inventoryProducts)
      .set({
        ...data,
        reorderLevel: data.reorderLevel !== undefined ? String(data.reorderLevel) : undefined,
      })
      .where(where)
      .returning();
    if (!row) {
      throw new NotFoundException('Inventory product not found');
    }
    return row;
  }

  async deleteInventoryProduct(id: string, tenantId: string) {
    const where = and(
      eq(schema.inventoryProducts.id, id),
      eq(schema.inventoryProducts.tenantId, tenantId)
    );
    const [row] = await this.db
      .delete(schema.inventoryProducts)
      .where(where)
      .returning();
    if (!row) {
      throw new NotFoundException('Inventory product not found');
    }
    return row;
  }

  // -------------------------------------------------------------------------
  // Inventory Levels
  // -------------------------------------------------------------------------

  async setOpeningBalance(
    inventoryProductId: string,
    tenantId: string,
    data: {
      warehouseId: string;
      quantityOnHand: number;
      costMinor?: number;
    }
  ) {
    const [product] = await this.db
      .select()
      .from(schema.inventoryProducts)
      .where(
        and(
          eq(schema.inventoryProducts.id, inventoryProductId),
          eq(schema.inventoryProducts.tenantId, tenantId)
        )
      );
    if (!product) {
      throw new NotFoundException('Inventory product not found');
    }

    const [row] = await this.db
      .insert(schema.inventoryLevels)
      .values({
        id: crypto.randomUUID(),
        tenantId,
        inventoryProductId,
        warehouseId: data.warehouseId,
        quantityOnHand: String(data.quantityOnHand),
        quantityReserved: '0',
        averageCostMinor: data.costMinor ?? product.defaultCostMinor,
        lastMovementAt: new Date(),
      })
      .returning();
    return row;
  }

  async getInventoryLevel(inventoryProductId: string, warehouseId?: string) {
    const where = and(
      eq(schema.inventoryLevels.inventoryProductId, inventoryProductId),
      warehouseId ? eq(schema.inventoryLevels.warehouseId, warehouseId) : undefined
    );
    const [row] = await this.db
      .select()
      .from(schema.inventoryLevels)
      .where(where);
    return row;
  }

  // -------------------------------------------------------------------------
  // Inventory Movements
  //
  // Every movement below writes its inventory_movements row(s) AND applies
  // the same delta onto inventory_levels.quantity_on_hand in the SAME
  // transaction, via applyLevelDelta()'s atomic upsert. Previously these
  // methods only recorded the movement and never touched quantity_on_hand,
  // so it stayed frozen at whatever setOpeningBalance() last wrote — the
  // reorder report and any low-stock detection would silently work off
  // stale numbers forever. quantity_on_hand is now write-through with every
  // movement, not a value recomputed by summing history.
  // -------------------------------------------------------------------------

  /** Atomically applies `delta` to inventory_levels.quantity_on_hand for
   *  (warehouseId, inventoryProductId), creating the row if it doesn't exist
   *  yet. Uses ON CONFLICT DO UPDATE with an SQL-side increment (not a
   *  read-modify-write in application code) so concurrent movements against
   *  the same product/warehouse can't race and lose an update. */
  private async applyLevelDelta(
    tx: any,
    params: {
      tenantId: string;
      inventoryProductId: string;
      warehouseId: string;
      delta: number;
      costMinor?: number;
    }
  ) {
    await tx
      .insert(schema.inventoryLevels)
      .values({
        id: crypto.randomUUID(),
        tenantId: params.tenantId,
        inventoryProductId: params.inventoryProductId,
        warehouseId: params.warehouseId,
        quantityOnHand: String(params.delta),
        quantityReserved: '0',
        averageCostMinor: params.costMinor ?? 0,
        lastMovementAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [schema.inventoryLevels.warehouseId, schema.inventoryLevels.inventoryProductId],
        set: {
          quantityOnHand: sql`${schema.inventoryLevels.quantityOnHand} + ${params.delta}`,
          lastMovementAt: new Date(),
          updatedAt: new Date(),
        },
      });
  }

  async recordAdjustment(data: {
    tenantId: string;
    inventoryProductId: string;
    warehouseId: string;
    quantityDelta: number;
    reason: string;
  }) {
    return this.db.transaction(async (tx: any) => {
      const [product] = await tx
        .select()
        .from(schema.inventoryProducts)
        .where(
          and(
            eq(schema.inventoryProducts.id, data.inventoryProductId),
            eq(schema.inventoryProducts.tenantId, data.tenantId)
          )
        );
      if (!product) {
        throw new NotFoundException('Inventory product not found');
      }

      const [row] = await tx
        .insert(schema.inventoryMovements)
        .values({
          id: crypto.randomUUID(),
          tenantId: data.tenantId,
          inventoryProductId: data.inventoryProductId,
          warehouseId: data.warehouseId,
          type: data.quantityDelta >= 0 ? 'adjustment_in' : 'adjustment_out',
          quantity: String(data.quantityDelta),
          note: data.reason,
          unitCostMinor: product.defaultCostMinor,
          occurredAt: new Date(),
        })
        .returning();

      await this.applyLevelDelta(tx, {
        tenantId: data.tenantId,
        inventoryProductId: data.inventoryProductId,
        warehouseId: data.warehouseId,
        delta: data.quantityDelta,
        costMinor: product.defaultCostMinor,
      });

      return row;
    });
  }

  async recordWastage(data: {
    tenantId: string;
    inventoryProductId: string;
    warehouseId: string;
    quantityWasted: number;
    reason: string;
  }) {
    return this.db.transaction(async (tx: any) => {
      const [product] = await tx
        .select()
        .from(schema.inventoryProducts)
        .where(
          and(
            eq(schema.inventoryProducts.id, data.inventoryProductId),
            eq(schema.inventoryProducts.tenantId, data.tenantId)
          )
        );
      if (!product) {
        throw new NotFoundException('Inventory product not found');
      }

      const [row] = await tx
        .insert(schema.inventoryMovements)
        .values({
          id: crypto.randomUUID(),
          tenantId: data.tenantId,
          inventoryProductId: data.inventoryProductId,
          warehouseId: data.warehouseId,
          type: 'wastage',
          quantity: String(-data.quantityWasted),
          note: data.reason,
          unitCostMinor: product.defaultCostMinor,
          occurredAt: new Date(),
        })
        .returning();

      await this.applyLevelDelta(tx, {
        tenantId: data.tenantId,
        inventoryProductId: data.inventoryProductId,
        warehouseId: data.warehouseId,
        delta: -data.quantityWasted,
        costMinor: product.defaultCostMinor,
      });

      return row;
    });
  }

  async recordTransfer(data: {
    tenantId: string;
    inventoryProductId: string;
    quantity: number;
    fromWarehouseId: string;
    toWarehouseId: string;
  }) {
    return this.db.transaction(async (tx: any) => {
      const [product] = await tx
        .select()
        .from(schema.inventoryProducts)
        .where(
          and(
            eq(schema.inventoryProducts.id, data.inventoryProductId),
            eq(schema.inventoryProducts.tenantId, data.tenantId)
          )
        );
      if (!product) {
        throw new NotFoundException('Inventory product not found');
      }

      const note = 'stock transfer';
      const rows = await tx
        .insert(schema.inventoryMovements)
        .values([
          {
            id: crypto.randomUUID(),
            tenantId: data.tenantId,
            inventoryProductId: data.inventoryProductId,
            warehouseId: data.fromWarehouseId,
            type: 'transfer_out',
            quantity: String(-Math.abs(data.quantity)),
            fromWarehouseId: data.fromWarehouseId,
            toWarehouseId: data.toWarehouseId,
            unitCostMinor: product.defaultCostMinor,
            note,
            occurredAt: new Date(),
          },
          {
            id: crypto.randomUUID(),
            tenantId: data.tenantId,
            inventoryProductId: data.inventoryProductId,
            warehouseId: data.toWarehouseId,
            type: 'transfer_in',
            quantity: String(Math.abs(data.quantity)),
            fromWarehouseId: data.fromWarehouseId,
            toWarehouseId: data.toWarehouseId,
            unitCostMinor: product.defaultCostMinor,
            note,
            occurredAt: new Date(),
          },
        ])
        .returning();

      await this.applyLevelDelta(tx, {
        tenantId: data.tenantId,
        inventoryProductId: data.inventoryProductId,
        warehouseId: data.fromWarehouseId,
        delta: -Math.abs(data.quantity),
        costMinor: product.defaultCostMinor,
      });
      await this.applyLevelDelta(tx, {
        tenantId: data.tenantId,
        inventoryProductId: data.inventoryProductId,
        warehouseId: data.toWarehouseId,
        delta: Math.abs(data.quantity),
        costMinor: product.defaultCostMinor,
      });

      return rows;
    });
  }

  async inventoryMovements(
    tenantId: string,
    params?: {
      inventoryProductId?: string;
      warehouseId?: string;
      type?: string;
    }
  ) {
    const where = and(
      eq(schema.inventoryMovements.tenantId, tenantId),
      params?.inventoryProductId
        ? eq(schema.inventoryMovements.inventoryProductId, params.inventoryProductId)
        : undefined,
      params?.warehouseId
        ? eq(schema.inventoryMovements.warehouseId, params.warehouseId)
        : undefined,
      params?.type ? eq(schema.inventoryMovements.type, params.type as any) : undefined
    );

    return this.db
      .select()
      .from(schema.inventoryMovements)
      .where(where)
      .orderBy(desc(schema.inventoryMovements.occurredAt));
  }

  async upsertProductIngredients(data: {
    tenantId: string;
    productId: string;
    ingredients: Array<{ ingredientId: string; quantity: number }>;
  }) {
    for (const ingredient of data.ingredients) {
      await this.db
        .insert(schema.productIngredients)
        .values({
          id: crypto.randomUUID(),
          tenantId: data.tenantId,
          productId: data.productId,
          inventoryProductId: ingredient.ingredientId,
          quantityPerUnit: String(ingredient.quantity),
        })
        .onConflictDoUpdate({
          target: [schema.productIngredients.productId, schema.productIngredients.inventoryProductId],
          set: { quantityPerUnit: String(ingredient.quantity) },
        });
    }

    return { success: true, updated: data.ingredients.length };
  }

  // -------------------------------------------------------------------------
  // Purchase Orders
  // -------------------------------------------------------------------------

  async createPurchaseOrder(data: {
    tenantId: string;
    supplierId?: string;
    warehouseId?: string;
    expectedDeliveryDate?: Date;
    note?: string;
    lines: Array<{
      inventoryProductId: string;
      quantity: number;
      unitCostMinor: number;
    }>;
  }) {
    const orderId = crypto.randomUUID();
    const lines = data.lines.map((line, index) => ({
      id: crypto.randomUUID(),
      purchaseOrderId: orderId,
      inventoryProductId: line.inventoryProductId,
      lineNumber: index + 1,
      quantity: String(line.quantity),
      unitCostMinor: line.unitCostMinor,
      receivedQuantity: '0',
    }));

    const orderNumber = await this.nextPurchaseOrderNumber(data.tenantId);

    const [order] = await this.db
      .insert(schema.purchaseOrders)
      .values({
        id: orderId,
        tenantId: data.tenantId,
        orderNumber,
        supplierId: data.supplierId,
        warehouseId: data.warehouseId,
        expectedDeliveryDate: data.expectedDeliveryDate,
        note: data.note,
        status: 'draft',
        totalMinor: data.lines.reduce(
          (sum, line) => sum + this.minorCost(line.quantity, line.unitCostMinor),
          0
        ),
      })
      .returning();

    await this.db.insert(schema.purchaseOrderLines).values(lines);
    return order;
  }

  async getPurchaseOrder(id: string, tenantId?: string) {
    const where = and(
      eq(schema.purchaseOrders.id, id),
      tenantId ? eq(schema.purchaseOrders.tenantId, tenantId) : undefined
    );
    const [order] = await this.db
      .select()
      .from(schema.purchaseOrders)
      .where(where);
    if (!order) {
      throw new NotFoundException('Purchase order not found');
    }
    return order;
  }

  async listPurchaseOrders(
    tenantId: string,
    params?: {
      status?: string;
      supplierId?: string;
    }
  ) {
    const where = and(
      eq(schema.purchaseOrders.tenantId, tenantId),
      params?.status ? eq(schema.purchaseOrders.status, params.status as any) : undefined,
      params?.supplierId
        ? eq(schema.purchaseOrders.supplierId, params.supplierId)
        : undefined
    );
    return this.db
      .select()
      .from(schema.purchaseOrders)
      .where(where)
      .orderBy(desc(schema.purchaseOrders.createdAt));
  }

  async updatePurchaseOrder(
    id: string,
    tenantId: string,
    data: {
      supplierId?: string;
      warehouseId?: string;
      expectedDeliveryDate?: Date;
      note?: string;
      status?: string;
    }
  ) {
    const where = and(
      eq(schema.purchaseOrders.id, id),
      eq(schema.purchaseOrders.tenantId, tenantId)
    );
    const [order] = await this.db
      .update(schema.purchaseOrders)
      .set(data as Partial<typeof schema.purchaseOrders.$inferInsert>)
      .where(where)
      .returning();
    if (!order) {
      throw new NotFoundException('Purchase order not found');
    }
    return order;
  }

  async deletePurchaseOrder(id: string, tenantId: string) {
    const where = and(
      eq(schema.purchaseOrders.id, id),
      eq(schema.purchaseOrders.tenantId, tenantId)
    );
    const [order] = await this.db
      .delete(schema.purchaseOrders)
      .where(where)
      .returning();
    if (!order) {
      throw new NotFoundException('Purchase order not found');
    }
    return order;
  }

  async submitPurchaseOrder(id: string, tenantId: string) {
    const where = and(
      eq(schema.purchaseOrders.id, id),
      eq(schema.purchaseOrders.tenantId, tenantId)
    );
    const [order] = await this.db
      .update(schema.purchaseOrders)
      .set({ status: 'submitted', orderedAt: new Date() })
      .where(where)
      .returning();
    if (!order) {
      throw new NotFoundException('Purchase order not found');
    }
    return order;
  }

  private async nextPurchaseOrderNumber(tenantId: string): Promise<number> {
    const rows = await this.db
      .select({ max: sql<number>`COALESCE(MAX(${schema.purchaseOrders.orderNumber}), 0)` })
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.tenantId, tenantId));
    return (rows[0]?.max ?? 0) + 1;
  }

  private async nextStockReceiptNumber(tenantId: string): Promise<number> {
    const rows = await this.db
      .select({ max: sql<number>`COALESCE(MAX(${schema.stockReceipts.receiptNumber}), 0)` })
      .from(schema.stockReceipts)
      .where(eq(schema.stockReceipts.tenantId, tenantId));
    return (rows[0]?.max ?? 0) + 1;
  }

  async receivePurchaseOrder(
    id: string,
    tenantId: string,
    data: {
      warehouseId: string;
      receivedByLine: Record<string, number>;
    }
  ) {
    return this.db.transaction(async (tx: any) => {
      const [order] = await tx
        .select()
        .from(schema.purchaseOrders)
        .where(
          and(
            eq(schema.purchaseOrders.id, id),
            eq(schema.purchaseOrders.tenantId, tenantId),
            eq(schema.purchaseOrders.status, 'submitted')
          )
        );
      if (!order) {
        throw new NotFoundException('Purchase order not found or not submitted');
      }

      const lines = await tx
        .select()
        .from(schema.purchaseOrderLines)
        .where(eq(schema.purchaseOrderLines.purchaseOrderId, id));

      const movementRows: (typeof schema.inventoryMovements.$inferInsert)[] = [];
      const levelDeltas: { inventoryProductId: string; quantity: number; unitCostMinor: number }[] = [];

      for (const line of lines) {
        const incoming = data.receivedByLine[line.id];
        if (!incoming) continue;

        const previouslyReceived = this.num(line.receivedQuantity);
        const maxReceivable = Math.max(this.num(line.quantity) - previouslyReceived, 0);
        const receiveNow = Math.min(incoming, maxReceivable);
        if (receiveNow <= 0) continue;

        await tx
          .update(schema.purchaseOrderLines)
          .set({ receivedQuantity: String(previouslyReceived + receiveNow) })
          .where(eq(schema.purchaseOrderLines.id, line.id));

        if (line.inventoryProductId) {
          movementRows.push({
            id: crypto.randomUUID(),
            tenantId,
            inventoryProductId: line.inventoryProductId,
            warehouseId: data.warehouseId,
            type: 'purchase_in',
            quantity: String(receiveNow),
            unitCostMinor: line.unitCostMinor,
            referenceType: 'purchase_order',
            referenceId: id,
            note: 'Purchase order receipt',
            occurredAt: new Date(),
          });
          levelDeltas.push({
            inventoryProductId: line.inventoryProductId,
            quantity: receiveNow,
            unitCostMinor: line.unitCostMinor,
          });
        }
      }

      if (movementRows.length > 0) {
        await tx.insert(schema.inventoryMovements).values(movementRows);
      }
      for (const d of levelDeltas) {
        await this.applyLevelDelta(tx, {
          tenantId,
          inventoryProductId: d.inventoryProductId,
          warehouseId: data.warehouseId,
          delta: d.quantity,
          costMinor: d.unitCostMinor,
        });
      }

      const updatedLines = await tx
        .select()
        .from(schema.purchaseOrderLines)
        .where(eq(schema.purchaseOrderLines.purchaseOrderId, id));

      const fullyReceived = updatedLines.every(
        (line: typeof schema.purchaseOrderLines.$inferSelect) =>
          this.num(line.receivedQuantity) >= this.num(line.quantity)
      );

      const [updatedOrder] = await tx
        .update(schema.purchaseOrders)
        .set({
          status: fullyReceived ? 'received' : 'partially_received',
          receivedAt: fullyReceived ? new Date() : undefined,
        })
        .where(eq(schema.purchaseOrders.id, id))
        .returning();

      return updatedOrder;
    });
  }

  async cancelPurchaseOrder(id: string, tenantId: string) {
    const where = and(
      eq(schema.purchaseOrders.id, id),
      eq(schema.purchaseOrders.tenantId, tenantId),
      eq(schema.purchaseOrders.status, 'draft')
    );
    const [order] = await this.db
      .update(schema.purchaseOrders)
      .set({ status: 'cancelled' })
      .where(where)
      .returning();
    if (!order) {
      throw new NotFoundException('Purchase order not found or cannot be cancelled');
    }
    return order;
  }

  // -------------------------------------------------------------------------
  // Stock Receipts
  // -------------------------------------------------------------------------

  async createStockReceipt(data: {
    tenantId: string;
    warehouseId: string;
    purchaseOrderId?: string;
    supplierId?: string;
    status?: string;
    totalMinor: number;
  }) {
    const receiptNumber = await this.nextStockReceiptNumber(data.tenantId);
    const [row] = await this.db
      .insert(schema.stockReceipts)
      .values({
        id: crypto.randomUUID(),
        tenantId: data.tenantId,
        warehouseId: data.warehouseId,
        purchaseOrderId: data.purchaseOrderId,
        supplierId: data.supplierId,
        receiptNumber,
        status: (data.status as typeof schema.stockReceipts.$inferInsert.status) ?? 'draft',
        totalMinor: data.totalMinor,
        receivedAt: new Date(),
      })
      .returning();
    return row;
  }

  async postStockReceipt(id: string, tenantId: string) {
    const where = and(
      eq(schema.stockReceipts.id, id),
      eq(schema.stockReceipts.tenantId, tenantId),
      eq(schema.stockReceipts.status, 'draft')
    );
    const [row] = await this.db
      .update(schema.stockReceipts)
      .set({ status: 'posted' })
      .where(where)
      .returning();
    if (!row) {
      throw new NotFoundException('Stock receipt not found or cannot be posted');
    }
    return row;
  }

  async listStockReceipts(
    tenantId: string,
    params?: {
      status?: string;
    }
  ) {
    const where = and(
      eq(schema.stockReceipts.tenantId, tenantId),
      params?.status ? eq(schema.stockReceipts.status, params.status as any) : undefined
    );
    return this.db
      .select()
      .from(schema.stockReceipts)
      .where(where)
      .orderBy(desc(schema.stockReceipts.receivedAt));
  }

  // -------------------------------------------------------------------------
  // Stock Counts
  // -------------------------------------------------------------------------

  async createStockCount(data: {
    tenantId: string;
    warehouseId: string;
    note?: string;
  }) {
    const [row] = await this.db
      .insert(schema.stockCounts)
      .values({
        id: crypto.randomUUID(),
        tenantId: data.tenantId,
        warehouseId: data.warehouseId,
        note: data.note,
        status: 'draft',
      })
      .returning();
    return row;
  }

  async getStockCount(id: string, tenantId?: string) {
    const where = and(
      eq(schema.stockCounts.id, id),
      tenantId ? eq(schema.stockCounts.tenantId, tenantId) : undefined
    );
    const [row] = await this.db.select().from(schema.stockCounts).where(where);
    if (!row) {
      throw new NotFoundException('Stock count not found');
    }
    return row;
  }

  async listStockCounts(
    tenantId: string,
    params?: {
      warehouseId?: string;
      status?: string;
    }
  ) {
    const where = and(
      eq(schema.stockCounts.tenantId, tenantId),
      params?.warehouseId
        ? eq(schema.stockCounts.warehouseId, params.warehouseId)
        : undefined,
      params?.status ? eq(schema.stockCounts.status, params.status as any) : undefined
    );
    return this.db
      .select()
      .from(schema.stockCounts)
      .where(where)
      .orderBy(desc(schema.stockCounts.countedAt));
  }

  async setStockCountLine(
    stockCountId: string,
    lineId: string,
    tenantId: string,
    data: {
      inventoryProductId: string;
      countedQuantity: number;
      systemQuantity?: number;
    }
  ) {
    // stockCountLines has no tenantId column of its own — verify the parent
    // stock count belongs to this tenant before writing the line.
    await this.getStockCount(stockCountId, tenantId);

    const variance =
      data.systemQuantity !== undefined ? data.countedQuantity - data.systemQuantity : undefined;

    const [row] = await this.db
      .insert(schema.stockCountLines)
      .values({
        id: lineId,
        stockCountId,
        inventoryProductId: data.inventoryProductId,
        systemQuantity: data.systemQuantity !== undefined ? String(data.systemQuantity) : '0',
        countedQuantity: String(data.countedQuantity),
        variance: variance !== undefined ? String(variance) : undefined,
      })
      .onConflictDoUpdate({
        target: [schema.stockCountLines.stockCountId, schema.stockCountLines.inventoryProductId],
        set: {
          countedQuantity: String(data.countedQuantity),
          ...(data.systemQuantity !== undefined ? { systemQuantity: String(data.systemQuantity) } : {}),
          ...(variance !== undefined ? { variance: String(variance) } : {}),
          updatedAt: new Date(),
        },
      })
      .returning();
    return row;
  }

  async completeStockCount(id: string, tenantId: string) {
    const where = and(
      eq(schema.stockCounts.id, id),
      eq(schema.stockCounts.tenantId, tenantId),
      eq(schema.stockCounts.status, 'in_progress')
    );
    const [row] = await this.db
      .update(schema.stockCounts)
      .set({ status: 'completed', completedAt: new Date() })
      .where(where)
      .returning();
    if (!row) {
      throw new NotFoundException('Stock count not found or cannot be completed');
    }
    return row;
  }

  async postStockCount(id: string, tenantId: string) {
    return this.db.transaction(async (tx: any) => {
      const where = and(
        eq(schema.stockCounts.id, id),
        eq(schema.stockCounts.tenantId, tenantId),
        eq(schema.stockCounts.status, 'completed')
      );
      const [row] = await tx
        .update(schema.stockCounts)
        .set({ status: 'posted', postedAt: new Date() })
        .where(where)
        .returning();
      if (!row) {
        throw new NotFoundException('Stock count not found or cannot be posted');
      }

      const lines = await tx
        .select()
        .from(schema.stockCountLines)
        .where(eq(schema.stockCountLines.stockCountId, id));

      const movementRows: (typeof schema.inventoryMovements.$inferInsert)[] = [];
      for (const line of lines) {
        const variance = this.num(line.countedQuantity) - this.num(line.systemQuantity);
        if (variance === 0) continue;

        movementRows.push({
          id: crypto.randomUUID(),
          tenantId,
          inventoryProductId: line.inventoryProductId,
          warehouseId: row.warehouseId,
          type: 'count_correction',
          quantity: String(variance),
          referenceType: 'stock_count',
          referenceId: id,
          note: 'Stock count correction',
          occurredAt: new Date(),
        });

        await this.applyLevelDelta(tx, {
          tenantId,
          inventoryProductId: line.inventoryProductId,
          warehouseId: row.warehouseId,
          delta: variance,
        });
      }

      if (movementRows.length > 0) {
        await tx.insert(schema.inventoryMovements).values(movementRows);
      }

      return row;
    });
  }

  // -------------------------------------------------------------------------
  // Reorder Report
  // -------------------------------------------------------------------------

  async getReorderReport(tenantId: string, warehouseId?: string) {
    const where = and(
      eq(schema.inventoryProducts.tenantId, tenantId),
      warehouseId ? eq(schema.inventoryLevels.warehouseId, warehouseId) : undefined
    );

    const results = await this.db
      .select({
        inventoryProductId: schema.inventoryProducts.id,
        warehouseId: schema.inventoryLevels.warehouseId,
        name: schema.inventoryProducts.name,
        sku: schema.inventoryProducts.sku,
        onHand: schema.inventoryLevels.quantityOnHand,
        reorderLevel: schema.inventoryProducts.reorderLevel,
        reorderQuantity: sql`GREATEST(0, ${schema.inventoryProducts.reorderLevel} - ${schema.inventoryLevels.quantityOnHand})`,
        needsReorder: sql`(${schema.inventoryProducts.reorderLevel} > ${schema.inventoryLevels.quantityOnHand} AND ${schema.inventoryProducts.reorderLevel} > 0)`,
      })
      .from(schema.inventoryProducts)
      .leftJoin(schema.inventoryLevels, eq(schema.inventoryProducts.id, schema.inventoryLevels.inventoryProductId))
      .where(where)
      .groupBy(
        schema.inventoryProducts.id,
        schema.inventoryProducts.name,
        schema.inventoryProducts.sku,
        schema.inventoryLevels.warehouseId,
        schema.inventoryLevels.quantityOnHand,
        schema.inventoryProducts.reorderLevel
      );

    return results.filter((item: any) => item.needsReorder);
  }
}