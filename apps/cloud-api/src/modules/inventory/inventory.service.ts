import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Inject } from '@nestjs/common';
import { and, asc, desc, eq, max, sql } from 'drizzle-orm';
import * as schema from '../../database/schema';

const PG_UNIQUE_VIOLATION = '23505';

@Injectable()
export class InventoryService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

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
          type: data.type,
          baseUnitId: data.baseUnitId,
          conversionFactorToBase: data.conversionFactorToBase,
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
      .where(eq(schema.unitsOfMeasure.tenantId, tenantId))
      .where(
        activeOnly === false ? undefined : eq(schema.unitsOfMeasure.isActive, true)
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
      .set(data)
      .where(eq(schema.unitsOfMeasure.id, id))
      .where(eq(schema.unitsOfMeasure.tenantId, tenantId))
      .returning();
    if (!row) {
      throw new NotFoundException('Unit of measure not found');
    }
    return row;
  }

  async deleteUnitOfMeasure(id: string, tenantId: string) {
    const [row] = await this.db
      .delete(schema.unitsOfMeasure)
      .where(eq(schema.unitsOfMeasure.id, id))
      .where(eq(schema.unitsOfMeasure.tenantId, tenantId))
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
        reorderLevel: data.reorderLevel,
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
        .select({ count: max(schema.inventoryProducts.id) })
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
      .set(data)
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
        inventoryProductId: inventoryProductId,
        warehouseId: null,
        quantityOnHand: data.quantityOnHand,
        reservedQuantity: 0,
        unitCostMinor: data.costMinor ?? product.defaultCostMinor,
        lastUpdated: new Date(),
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
  // -------------------------------------------------------------------------

  async recordAdjustment(data: {
    tenantId: string;
    inventoryProductId: string;
    quantityDelta: number;
    reason: string;
  }) {
    const [product] = await this.db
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

    const [row] = await this.db
      .insert(schema.inventoryMovements)
      .values({
        id: crypto.randomUUID(),
        tenantId: data.tenantId,
        inventoryProductId: data.inventoryProductId,
        warehouseId: null,
        type: 'adjustment',
        quantityDelta: data.quantityDelta,
        reason: data.reason,
        unitCostMinor: product.defaultCostMinor,
        totalValueMinor: this.minorCost(data.quantityDelta, product.defaultCostMinor),
        movementDate: new Date(),
      })
      .returning();
    return row;
  }

  async recordWastage(data: {
    tenantId: string;
    inventoryProductId: string;
    quantityWasted: number;
    reason: string;
  }) {
    const [product] = await this.db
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

    const [row] = await this.db
      .insert(schema.inventoryMovements)
      .values({
        id: crypto.randomUUID(),
        tenantId: data.tenantId,
        inventoryProductId: data.inventoryProductId,
        warehouseId: null,
        type: 'wastage',
        quantityDelta: -data.quantityWasted,
        reason: data.reason,
        unitCostMinor: product.defaultCostMinor,
        totalValueMinor: -this.minorCost(data.quantityWasted, product.defaultCostMinor),
        movementDate: new Date(),
      })
      .returning();
    return row;
  }

  async recordTransfer(data: {
    tenantId: string;
    inventoryProductId: string;
    quantity: number;
    fromWarehouseId?: string;
    toWarehouseId?: string;
  }) {
    const [product] = await this.db
      .select()
      .from(schema.inventoryProducts)
      .where(eq(schema.inventoryProducts.id, data.inventoryProductId))
      .where(eq(schema.inventoryProducts.tenantId, data.tenantId));
    if (!product) {
      throw new NotFoundException('Inventory product not found');
    }

    const [row] = await this.db
      .insert(schema.inventoryMovements)
      .values({
        id: crypto.randomUUID(),
        tenantId: data.tenantId,
        inventoryProductId: data.inventoryProductId,
        warehouseId: data.toWarehouseId || null,
        type: 'transfer',
        quantityDelta: data.quantity,
        reason: data.fromWarehouseId && data.toWarehouseId ? 'warehouse transfer' : 'stock transfer',
        unitCostMinor: product.defaultCostMinor,
        totalValueMinor: this.minorCost(data.quantity, product.defaultCostMinor),
        movementDate: new Date(),
      })
      .returning();
    return row;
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
          quantityPerUnit: ingredient.quantity,
        })
        .onConflictDoUpdate({
          target: [schema.productIngredients.productId, schema.productIngredients.inventoryProductId],
          set: { quantityPerUnit: ingredient.quantity },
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
    const lines = data.lines.map((line) => ({
      id: crypto.randomUUID(),
      purchaseOrderId: orderId,
      inventoryProductId: line.inventoryProductId,
      quantity: line.quantity,
      unitCostMinor: line.unitCostMinor,
      receivedQuantity: 0,
    }));

    const [order] = await this.db
      .insert(schema.purchaseOrders)
      .values({
        id: orderId,
        tenantId: data.tenantId,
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
      .set(data)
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
      .set({ status: 'submitted', submittedAt: new Date() })
      .where(where)
      .returning();
    if (!order) {
      throw new NotFoundException('Purchase order not found');
    }
    return order;
  }

  async receivePurchaseOrder(
    id: string,
    tenantId: string,
    data: {
      warehouseId: string;
      receivedByLine: Record<string, number>;
    }
  ) {
    const [order] = await this.db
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

    await this.db
      .update(schema.purchaseOrderLines)
      .set((line: any) => ({
        receivedQuantity: sql`LEAST(${line.receivedQuantity} + ${sql.raw(String(data.receivedByLine[line.id] || 0))}, ${line.quantity})`,
      }))
      .where(eq(schema.purchaseOrderLines.purchaseOrderId, id));

    const totalReceived = await this.db
      .select({ total: sql`SUM(${schema.purchaseOrderLines.receivedQuantity})` })
      .from(schema.purchaseOrderLines)
      .where(eq(schema.purchaseOrderLines.purchaseOrderId, id));

    const status = totalReceived[0].total >= order.totalMinor ? 'received' : 'partially_received';

    const [updatedOrder] = await this.db
      .update(schema.purchaseOrders)
      .set({ status })
      .where(eq(schema.purchaseOrders.id, id))
      .returning();

    if (status === 'received') {
      await this.db
        .insert(schema.inventoryMovements)
        .values({
          id: crypto.randomUUID(),
          tenantId: tenantId,
          inventoryProductId: sql`(
            SELECT line.inventoryProductId
            FROM ${schema.purchaseOrderLines} line
            WHERE line.purchaseOrderId = ${id}
          )`,
          warehouseId: data.warehouseId,
          type: 'purchase',
          quantityDelta: sql`(
            SELECT SUM(line.receivedQuantity)
            FROM ${schema.purchaseOrderLines} line
            WHERE line.purchaseOrderId = ${id}
          )`,
          reason: 'Purchase order receipt',
          unitCostMinor: sql`(
            SELECT line.unitCostMinor
            FROM ${schema.purchaseOrderLines} line
            WHERE line.purchaseOrderId = ${id}
            LIMIT 1
          )`,
          totalValueMinor: sql`(
            SELECT SUM(line.receivedQuantity * line.unitCostMinor)
            FROM ${schema.purchaseOrderLines} line
            WHERE line.purchaseOrderId = ${id}
          )`,
          movementDate: new Date(),
        })
        .returning();
    }

    return updatedOrder;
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
    purchaseOrderId?: string;
    status?: string;
    totalMinor: number;
  }) {
    const [row] = await this.db
      .insert(schema.stockReceipts)
      .values({
        id: crypto.randomUUID(),
        tenantId: data.tenantId,
        purchaseOrderId: data.purchaseOrderId,
        status: data.status ?? 'draft',
        totalMinor: data.totalMinor,
        receiptDate: new Date(),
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
    locationId?: string;
    note?: string;
  }) {
    const [row] = await this.db
      .insert(schema.stockCounts)
      .values({
        id: crypto.randomUUID(),
        tenantId: data.tenantId,
        warehouseId: data.warehouseId,
        locationId: data.locationId,
        note: data.note,
        status: 'open',
        countDate: new Date(),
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
      unitCostMinor?: number;
    }
  ) {
    const [row] = await this.db
      .insert(schema.stockCountLines)
      .values({
        id: lineId,
        stockCountId: stockCountId,
        tenantId: tenantId,
        inventoryProductId: data.inventoryProductId,
        countedQuantity: data.countedQuantity,
        unitCostMinor: data.unitCostMinor,
      })
      .onConflictUpdate()
      .onConflictTarget([schema.stockCountLines.stockCountId, schema.stockCountLines.inventoryProductId]);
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
    const where = and(
      eq(schema.stockCounts.id, id),
      eq(schema.stockCounts.tenantId, tenantId),
      eq(schema.stockCounts.status, 'completed')
    );
    const [row] = await this.db
      .update(schema.stockCounts)
      .set({ status: 'posted' })
      .where(where)
      .returning();
    if (!row) {
      throw new NotFoundException('Stock count not found or cannot be posted');
    }
    return row;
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