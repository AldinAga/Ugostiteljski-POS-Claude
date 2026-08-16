import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Inject } from '@nestjs/common';
import { and, asc, eq, desc, inArray } from 'drizzle-orm';
import * as schema from '../../database/schema';

const PG_UNIQUE_VIOLATION = '23505';

@Injectable()
export class PurchaseOrderService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  private num(value: unknown): number {
    const n = Number(value ?? 0);
    return Number.isFinite(n) ? n : 0;
  }

  private minorCost(quantity: number, unitCostMinor: number): number {
    return Math.round(this.num(quantity) * this.num(unitCostMinor));
  }

  // ---------------------------------------------------------------------------
  // Purchase Order CRUD
  // ---------------------------------------------------------------------------

  async createPurchaseOrder(data: {
    tenantId: string;
    supplierId: string;
    expectedDeliveryDate?: string;
    notes?: string;
    items: {
      productId: string;
      quantity: number;
      unitCostMinor: number;
    }[];
  }) {
    await this.ensureSupplier(data.supplierId, data.tenantId);

    const poNumber = await this.generatePoNumber(data.tenantId);
    const totalCostMinor = data.items.reduce(
      (sum, item) => sum + this.minorCost(item.quantity, item.unitCostMinor),
      0,
    );

    const now = new Date();
    const orderId = crypto.randomUUID();

    try {
      // Insert order header
      await this.db.insert(schema.purchaseOrders).values({
        id: orderId,
        tenantId: data.tenantId,
        supplierId: data.supplierId,
        poNumber,
        status: 'draft',
        totalCostMinor,
        expectedDeliveryDate: data.expectedDeliveryDate
          ? new Date(data.expectedDeliveryDate)
          : null,
        notes: data.notes,
        createdAt: now,
        updatedAt: now,
      });

      // Insert order lines
      for (const item of data.items) {
        await this.db.insert(schema.purchaseOrderItems).values({
          id: crypto.randomUUID(),
          orderId,
          productId: item.productId,
          quantity: item.quantity,
          unitCostMinor: item.unitCostMinor,
          receivedQuantity: 0,
        });
      }

      return this.getPurchaseOrder(orderId, data.tenantId);
    } catch (err) {
      this.throwConflictIfUnique(err, `Could not create purchase order`);
    }
  }

  async getPurchaseOrder(id: string, tenantId: string) {
    const order = await this.db
      .select({
        orders: schema.purchaseOrders,
        supplier: {
          id: schema.suppliers.id,
          name: schema.suppliers.name,
          contactEmail: schema.suppliers.contactEmail,
          contactPhone: schema.suppliers.contactPhone,
        },
      })
      .from(schema.purchaseOrders)
      .leftJoin(
        schema.suppliers,
        eq(schema.purchaseOrders.supplierId, schema.suppliers.id),
      )
      .where(
        and(
          eq(schema.purchaseOrders.id, id),
          eq(schema.purchaseOrders.tenantId, tenantId),
        ),
      )
      .then((rows: any[]) => rows[0]);

    if (!order) throw new NotFoundException(`Purchase order ${id} not found`);

    const items = await this.db
      .select({
        items: schema.purchaseOrderItems,
        product: schema.inventoryProducts,
      })
      .from(schema.purchaseOrderItems)
      .leftJoin(
        schema.inventoryProducts,
        eq(schema.purchaseOrderItems.productId, schema.inventoryProducts.id),
      )
      .where(eq(schema.purchaseOrderItems.orderId, id));

    return {
      ...order.orders,
      supplier: order.supplier,
      items: items.map((i) => ({
        ...i.items,
        product: i.product
          ? {
              id: i.product.id,
              name: i.product.name,
              sku: i.product.sku,
            }
          : null,
      })),
    };
  }

  async listPurchaseOrders(params: {
    tenantId: string;
    status?: string;
    supplierId?: string;
    limit?: number;
    offset?: number;
  }) {
    const conditions = [eq(schema.purchaseOrders.tenantId, params.tenantId)];

    if (params.status) {
      conditions.push(eq(schema.purchaseOrders.status, params.status));
    }
    if (params.supplierId) {
      conditions.push(
        eq(schema.purchaseOrders.supplierId, params.supplierId),
      );
    }

    const orders = await this.db
      .select({
        orders: schema.purchaseOrders,
        supplier: schema.suppliers.name,
      })
      .from(schema.purchaseOrders)
      .leftJoin(
        schema.suppliers,
        eq(schema.purchaseOrders.supplierId, schema.suppliers.id),
      )
      .where(and(...conditions))
      .orderBy(desc(schema.purchaseOrders.createdAt))
      .limit(params.limit ?? 100)
      .offset(params.offset ?? 0);

    return orders.map((o) => ({
      ...o.orders,
      supplierName: o.supplier,
    }));
  }

  async deletePurchaseOrder(id: string, tenantId: string) {
    const order = await this.db
      .select()
      .from(schema.purchaseOrders)
      .where(
        and(
          eq(schema.purchaseOrders.id, id),
          eq(schema.purchaseOrders.tenantId, tenantId),
        ),
      )
      .then((rows: any[]) => rows[0]);

    if (!order) throw new NotFoundException(`Purchase order ${id} not found`);

    if (order.status !== 'draft') {
      throw new BadRequestException(
        'Cannot delete a purchase order that is not in draft status',
      );
    }

    // Delete order lines first (FK)
    await this.db
      .delete(schema.purchaseOrderItems)
      .where(eq(schema.purchaseOrderItems.orderId, id));

    await this.db
      .delete(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.id, id));
  }

  // ---------------------------------------------------------------------------
  // Purchase Order Status Transitions
  // ---------------------------------------------------------------------------

  async submitOrder(id: string, tenantId: string) {
    const order = await this.getPurchaseOrder(id, tenantId);
    if (order.status !== 'draft') {
      throw new BadRequestException('Only draft orders can be submitted');
    }
    return this.updateStatus(id, tenantId, 'submitted');
  }

  async approveOrder(id: string, tenantId: string) {
    const order = await this.getPurchaseOrder(id, tenantId);
    if (order.status !== 'submitted') {
      throw new BadRequestException('Only submitted orders can be approved');
    }
    return this.updateStatus(id, tenantId, 'approved');
  }

  async cancelOrder(id: string, tenantId: string) {
    const order = await this.getPurchaseOrder(id, tenantId);
    if (['received', 'cancelled'].includes(order.status)) {
      throw new BadRequestException(
        'Cannot cancel an order that is already received or cancelled',
      );
    }
    return this.updateStatus(id, tenantId, 'cancelled');
  }

  private async updateStatus(
    id: string,
    tenantId: string,
    status: string,
  ) {
    const [row] = await this.db
      .update(schema.purchaseOrders)
      .set({ status, updatedAt: new Date() })
      .where(
        and(
          eq(schema.purchaseOrders.id, id),
          eq(schema.purchaseOrders.tenantId, tenantId),
        ),
      )
      .returning();

    if (!row) throw new NotFoundException(`Purchase order ${id} not found`);
    return row;
  }

  // ---------------------------------------------------------------------------
  // Receiving / Stock Receipt
  // ---------------------------------------------------------------------------

  async receiveItems(data: {
    tenantId: string;
    orderId: string;
    items: {
      itemId: string;
      receivedQuantity: number;
    }[];
    receivedDate?: string;
  }) {
    if (data.items.length === 0) {
      throw new BadRequestException('Must provide at least one item to receive');
    }

    const now = new Date();

    // Validate order and all line items belong to tenant
    const order = await this.getPurchaseOrder(data.orderId, data.tenantId);

    for (const item of data.items) {
      const line = order.items.find((i) => i.id === item.itemId);
      if (!line) {
        throw new NotFoundException(
          `Line item ${item.itemId} not found in order ${data.orderId}`,
        );
      }
      if (item.receivedQuantity > line.quantity) {
        throw new BadRequestException(
          `Cannot receive ${item.receivedQuantity} units for item ${item.itemId} (ordered: ${line.quantity})`,
        );
      }
      if (line.receivedQuantity + item.receivedQuantity > line.quantity) {
        throw new BadRequestException(
          `Total received quantity exceeds ordered quantity for item ${item.itemId}`,
        );
      }
    }

    // Insert receipt record
    const receiptId = crypto.randomUUID();
    await this.db.insert(schema.stockReceipts).values({
      id: receiptId,
      tenantId: data.tenantId,
      orderId: data.orderId,
      receivedDate: data.receivedDate ? new Date(data.receivedDate) : now,
      notes: null,
      createdAt: now,
    });

    // Insert receipt lines and update stock levels
    for (const item of data.items) {
      const line = order.items.find((i) => i.id === item.itemId);
      const totalReceived =
        Number(line.receivedQuantity) + item.receivedQuantity;

      // Get the inventory product for unit of measure
      const product = await this.db
        .select()
        .from(schema.inventoryProducts)
        .where(eq(schema.inventoryProducts.id, line.productId))
        .then((rows: any[]) => rows[0]);

      // Insert receipt line
      await this.db.insert(schema.stockReceiptItems).values({
        id: crypto.randomUUID(),
        receiptId,
        itemId: item.itemId,
        productId: line.productId,
        quantity: item.receivedQuantity,
        unitCostMinor: line.unitCostMinor,
        lotNumber: null,
        expiryDate: null,
      });

      // Update purchase order line received quantity
      await this.db
        .update(schema.purchaseOrderItems)
        .set({ receivedQuantity: totalReceived })
        .where(eq(schema.purchaseOrderItems.id, item.itemId));

      // Update inventory on hand (create or update stock level)
      await this.upsertStockLevel(
        data.tenantId,
        product.id,
        item.receivedQuantity,
        line.unitCostMinor,
      );
    }

    // Update order status if fully received
    const updatedOrder = await this.getPurchaseOrder(
      data.orderId,
      data.tenantId,
    );
    const allReceived = updatedOrder.items.every(
      (i) => Number(i.receivedQuantity) >= Number(i.quantity),
    );

    if (allReceived && updatedOrder.status !== 'received') {
      await this.updateStatus(data.orderId, data.tenantId, 'received');
    }

    return { receiptId, order: await this.getPurchaseOrder(data.orderId, data.tenantId) };
  }

  private async upsertStockLevel(
    tenantId: string,
    productId: string,
    quantityDelta: number,
    unitCostMinor: number,
  ) {
    const existing = await this.db
      .select()
      .from(schema.inventoryStockLevels)
      .where(
        and(
          eq(schema.inventoryStockLevels.productId, productId),
          eq(schema.inventoryStockLevels.tenantId, tenantId),
        ),
      )
      .then((rows: any[]) => rows[0]);

    const costAmount = this.minorCost(quantityDelta, unitCostMinor);

    if (existing) {
      const newQuantity =
        this.num(existing.quantityOnHand) + quantityDelta;
      const newTotalValue =
        this.num(existing.totalValueMinor) + costAmount;
      await this.db
        .update(schema.inventoryStockLevels)
        .set({
          quantityOnHand: newQuantity,
          totalValueMinor: newTotalValue,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.inventoryStockLevels.productId, productId),
            eq(schema.inventoryStockLevels.tenantId, tenantId),
          ),
        );
    } else {
      // Get the inventory product for unit of measure
      const product = await this.db
        .select()
        .from(schema.inventoryProducts)
        .where(eq(schema.inventoryProducts.id, productId))
        .then((rows: any[]) => rows[0]);

      await this.db.insert(schema.inventoryStockLevels).values({
        id: crypto.randomUUID(),
        tenantId,
        productId,
        unitOfMeasureId: product?.unitOfMeasureId,
        quantityOnHand: quantityDelta,
        reservedQuantity: 0,
        totalValueMinor: costAmount,
        lastReceiptDate: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Reorder Report
  // ---------------------------------------------------------------------------

  async getReorderReport(tenantId: string) {
    const rows = await this.db
      .select({
        product: schema.inventoryProducts,
        stock: schema.inventoryStockLevels,
      })
      .from(schema.inventoryProducts)
      .leftJoin(
        schema.inventoryStockLevels,
        and(
          eq(schema.inventoryStockLevels.productId, schema.inventoryProducts.id),
          eq(schema.inventoryStockLevels.tenantId, schema.inventoryProducts.tenantId),
        ),
      )
      .where(
        and(
          eq(schema.inventoryProducts.tenantId, tenantId),
          eq(schema.inventoryProducts.isActive, true),
        ),
      );

    const report = rows
      .filter((row: any) => {
        const level = row.product;
        const stock = row.stock;
        if (!stock || !level.reorderLevel) return false;
        const currentStock = this.num(stock.quantityOnHand);
        const reorderLevel = this.num(level.reorderLevel);
        return currentStock <= reorderLevel;
      })
      .map((row: any) => {
        const product = row.product;
        const stock = row.stock;
        const reorderLevel = this.num(product.reorderLevel);
        const reorderQuantity = this.num(product.reorderQuantity);
        const currentStock = this.num(stock?.quantityOnHand ?? 0);

        return {
          productId: product.id,
          sku: product.sku,
          name: product.name,
          category: product.category,
          currentStock,
          reorderLevel,
          reorderQuantity: reorderQuantity || reorderLevel * 2,
          unitOfMeasure: stock?.unitOfMeasureId,
          unitCostMinor: stock?.totalValueMinor
            ? this.num(stock.totalValueMinor) / currentStock
            : product.purchasePriceMinor,
        };
      });

    return report;
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private async ensureSupplier(id: string, tenantId: string) {
    const [row] = await this.db
      .select()
      .from(schema.suppliers)
      .where(
        and(
          eq(schema.suppliers.id, id),
          eq(schema.suppliers.tenantId, tenantId),
        ),
      );
    if (!row) {
      throw new NotFoundException(`Supplier ${id} not found for this tenant`);
    }
    return row;
  }

  private async generatePoNumber(tenantId: string): Promise<string> {
    const prefix = 'PO';
    const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');

    // Get the count of orders this month for uniqueness
    const count = await this.db
      .select({ count: sql`count(*)` })
      .from(schema.purchaseOrders)
      .where(eq(schema.purchaseOrders.tenantId, tenantId));

    const seq = Number(count[0]?.count ?? 0) + 1;
    return `${prefix}-${datePart}-${seq.toString().padStart(4, '0')}`;
  }

  private throwConflictIfUnique(err: any, message: string) {
    if (err?.code === PG_UNIQUE_VIOLATION) {
      throw new ConflictException(message);
    }
    throw err;
  }
}
