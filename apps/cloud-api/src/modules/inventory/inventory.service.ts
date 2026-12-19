import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Inject } from '@nestjs/common';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';
import { NotificationsService } from '../notifications/notifications.service';
import type { BusinessEvent } from '../notifications/notification-rule-engine.service';
import { errorMessage, hasPgErrorCode } from '../../common/errors';
import {
  SCALE,
  consumedScaled,
  divRound,
  fromScaled,
  lineCostMicro,
  pickUnitCost,
  resolveUnitConversion,
  summarize,
  toScaled,
  type CostBasis,
  type CostStatus,
  type UnitRow,
} from './cogs-math';

const PG_UNIQUE_VIOLATION = '23505';

@Injectable()
export class InventoryService {
  private readonly logger = new Logger(InventoryService.name);

  constructor(
    @Inject(DRIZZLE_DB) private db: NodePgDatabase<typeof schema>,
    private readonly notifications: NotificationsService
  ) {}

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
            data.conversionFactorToBase !== undefined
              ? String(data.conversionFactorToBase)
              : undefined,
          isBaseUnit: data.isBaseUnit,
        })
        .returning();
      return row;
    } catch (err) {
      if (hasPgErrorCode(err, PG_UNIQUE_VIOLATION)) {
        throw new ConflictException('Unit of measure with this code already exists');
      }
      throw err;
    }
  }

  // Ids in request bodies are not authorization: every warehouse / inventory
  // product / supplier id a write is about to persist must be proven to belong
  // to the caller's tenant first. `exec` is the db or an open transaction.
  private async ensureWarehouse(exec: any, id: string, tenantId: string) {
    const [row] = await exec
      .select({ id: schema.warehouses.id })
      .from(schema.warehouses)
      .where(and(eq(schema.warehouses.id, id), eq(schema.warehouses.tenantId, tenantId)));
    if (!row) {
      throw new NotFoundException('Warehouse not found');
    }
  }

  private async ensureInventoryProduct(exec: any, id: string, tenantId: string) {
    const [row] = await exec
      .select({ id: schema.inventoryProducts.id })
      .from(schema.inventoryProducts)
      .where(
        and(eq(schema.inventoryProducts.id, id), eq(schema.inventoryProducts.tenantId, tenantId))
      );
    if (!row) {
      throw new NotFoundException('Inventory product not found');
    }
  }

  private async ensureSupplier(exec: any, id: string, tenantId: string) {
    const [row] = await exec
      .select({ id: schema.suppliers.id })
      .from(schema.suppliers)
      .where(and(eq(schema.suppliers.id, id), eq(schema.suppliers.tenantId, tenantId)));
    if (!row) {
      throw new NotFoundException('Supplier not found');
    }
  }

  private async ensureLocation(id: string, tenantId: string) {
    const [row] = await this.db
      .select({ id: schema.locations.id })
      .from(schema.locations)
      .where(and(eq(schema.locations.id, id), eq(schema.locations.tenantId, tenantId)));
    if (!row) {
      throw new NotFoundException('Location not found');
    }
  }

  // The generic update endpoints take an untyped body (no DTO), so spreading it into
  // .set() let a caller rewrite tenant_id / id / status. Copy only the named columns.
  private pick<T extends object, K extends keyof T>(data: T, keys: readonly K[]): Partial<T> {
    const out: Partial<T> = {};
    for (const key of keys) {
      if (data[key] !== undefined) out[key] = data[key];
    }
    return out;
  }

  private async ensureUom(id: string, tenantId: string) {
    const [row] = await this.db
      .select()
      .from(schema.unitsOfMeasure)
      .where(and(eq(schema.unitsOfMeasure.id, id), eq(schema.unitsOfMeasure.tenantId, tenantId)));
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

  async getUnitOfMeasure(id: string, tenantId: string) {
    const where = and(
      eq(schema.unitsOfMeasure.id, id),
      eq(schema.unitsOfMeasure.tenantId, tenantId)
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
        ...this.pick(data, ['name', 'abbreviation', 'isBaseUnit', 'isActive']),
        conversionFactorToBase:
          data.conversionFactorToBase !== undefined
            ? String(data.conversionFactorToBase)
            : undefined,
      })
      .where(and(eq(schema.unitsOfMeasure.id, id), eq(schema.unitsOfMeasure.tenantId, tenantId)))
      .returning();
    if (!row) {
      throw new NotFoundException('Unit of measure not found');
    }
    return row;
  }

  async deleteUnitOfMeasure(id: string, tenantId: string) {
    const [row] = await this.db
      .delete(schema.unitsOfMeasure)
      .where(and(eq(schema.unitsOfMeasure.id, id), eq(schema.unitsOfMeasure.tenantId, tenantId)))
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
    if (data.locationId) await this.ensureLocation(data.locationId, data.tenantId);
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
    } catch (err) {
      if (hasPgErrorCode(err, PG_UNIQUE_VIOLATION)) {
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

  async getWarehouse(id: string, tenantId: string) {
    const where = and(eq(schema.warehouses.id, id), eq(schema.warehouses.tenantId, tenantId));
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
    if (data.locationId) await this.ensureLocation(data.locationId, tenantId);
    const where = and(eq(schema.warehouses.id, id), eq(schema.warehouses.tenantId, tenantId));
    // A warehouse that is deactivated or moved to another location stops being its old
    // location's default: the flag must never outlive the thing it was chosen for.
    const losesDefault = data.locationId !== undefined || data.isActive === false;
    const [row] = await this.db
      .update(schema.warehouses)
      .set({
        ...this.pick(data, ['name', 'code', 'locationId', 'isActive']),
        ...(losesDefault ? { isDefault: false } : {}),
      })
      .where(where)
      .returning();
    if (!row) {
      throw new NotFoundException('Warehouse not found');
    }
    return row;
  }

  /**
   * Makes `id` the default warehouse of its location. One transaction: the previous default of
   * that location is cleared first, then this one is set with its returned row checked (an
   * inactive or location-less warehouse sets nothing and rolls the clearing back). The partial
   * unique index is the final arbiter, so two concurrent calls cannot leave two defaults: the
   * loser gets a 409.
   */
  async setDefaultWarehouse(id: string, tenantId: string) {
    const warehouse = await this.getWarehouse(id, tenantId);
    if (!warehouse.locationId) {
      throw new BadRequestException('Warehouse has no location');
    }
    if (!warehouse.isActive) {
      throw new BadRequestException('An inactive warehouse cannot be the default');
    }
    try {
      return await this.db.transaction(async (tx: any) => {
        await tx
          .update(schema.warehouses)
          .set({ isDefault: false })
          .where(
            and(
              eq(schema.warehouses.tenantId, tenantId),
              eq(schema.warehouses.locationId, warehouse.locationId!),
              eq(schema.warehouses.isDefault, true)
            )
          );
        const [row] = await tx
          .update(schema.warehouses)
          .set({ isDefault: true })
          .where(
            and(
              eq(schema.warehouses.id, id),
              eq(schema.warehouses.tenantId, tenantId),
              eq(schema.warehouses.locationId, warehouse.locationId!),
              eq(schema.warehouses.isActive, true)
            )
          )
          .returning();
        if (!row) throw new ConflictException('Warehouse changed while setting the default');
        return row;
      });
    } catch (err) {
      if (hasPgErrorCode(err, PG_UNIQUE_VIOLATION)) {
        throw new ConflictException('Another default warehouse was set at the same time');
      }
      throw err;
    }
  }

  async deleteWarehouse(id: string, tenantId: string) {
    const where = and(eq(schema.warehouses.id, id), eq(schema.warehouses.tenantId, tenantId));
    const [row] = await this.db.delete(schema.warehouses).where(where).returning();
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
    } catch (err) {
      if (hasPgErrorCode(err, PG_UNIQUE_VIOLATION)) {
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

  async getSupplier(id: string, tenantId: string) {
    const where = and(eq(schema.suppliers.id, id), eq(schema.suppliers.tenantId, tenantId));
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
    const where = and(eq(schema.suppliers.id, id), eq(schema.suppliers.tenantId, tenantId));
    // `phone` is the API name; the column is contact_phone (the raw spread dropped it silently).
    const [row] = await this.db
      .update(schema.suppliers)
      .set({
        ...this.pick(data, ['name', 'code', 'contactEmail', 'address']),
        contactPhone: data.phone,
      })
      .where(where)
      .returning();
    if (!row) {
      throw new NotFoundException('Supplier not found');
    }
    return row;
  }

  async deleteSupplier(id: string, tenantId: string) {
    const where = and(eq(schema.suppliers.id, id), eq(schema.suppliers.tenantId, tenantId));
    const [row] = await this.db.delete(schema.suppliers).where(where).returning();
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
    await this.ensureUom(data.unitOfMeasureId, data.tenantId);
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
      params?.activeOnly === false ? undefined : eq(schema.inventoryProducts.isActive, true)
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

  async getInventoryProduct(id: string, tenantId: string) {
    const where = and(
      eq(schema.inventoryProducts.id, id),
      eq(schema.inventoryProducts.tenantId, tenantId)
    );
    const [row] = await this.db.select().from(schema.inventoryProducts).where(where);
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
    if (data.unitOfMeasureId) await this.ensureUom(data.unitOfMeasureId, tenantId);
    const where = and(
      eq(schema.inventoryProducts.id, id),
      eq(schema.inventoryProducts.tenantId, tenantId)
    );
    const [row] = await this.db
      .update(schema.inventoryProducts)
      .set({
        ...this.pick(data, [
          'name',
          'sku',
          'barcode',
          'category',
          'description',
          'purchasePriceMinor',
          'defaultCostMinor',
          'unitOfMeasureId',
          'isActive',
          'isPerishable',
          'isTracked',
        ]),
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
    const [row] = await this.db.delete(schema.inventoryProducts).where(where).returning();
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
    await this.ensureWarehouse(this.db, data.warehouseId, tenantId);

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

  async getInventoryLevel(inventoryProductId: string, tenantId: string, warehouseId?: string) {
    // inventoryLevels carries its own tenantId — always constrain on it, so a
    // caller holding a foreign inventoryProductId still reads nothing.
    const where = and(
      eq(schema.inventoryLevels.inventoryProductId, inventoryProductId),
      eq(schema.inventoryLevels.tenantId, tenantId),
      warehouseId ? eq(schema.inventoryLevels.warehouseId, warehouseId) : undefined
    );
    const [row] = await this.db.select().from(schema.inventoryLevels).where(where);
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
   *  the same product/warehouse can't race and lose an update.
   *
   *  Returns the resulting quantityOnHand so callers can feed it into the
   *  notification-engine threshold check (§below) without a second
   *  read-after-write query. */
  private async applyLevelDelta(
    tx: any,
    params: {
      tenantId: string;
      inventoryProductId: string;
      warehouseId: string;
      delta: number;
      costMinor?: number;
    }
  ): Promise<number> {
    return (await this.applyLevelDeltaRow(tx, params)).quantityOnHand;
  }

  /** applyLevelDelta, but also returns the average after the statement (from the same RETURNING,
   *  so a sale's price and its stock decrement are one serialized point, spec 3.1) and whether
   *  this statement created the level. The average lives in `average_cost_micro` (1e-6 minor);
   *  `average_cost_minor` is its rounded derived value. */
  private async applyLevelDeltaRow(
    tx: any,
    params: {
      tenantId: string;
      inventoryProductId: string;
      warehouseId: string;
      delta: number;
      costMinor?: number;
    }
  ): Promise<{ quantityOnHand: number; averageCostMicro: bigint; inserted: boolean }> {
    const L = schema.inventoryLevels;
    // A level whose micro no longer rounds to its minor was last written by code that only knew
    // minor (between migration 0057 and this change): trust minor, never the stale micro.
    const currentMicro = sql`(CASE WHEN ROUND(${L.averageCostMicro}::numeric / 1000000)::integer = ${L.averageCostMinor}
      THEN ${L.averageCostMicro}::numeric ELSE ${L.averageCostMinor}::numeric * 1000000 END)`;
    const incomingCost = params.delta > 0 && params.costMinor !== undefined;
    const costMicroIn = BigInt(Math.round(params.costMinor ?? 0)) * 1_000_000n;
    // Phase 4 §51 weighted average. Recompute only for an INCOMING movement that actually carries
    // a cost: an outgoing movement (sale, adjustment_out, wastage, transfer_out) never changes
    // what the remaining stock cost to acquire, so its `costMinor` (whatever the caller passed for
    // the movement row) must not leak into the average. `old_qty <= 0` uses the new incoming cost
    // outright (spec §51) instead of averaging against a meaningless negative/zero basis.
    const newMicro = sql`(CASE
        WHEN ${L.quantityOnHand} <= 0 THEN ${costMicroIn.toString()}::numeric
        ELSE ROUND(
          (${L.quantityOnHand} * ${currentMicro} + ${params.delta}::numeric * ${costMicroIn.toString()}::numeric)
          / (${L.quantityOnHand} + ${params.delta}::numeric)
        )
      END)`;
    const [row] = await tx
      .insert(L)
      .values({
        id: crypto.randomUUID(),
        tenantId: params.tenantId,
        inventoryProductId: params.inventoryProductId,
        warehouseId: params.warehouseId,
        quantityOnHand: String(params.delta),
        quantityReserved: '0',
        averageCostMinor: Math.round(params.costMinor ?? 0),
        averageCostMicro: costMicroIn,
        lastMovementAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [L.warehouseId, L.inventoryProductId],
        set: {
          quantityOnHand: sql`${L.quantityOnHand} + ${params.delta}`,
          averageCostMicro: incomingCost ? sql`${newMicro}::bigint` : L.averageCostMicro,
          averageCostMinor: incomingCost
            ? sql`ROUND(${newMicro} / 1000000)::integer`
            : L.averageCostMinor,
          lastMovementAt: new Date(),
          updatedAt: new Date(),
        },
        // The conflict target (warehouse, product) carries no tenant. If the pair
        // already belongs to another tenant, update nothing instead of mutating
        // their row; the empty RETURNING below turns that into an error.
        setWhere: sql`${L.tenantId} = excluded.tenant_id`,
      })
      .returning({
        quantityOnHand: L.quantityOnHand,
        averageCostMicro: L.averageCostMicro,
        averageCostMinor: L.averageCostMinor,
        // xmax = 0 only on a freshly inserted row; an ON CONFLICT update leaves it set.
        inserted: sql<boolean>`(xmax = 0)`,
      });
    if (!row) {
      throw new NotFoundException('Inventory level not found');
    }
    // `?? 0`: the hand-rolled fake DBs in the unit specs return only the columns they were taught.
    const micro = BigInt(row.averageCostMicro ?? 0);
    const minor = Number(row.averageCostMinor ?? 0);
    const stale = (micro + 500_000n) / 1_000_000n !== BigInt(minor);
    return {
      quantityOnHand: this.num(row.quantityOnHand),
      averageCostMicro: stale ? BigInt(minor) * 1_000_000n : micro,
      inserted: row.inserted === true || (row.inserted as unknown) === 't',
    };
  }

  /**
   * Notification-engine producer for the `inventory` category (Phase 6 §24).
   * Called AFTER the owning db.transaction() has committed (never from
   * inside it) so a rolled-back movement can never raise a phantom alert.
   *
   * Compares the resulting quantityOnHand against 0 and against
   * inventoryProducts.reorderLevel using EXACTLY the same predicate
   * getReorderReport() uses for `needsReorder`
   * (`reorderLevel > onHand AND reorderLevel > 0`, i.e. `onHand < reorderLevel`)
   * so this producer can never disagree with the reorder report about
   * whether a product needs reordering.
   *
   * Three independent thresholds are checked (negative_stock ⊂ out_of_stock,
   * and low_stock is a separate, usually-wider band) — a single delta can
   * legitimately cross more than one at once (e.g. 5 -> -3 in one wastage
   * write crosses low_stock, out_of_stock AND negative_stock together).
   *
   * `previousQuantity` is derived as `newQuantity - delta` rather than a
   * second read — since applyLevelDelta's upsert means "no prior row" is
   * equivalent to a prior quantity of 0, this is exact, not an approximation,
   * for every call site (including the very first movement against a
   * product/warehouse pair). Only an actual threshold CROSSING raises an
   * event — a repeated call that keeps the same side of a threshold is a
   * no-op here (the notification engine's own cooldown/dedup would also
   * collapse repeats, but doing it here avoids the write entirely).
   */
  private async raiseStockThresholdEvents(params: {
    tenantId: string;
    inventoryProductId: string;
    warehouseId: string;
    delta: number;
    newQuantity: number;
    reorderLevel: number;
  }) {
    const { tenantId, inventoryProductId, warehouseId, delta, newQuantity, reorderLevel } = params;
    const previousQuantity = newQuantity - delta;

    const checks: Array<{
      eventType: string;
      isActive: (q: number) => boolean;
      title: string;
      recoveredTitle: string;
    }> = [
      {
        eventType: 'inventory.negative_stock',
        isActive: (q) => q < 0,
        title: 'Negativno stanje zaliha',
        recoveredTitle: 'Stanje zaliha više nije negativno',
      },
      {
        eventType: 'inventory.out_of_stock',
        isActive: (q) => q <= 0,
        title: 'Artikl je na nuli',
        recoveredTitle: 'Artikl je ponovo na stanju',
      },
      {
        eventType: 'inventory.low_stock',
        // Mirrors getReorderReport()'s `needsReorder` exactly — do not diverge.
        isActive: (q) => reorderLevel > 0 && reorderLevel > q,
        title: 'Artikl ispod minimuma zaliha',
        recoveredTitle: 'Artikl je iznad minimuma zaliha',
      },
    ];

    for (const check of checks) {
      const wasActive = check.isActive(previousQuantity);
      const isActive = check.isActive(newQuantity);
      if (isActive === wasActive) continue; // no crossing — stay idempotent

      const dedupKey = `${check.eventType}:${inventoryProductId}:${warehouseId}`;
      const event: BusinessEvent = {
        tenantId,
        eventType: check.eventType,
        dedupKey,
        title: isActive ? check.title : check.recoveredTitle,
        recovered: !isActive,
        payload: { inventoryProductId, warehouseId, quantityOnHand: newQuantity, reorderLevel },
      };
      try {
        await this.notifications.raiseEvent(event);
      } catch (err) {
        // Best-effort: a notification-pipeline failure must never fail (or
        // retroactively invalidate) the inventory movement that already
        // committed.
        this.logger.warn(
          `Failed to raise ${check.eventType} for ${inventoryProductId}/${warehouseId}: ${errorMessage(err)}`
        );
      }
    }
  }

  /**
   * Notification-engine producer for the `procurement` category (Phase 6 §24,
   * catalog entries `procurement.po_awaiting_receipt`,
   * `procurement.partial_receipt`, `procurement.receipt_completed` in
   * DEFAULT_RULE_CATALOG).
   *
   * Same contract as raiseStockThresholdEvents: ALWAYS called after the owning
   * write (and, for receivePurchaseOrder, after its db.transaction() has
   * committed) so a rollback can never produce a phantom alert, and wrapped in
   * try/catch so a notification-pipeline failure never invalidates the
   * purchase-order operation that already committed.
   *
   * dedupKey follows the documented `{eventType}:{entityId}` convention keyed
   * on the purchase order id — the purchase order IS the underlying condition
   * instance here ("PO #12 is awaiting receipt" / "PO #12 is partially
   * received"), so a later `recovered: true` firing on the same key pairs back
   * to the original alert when the order is fully received.
   */
  private async raiseProcurementEvent(event: BusinessEvent) {
    try {
      await this.notifications.raiseEvent(event);
    } catch (err) {
      this.logger.warn(
        `Failed to raise ${event.eventType} for ${event.dedupKey}: ${errorMessage(err)}`
      );
    }
  }

  private async getReorderLevel(
    tx: any,
    tenantId: string,
    inventoryProductId: string
  ): Promise<number> {
    const [product] = await tx
      .select()
      .from(schema.inventoryProducts)
      .where(
        and(
          eq(schema.inventoryProducts.id, inventoryProductId),
          eq(schema.inventoryProducts.tenantId, tenantId)
        )
      );
    return this.num(product?.reorderLevel);
  }

  async recordAdjustment(data: {
    tenantId: string;
    inventoryProductId: string;
    warehouseId: string;
    quantityDelta: number;
    reason: string;
  }) {
    const result = await this.db.transaction(async (tx: any) => {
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
      await this.ensureWarehouse(tx, data.warehouseId, data.tenantId);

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

      const newQuantity = await this.applyLevelDelta(tx, {
        tenantId: data.tenantId,
        inventoryProductId: data.inventoryProductId,
        warehouseId: data.warehouseId,
        delta: data.quantityDelta,
        costMinor: product.defaultCostMinor,
      });

      return { row, newQuantity, reorderLevel: this.num(product.reorderLevel) };
    });

    await this.raiseStockThresholdEvents({
      tenantId: data.tenantId,
      inventoryProductId: data.inventoryProductId,
      warehouseId: data.warehouseId,
      delta: data.quantityDelta,
      newQuantity: result.newQuantity,
      reorderLevel: result.reorderLevel,
    });

    return result.row;
  }

  /**
   * Connects a closed POS sale to the stock ledger — the "direct POS deduction"
   * link Phase 4 §25 describes, implemented via `product_ingredients` (already
   * shared with the recipe/BOM model) rather than inventing a second linking
   * table: a simple 1-item-to-1-stock-item link is just a recipe with one line.
   *
   * MUST be called with the SAME `tx` the caller is closing the order/payment
   * in — sale and stock deduction close together atomically, so a rolled-back
   * payment can never leave a phantom stock deduction behind.
   *
   * COGS snapshot (docs/superpowers/specs/cogs-average-cost-design.md): per order item it
   * writes one immutable `order_item_cogs` header plus one `order_item_cogs_lines` row per
   * ingredient, valued at the weighted average of the level in the very statement that
   * decrements it. Idempotent by CLAIM, not by check: the header insert hits the partial unique
   * index (tenant, order_item) WHERE kind='sale' with ON CONFLICT DO NOTHING, and an item whose
   * claim is lost is skipped entirely (no stock, no snapshot), so a retry or a concurrent second
   * caller never double-deducts or double-snapshots.
   *
   * A configuration gap never fails a payment (spec §20: stock state is never a hard POS
   * availability gate) but it is no longer invisible either: an item without a recipe is
   * `no_recipe`; a location without exactly ONE active warehouse is `no_warehouse` (until the
   * default-warehouse mapping exists we never guess "the first one"); an ingredient we cannot
   * price or convert is `ingredient_without_cost`. In all of them `cogs_minor` is NULL, never 0.
   * A real error (database failure) is NOT swallowed: it rolls the whole close back, because the
   * spec makes header, lines and stock one transaction ("a transaction that breaks leaves nothing").
   *
   * Threshold notifications are intentionally NOT raised here: this runs inside
   * the payment's own transaction, and raiseStockThresholdEvents must only ever
   * fire after a commit (see its doc comment) — wiring that through the
   * payment-close call chain is left for a follow-up pass.
   */
  async consumeForOrder(
    tx: any,
    params: { tenantId: string; orderId: string; locationId: string }
  ): Promise<void> {
    const { tenantId, orderId } = params;

    // The order row is the source of truth for location, business date and close time; the
    // caller's locationId is not trusted for anything (it only ever needed to match this row).
    const [order] = await tx
      .select({
        locationId: schema.orders.locationId,
        employeeId: schema.orders.employeeId,
        businessDate: schema.orders.businessDate,
        closedAt: schema.orders.closedAt,
      })
      .from(schema.orders)
      .where(and(eq(schema.orders.id, orderId), eq(schema.orders.tenantId, tenantId)));
    if (!order) return;
    const occurredAt: Date = order.closedAt ?? new Date();
    // shortcut: orders.business_date is nullable but the snapshot column is not; the UTC day of
    // the close is only a fallback for an order that never got one, upgrade if such orders exist.
    const businessDate: string = order.businessDate ?? occurredAt.toISOString().slice(0, 10);

    const items = await tx
      .select({
        id: schema.orderItems.id,
        productId: schema.orderItems.productId,
        productName: schema.orderItems.productName,
        quantity: schema.orderItems.quantity,
      })
      .from(schema.orderItems)
      .where(
        and(
          eq(schema.orderItems.orderId, orderId),
          // A voided line was never sold. Without this, an item void that closes the order
          // (closeOrderIfFullyPaid after voidItem) deducted the recipe of the very item it voided.
          sql`${schema.orderItems.status} <> 'voided'`
        )
      )
      .orderBy(asc(schema.orderItems.id));
    if (items.length === 0) return;

    // Shift (decision 12): the cash session of the payment that closed the bill, read here in the
    // same transaction so closeOrderIfFullyPaid keeps its signature. NULL = no session known.
    const [closingPayment] = await tx
      .select({ cashSessionId: schema.payments.cashSessionId })
      .from(schema.payments)
      .where(
        and(
          eq(schema.payments.tenantId, tenantId),
          eq(schema.payments.orderId, orderId),
          eq(schema.payments.status, 'captured')
        )
      )
      .orderBy(desc(schema.payments.capturedAt), desc(schema.payments.createdAt))
      .limit(1);
    const cashSessionId: string | null = closingPayment?.cashSessionId ?? null;

    // The location's default warehouse, else its only active one; never "the first one" (spec
    // 3.1, decision 13). Two or more active warehouses and no default is no_warehouse.
    const warehouses = await tx
      .select({ id: schema.warehouses.id, isDefault: schema.warehouses.isDefault })
      .from(schema.warehouses)
      .where(
        and(
          eq(schema.warehouses.tenantId, tenantId),
          eq(schema.warehouses.isActive, true),
          eq(schema.warehouses.locationId, order.locationId)
        )
      );
    const warehouseId: string | null =
      warehouses.find((w: { isDefault: boolean }) => w.isDefault)?.id ??
      (warehouses.length === 1 ? warehouses[0].id : null);

    const productIds = [...new Set<string>(items.map((i: any) => i.productId).filter(Boolean))];
    const recipeRows: any[] = productIds.length
      ? await tx
          .select({
            productId: schema.productIngredients.productId,
            inventoryProductId: schema.productIngredients.inventoryProductId,
            quantityPerUnit: schema.productIngredients.quantityPerUnit,
            recipeUnitId: schema.productIngredients.unitOfMeasureId,
            name: schema.inventoryProducts.name,
            defaultCostMinor: schema.inventoryProducts.defaultCostMinor,
            inventoryUnitId: schema.inventoryProducts.unitOfMeasureId,
          })
          .from(schema.productIngredients)
          .innerJoin(
            schema.inventoryProducts,
            and(
              eq(schema.inventoryProducts.id, schema.productIngredients.inventoryProductId),
              eq(schema.inventoryProducts.tenantId, tenantId)
            )
          )
          .where(
            and(
              eq(schema.productIngredients.tenantId, tenantId),
              inArray(schema.productIngredients.productId, productIds)
            )
          )
          .orderBy(asc(schema.productIngredients.displayOrder), asc(schema.productIngredients.id))
      : [];
    const unitIds = [
      ...new Set<string>(
        recipeRows.flatMap((r) => [r.recipeUnitId, r.inventoryUnitId]).filter(Boolean)
      ),
    ];
    const unitRows: UnitRow[] = unitIds.length
      ? await tx
          .select({
            id: schema.unitsOfMeasure.id,
            baseUnitId: schema.unitsOfMeasure.baseUnitId,
            conversionFactorToBase: schema.unitsOfMeasure.conversionFactorToBase,
          })
          .from(schema.unitsOfMeasure)
          .where(
            and(
              eq(schema.unitsOfMeasure.tenantId, tenantId),
              inArray(schema.unitsOfMeasure.id, unitIds)
            )
          )
      : [];
    const units = new Map(unitRows.map((u) => [u.id, u]));

    type SnapLine = {
      inventoryProductId: string;
      name: string;
      warehouseId: string | null;
      movementId: string | null;
      consumed: bigint;
      perUnit: string;
      recipeUnitId: string | null;
      factorScaled: bigint | null;
      unitCostMicro: bigint | null;
      basis: CostBasis;
      stockAfter: number | null;
      costMicro: bigint | null;
    };
    type Plan = { headerId: string; itemId: string; quantity: number; lines: SnapLine[] };
    const plans: Plan[] = [];
    const tasks: Array<{ plan: Plan; recipe: any; conv: any }> = [];
    const finals = new Map<string, { status: CostStatus; cogsMinor: bigint | null }>();

    for (const item of items) {
      // The claim: whoever inserts the header owns this item's stock and snapshot.
      const [claim] = await tx
        .insert(schema.orderItemCogs)
        .values({
          tenantId,
          locationId: order.locationId,
          orderId,
          orderItemId: item.id,
          kind: 'sale',
          productId: item.productId,
          productName: item.productName,
          quantitySold: item.quantity,
          businessDate,
          employeeId: order.employeeId,
          cashSessionId,
          costStatus: 'pending',
          cogsMinor: null,
          occurredAt,
        })
        .onConflictDoNothing({
          target: [schema.orderItemCogs.tenantId, schema.orderItemCogs.orderItemId],
          where: sql.raw(`kind = 'sale'`),
        })
        .returning({ id: schema.orderItemCogs.id });
      if (!claim) continue;

      const plan: Plan = {
        headerId: claim.id,
        itemId: item.id,
        quantity: item.quantity,
        lines: [],
      };
      plans.push(plan);
      // A zero quantity per unit consumes nothing, as before; it is not a recipe line.
      const recipe = recipeRows.filter(
        (r) => r.productId === item.productId && toScaled(r.quantityPerUnit) > 0n
      );
      if (!item.productId || recipe.length === 0) {
        finals.set(plan.headerId, { status: 'no_recipe', cogsMinor: null });
        continue;
      }
      if (!warehouseId) {
        finals.set(plan.headerId, { status: 'no_warehouse', cogsMinor: null });
        continue;
      }
      for (const r of recipe) {
        const conv = resolveUnitConversion(r.recipeUnitId, r.inventoryUnitId, units);
        if (!conv.ok) {
          // Never a silent 1:1 or a guessed quantity: nothing is deducted for this line.
          plan.lines.push({
            inventoryProductId: r.inventoryProductId,
            name: r.name,
            warehouseId,
            movementId: null,
            consumed: 0n,
            perUnit: r.quantityPerUnit,
            recipeUnitId: r.recipeUnitId,
            factorScaled: null,
            unitCostMicro: null,
            basis: 'unit_mismatch',
            stockAfter: null,
            costMicro: null,
          });
          continue;
        }
        tasks.push({ plan, recipe: r, conv });
      }
    }

    // Lock order: by ingredient, not by the order items came in, so two bills with the same
    // ingredients in a different order cannot deadlock on inventory_levels (spec 3.6).
    tasks.sort(
      (a, b) =>
        a.recipe.inventoryProductId.localeCompare(b.recipe.inventoryProductId) ||
        a.plan.itemId.localeCompare(b.plan.itemId)
    );
    for (const { plan, recipe, conv } of tasks) {
      const consumed = consumedScaled(toScaled(recipe.quantityPerUnit), conv, plan.quantity);
      const delta = -Number(consumed) / 1e6;
      const row = await this.applyLevelDeltaRow(tx, {
        tenantId,
        inventoryProductId: recipe.inventoryProductId,
        warehouseId: warehouseId!,
        delta,
        costMinor: recipe.defaultCostMinor,
      });
      const { basis, unitCostMicro } = pickUnitCost({
        inserted: row.inserted,
        averageMicro: row.averageCostMicro,
        stockAfter: row.quantityOnHand,
        defaultCostMinor: recipe.defaultCostMinor,
      });
      const movementId = crypto.randomUUID();
      await tx.insert(schema.inventoryMovements).values({
        id: movementId,
        tenantId,
        inventoryProductId: recipe.inventoryProductId,
        warehouseId: warehouseId!,
        type: 'sale_out',
        quantity: String(delta),
        // Rounded snapshot price, so SUM(quantity * unit_cost_minor) stays comparable.
        unitCostMinor: unitCostMicro === null ? 0 : Number(divRound(unitCostMicro, SCALE)),
        referenceType: 'order',
        referenceId: orderId,
        note: `Order item ${plan.itemId}`,
        occurredAt,
      });
      plan.lines.push({
        inventoryProductId: recipe.inventoryProductId,
        name: recipe.name,
        warehouseId,
        movementId,
        consumed,
        perUnit: recipe.quantityPerUnit,
        recipeUnitId: recipe.recipeUnitId,
        factorScaled:
          conv.mode === 'identity'
            ? SCALE
            : conv.mode === 'mul'
              ? conv.factorScaled
              : divRound(SCALE * SCALE, conv.factorScaled),
        unitCostMicro,
        basis,
        stockAfter: row.quantityOnHand,
        costMicro: unitCostMicro === null ? null : lineCostMicro(consumed, unitCostMicro),
      });
    }

    for (const plan of plans) {
      const final =
        finals.get(plan.headerId) ??
        summarize(plan.lines.map((l) => ({ basis: l.basis, costMicro: l.costMicro })));
      if (plan.lines.length > 0) {
        await tx.insert(schema.orderItemCogsLines).values(
          plan.lines.map((l) => ({
            tenantId,
            cogsId: plan.headerId,
            inventoryProductId: l.inventoryProductId,
            inventoryProductName: l.name,
            warehouseId: l.warehouseId,
            movementId: l.movementId,
            quantityConsumed: fromScaled(l.consumed),
            quantityPerUnit: l.perUnit,
            recipeUnitId: l.recipeUnitId,
            unitFactorToBase: l.factorScaled === null ? null : fromScaled(l.factorScaled),
            unitCostMicro: l.unitCostMicro,
            costBasis: l.basis,
            stockAfter: l.stockAfter === null ? null : String(l.stockAfter),
            costMicro: l.costMicro,
          }))
        );
      }
      await tx
        .update(schema.orderItemCogs)
        .set({ costStatus: final.status, cogsMinor: final.cogsMinor })
        .where(
          and(
            eq(schema.orderItemCogs.id, plan.headerId),
            eq(schema.orderItemCogs.tenantId, tenantId)
          )
        );
    }
  }

  /**
   * Reverses the COGS snapshot of a bill that was refunded IN FULL (spec 3.2, decision 4). The
   * reversal copies the original snapshot negated, never today's price. Whether the goods go back
   * on stock is the article's `refund_disposition`, read now and frozen into the reversal row.
   *
   * Only a refund that covers the whole bill is booked. A smaller one carries no item list, so it
   * books nothing here and the margin report counts it as a partial refund instead.
   *
   * Idempotent by claim: every original item gets one reversal keyed `full:<order item id>` and
   * the unique (tenant_id, reversal_key) index decides who wrote it. A replayed event or a second
   * refund document for the same bill finds every key taken and writes nothing.
   *
   * `sourceRef` (the fiscal document id) is only audit context; it is deliberately not part of
   * the key, or two documents for one bill would reverse it twice.
   */
  async reverseOrderCogs(args: {
    tenantId: string;
    orderId: string;
    refundTotalMinor: number;
    sourceRef: string;
  }): Promise<{
    result:
      'reversed' | 'already_reversed' | 'partial_not_booked' | 'order_not_closed' | 'no_snapshot';
    reversedItems: number;
    restockedLines: number;
  }> {
    const { tenantId, orderId, refundTotalMinor, sourceRef } = args;
    const none = (result: 'partial_not_booked' | 'order_not_closed' | 'no_snapshot') => ({
      result,
      reversedItems: 0,
      restockedLines: 0,
    });

    return this.db.transaction(async (tx: any) => {
      const [order] = await tx
        .select({
          locationId: schema.orders.locationId,
          status: schema.orders.status,
          totalMinor: schema.orders.totalMinor,
        })
        .from(schema.orders)
        .where(and(eq(schema.orders.id, orderId), eq(schema.orders.tenantId, tenantId)))
        .limit(1);
      if (!order || order.status !== 'closed') return none('order_not_closed');
      if (!(order.totalMinor > 0 && refundTotalMinor >= order.totalMinor)) {
        return none('partial_not_booked');
      }

      const headers: any[] = await tx
        .select()
        .from(schema.orderItemCogs)
        .where(
          and(
            eq(schema.orderItemCogs.tenantId, tenantId),
            eq(schema.orderItemCogs.orderId, orderId),
            eq(schema.orderItemCogs.kind, 'sale')
          )
        )
        .orderBy(asc(schema.orderItemCogs.orderItemId));
      if (headers.length === 0) return none('no_snapshot');

      const productIds = [...new Set<string>(headers.map((h) => h.productId).filter(Boolean))];
      const dispositions = new Map<string, string>();
      if (productIds.length > 0) {
        const rows: any[] = await tx
          .select({ id: schema.products.id, d: schema.products.refundDisposition })
          .from(schema.products)
          .where(
            and(eq(schema.products.tenantId, tenantId), inArray(schema.products.id, productIds))
          );
        for (const r of rows) dispositions.set(r.id, r.d);
      }

      const now = new Date();
      const claimed: Array<{ reversalId: string; header: any; disposition: string }> = [];
      for (const h of headers) {
        // A deleted product has no flag any more; written_off is the safe default for food.
        const disposition = (h.productId && dispositions.get(h.productId)) || 'written_off';
        const [rev] = await tx
          .insert(schema.orderItemCogs)
          .values({
            tenantId,
            locationId: h.locationId,
            orderId,
            orderItemId: h.orderItemId,
            kind: 'reversal',
            reversesId: h.id,
            reversalKey: `full:${h.orderItemId}`,
            disposition,
            productId: h.productId,
            productName: h.productName,
            quantitySold: -h.quantitySold,
            businessDate: h.businessDate,
            employeeId: h.employeeId,
            cashSessionId: h.cashSessionId,
            costStatus: h.costStatus,
            cogsMinor: h.cogsMinor === null ? null : -BigInt(h.cogsMinor),
            occurredAt: now,
          })
          .onConflictDoNothing({
            target: [schema.orderItemCogs.tenantId, schema.orderItemCogs.reversalKey],
            where: sql.raw('reversal_key IS NOT NULL'),
          })
          .returning({ id: schema.orderItemCogs.id });
        if (rev) claimed.push({ reversalId: rev.id, header: h, disposition });
      }
      if (claimed.length === 0)
        return { result: 'already_reversed' as const, reversedItems: 0, restockedLines: 0 };

      const lines: any[] = await tx
        .select()
        .from(schema.orderItemCogsLines)
        .where(
          and(
            eq(schema.orderItemCogsLines.tenantId, tenantId),
            inArray(
              schema.orderItemCogsLines.cogsId,
              claimed.map((c) => c.header.id)
            )
          )
        );

      // Restock: only lines that actually deducted stock (a movement exists), at the SNAPSHOT
      // price. Sorted by ingredient so two refunds cannot deadlock on inventory_levels.
      const restock = claimed
        .filter((c) => c.disposition === 'restocked')
        .flatMap((c) =>
          lines
            .filter(
              (l) =>
                l.cogsId === c.header.id &&
                l.movementId &&
                l.inventoryProductId &&
                l.warehouseId &&
                Number(l.quantityConsumed) > 0
            )
            .map((l) => ({ c, l }))
        )
        .sort(
          (a, b) =>
            a.l.inventoryProductId.localeCompare(b.l.inventoryProductId) ||
            a.l.id.localeCompare(b.l.id)
        );
      const returnMovement = new Map<string, string>();
      for (const { c, l } of restock) {
        const delta = Number(l.quantityConsumed);
        const unitCostMinor =
          l.unitCostMicro === null ? undefined : Number(divRound(BigInt(l.unitCostMicro), SCALE));
        await this.applyLevelDeltaRow(tx, {
          tenantId,
          inventoryProductId: l.inventoryProductId,
          warehouseId: l.warehouseId,
          delta,
          costMinor: unitCostMinor,
        });
        const movementId = crypto.randomUUID();
        await tx.insert(schema.inventoryMovements).values({
          id: movementId,
          tenantId,
          inventoryProductId: l.inventoryProductId,
          warehouseId: l.warehouseId,
          type: 'return_in',
          quantity: String(delta),
          unitCostMinor: unitCostMinor ?? 0,
          referenceType: 'order',
          referenceId: orderId,
          note: `Storno računa, stavka ${c.header.orderItemId}`,
          occurredAt: now,
        });
        returnMovement.set(l.id, movementId);
      }

      const reversalLines = claimed.flatMap((c) =>
        lines
          .filter((l) => l.cogsId === c.header.id)
          .map((l) => ({
            tenantId,
            cogsId: c.reversalId,
            inventoryProductId: l.inventoryProductId,
            inventoryProductName: l.inventoryProductName,
            warehouseId: l.warehouseId,
            movementId: returnMovement.get(l.id) ?? null,
            quantityConsumed: String(-Number(l.quantityConsumed)),
            quantityPerUnit: l.quantityPerUnit,
            recipeUnitId: l.recipeUnitId,
            unitFactorToBase: l.unitFactorToBase,
            unitCostMicro: l.unitCostMicro,
            costBasis: l.costBasis,
            stockAfter: null,
            costMicro: l.costMicro === null ? null : -BigInt(l.costMicro),
          }))
      );
      if (reversalLines.length > 0) {
        await tx.insert(schema.orderItemCogsLines).values(reversalLines);
      }

      await tx.insert(schema.auditLogs).values({
        tenantId,
        actorType: 'system',
        action: 'cogs.reversed',
        resourceType: 'order',
        resourceId: orderId,
        locationId: order.locationId,
        metadata: {
          sourceRef,
          reversedItems: claimed.length,
          restockedLines: restock.length,
        },
      });
      return {
        result: 'reversed' as const,
        reversedItems: claimed.length,
        restockedLines: restock.length,
      };
    });
  }

  async recordWastage(data: {
    tenantId: string;
    inventoryProductId: string;
    warehouseId: string;
    quantityWasted: number;
    reason: string;
  }) {
    const result = await this.db.transaction(async (tx: any) => {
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
      await this.ensureWarehouse(tx, data.warehouseId, data.tenantId);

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

      const newQuantity = await this.applyLevelDelta(tx, {
        tenantId: data.tenantId,
        inventoryProductId: data.inventoryProductId,
        warehouseId: data.warehouseId,
        delta: -data.quantityWasted,
        costMinor: product.defaultCostMinor,
      });

      return { row, newQuantity, reorderLevel: this.num(product.reorderLevel) };
    });

    await this.raiseStockThresholdEvents({
      tenantId: data.tenantId,
      inventoryProductId: data.inventoryProductId,
      warehouseId: data.warehouseId,
      delta: -data.quantityWasted,
      newQuantity: result.newQuantity,
      reorderLevel: result.reorderLevel,
    });

    return result.row;
  }

  async recordTransfer(data: {
    tenantId: string;
    inventoryProductId: string;
    quantity: number;
    fromWarehouseId: string;
    toWarehouseId: string;
  }) {
    const result = await this.db.transaction(async (tx: any) => {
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

      await this.ensureWarehouse(tx, data.fromWarehouseId, data.tenantId);
      await this.ensureWarehouse(tx, data.toWarehouseId, data.tenantId);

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

      const fromQuantity = await this.applyLevelDelta(tx, {
        tenantId: data.tenantId,
        inventoryProductId: data.inventoryProductId,
        warehouseId: data.fromWarehouseId,
        delta: -Math.abs(data.quantity),
        costMinor: product.defaultCostMinor,
      });
      const toQuantity = await this.applyLevelDelta(tx, {
        tenantId: data.tenantId,
        inventoryProductId: data.inventoryProductId,
        warehouseId: data.toWarehouseId,
        delta: Math.abs(data.quantity),
        costMinor: product.defaultCostMinor,
      });

      return { rows, fromQuantity, toQuantity, reorderLevel: this.num(product.reorderLevel) };
    });

    await this.raiseStockThresholdEvents({
      tenantId: data.tenantId,
      inventoryProductId: data.inventoryProductId,
      warehouseId: data.fromWarehouseId,
      delta: -Math.abs(data.quantity),
      newQuantity: result.fromQuantity,
      reorderLevel: result.reorderLevel,
    });
    await this.raiseStockThresholdEvents({
      tenantId: data.tenantId,
      inventoryProductId: data.inventoryProductId,
      warehouseId: data.toWarehouseId,
      delta: Math.abs(data.quantity),
      newQuantity: result.toQuantity,
      reorderLevel: result.reorderLevel,
    });

    return result.rows;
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
    const tenantId = data.tenantId;

    // productIngredients' unique index — and therefore this upsert's conflict
    // target — is (productId, inventoryProductId) with NO tenant column in it.
    // Without the two checks below, a caller could name ANOTHER tenant's
    // productId + inventoryProductId and have onConflictDoUpdate silently
    // rewrite that tenant's recipe quantity. Both ends of every pair must be
    // proven to belong to the caller's tenant BEFORE the first write.
    const [product] = await this.db
      .select()
      .from(schema.products)
      .where(and(eq(schema.products.id, data.productId), eq(schema.products.tenantId, tenantId)));
    if (!product) {
      throw new NotFoundException('Product not found');
    }

    for (const ingredient of data.ingredients) {
      const [inventoryProduct] = await this.db
        .select()
        .from(schema.inventoryProducts)
        .where(
          and(
            eq(schema.inventoryProducts.id, ingredient.ingredientId),
            eq(schema.inventoryProducts.tenantId, tenantId)
          )
        );
      if (!inventoryProduct) {
        throw new NotFoundException('Inventory product not found');
      }
    }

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
          target: [
            schema.productIngredients.productId,
            schema.productIngredients.inventoryProductId,
          ],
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
    if (data.supplierId) await this.ensureSupplier(this.db, data.supplierId, data.tenantId);
    if (data.warehouseId) await this.ensureWarehouse(this.db, data.warehouseId, data.tenantId);
    for (const productId of new Set(data.lines.map((l) => l.inventoryProductId))) {
      await this.ensureInventoryProduct(this.db, productId, data.tenantId);
    }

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

  async getPurchaseOrder(id: string, tenantId: string) {
    const where = and(
      eq(schema.purchaseOrders.id, id),
      eq(schema.purchaseOrders.tenantId, tenantId)
    );
    const [order] = await this.db.select().from(schema.purchaseOrders).where(where);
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
      params?.supplierId ? eq(schema.purchaseOrders.supplierId, params.supplierId) : undefined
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
      expectedDeliveryDate?: Date | string;
      note?: string;
    }
  ) {
    if (data.supplierId) await this.ensureSupplier(this.db, data.supplierId, tenantId);
    if (data.warehouseId) await this.ensureWarehouse(this.db, data.warehouseId, tenantId);

    // Status is never writable here (submit / receive / cancel own the transitions), and
    // only a draft is editable — the status predicate in the UPDATE is the guard.
    const [order] = await this.db
      .update(schema.purchaseOrders)
      .set({
        ...this.pick(data, ['supplierId', 'warehouseId', 'note']),
        expectedDeliveryDate:
          data.expectedDeliveryDate !== undefined ? new Date(data.expectedDeliveryDate) : undefined,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.purchaseOrders.id, id),
          eq(schema.purchaseOrders.tenantId, tenantId),
          eq(schema.purchaseOrders.status, 'draft')
        )
      )
      .returning();
    if (!order) {
      await this.throwPurchaseOrderNotDraft(id, tenantId, 'edited');
    }
    return order;
  }

  /** Called when a draft-only claim matched no row: 404 if the order is not this
   *  tenant's, otherwise 409 naming the status that blocked it. */
  private async throwPurchaseOrderNotDraft(
    id: string,
    tenantId: string,
    action: string
  ): Promise<never> {
    const [existing] = await this.db
      .select({ status: schema.purchaseOrders.status })
      .from(schema.purchaseOrders)
      .where(and(eq(schema.purchaseOrders.id, id), eq(schema.purchaseOrders.tenantId, tenantId)));
    if (!existing) throw new NotFoundException('Purchase order not found');
    throw new ConflictException(
      `Purchase order cannot be ${action} in status '${existing.status}' (only a draft)`
    );
  }

  async deletePurchaseOrder(id: string, tenantId: string) {
    const where = and(
      eq(schema.purchaseOrders.id, id),
      eq(schema.purchaseOrders.tenantId, tenantId)
    );
    const [order] = await this.db.delete(schema.purchaseOrders).where(where).returning();
    if (!order) {
      throw new NotFoundException('Purchase order not found');
    }
    return order;
  }

  async submitPurchaseOrder(id: string, tenantId: string) {
    // Claim draft -> submitted in the UPDATE itself. Without the status predicate a
    // received or cancelled order could be re-submitted and then received again.
    const [order] = await this.db
      .update(schema.purchaseOrders)
      .set({ status: 'submitted', orderedAt: new Date() })
      .where(
        and(
          eq(schema.purchaseOrders.id, id),
          eq(schema.purchaseOrders.tenantId, tenantId),
          eq(schema.purchaseOrders.status, 'draft')
        )
      )
      .returning();
    if (!order) {
      await this.throwPurchaseOrderNotDraft(id, tenantId, 'submitted');
    }

    await this.raiseProcurementEvent({
      tenantId,
      eventType: 'procurement.po_awaiting_receipt',
      dedupKey: `procurement.po_awaiting_receipt:${id}`,
      locationId: order.locationId ?? undefined,
      title: `Narudžbenica #${order.orderNumber} čeka prijem`,
      body: `Narudžbenica #${order.orderNumber} je poslata dobavljaču i čeka prijem robe.`,
      payload: {
        purchaseOrderId: id,
        orderNumber: order.orderNumber,
        supplierId: order.supplierId,
        warehouseId: order.warehouseId,
        expectedDeliveryDate: order.expectedDeliveryDate ?? null,
      },
    });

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
    const result = await this.db.transaction(async (tx: any) => {
      const [order] = await tx
        .select()
        .from(schema.purchaseOrders)
        .where(
          and(
            eq(schema.purchaseOrders.id, id),
            eq(schema.purchaseOrders.tenantId, tenantId),
            // 'confirmed' exists in the enum but no code path ever sets it, so it is
            // not receivable here. The row lock makes a concurrent receipt wait and
            // re-evaluate this predicate and the line quantities after the first commits.
            inArray(schema.purchaseOrders.status, ['submitted', 'partially_received'])
          )
        )
        .for('update');
      if (!order) {
        const [existing] = await tx
          .select({ status: schema.purchaseOrders.status })
          .from(schema.purchaseOrders)
          .where(
            and(eq(schema.purchaseOrders.id, id), eq(schema.purchaseOrders.tenantId, tenantId))
          );
        if (!existing) throw new NotFoundException('Purchase order not found');
        throw new ConflictException(
          `Purchase order cannot be received in status '${existing.status}' (only submitted or partially received)`
        );
      }
      await this.ensureWarehouse(tx, data.warehouseId, tenantId);

      const lines = await tx
        .select()
        .from(schema.purchaseOrderLines)
        .where(eq(schema.purchaseOrderLines.purchaseOrderId, id));

      const movementRows: (typeof schema.inventoryMovements.$inferInsert)[] = [];
      const levelDeltas: { inventoryProductId: string; quantity: number; unitCostMinor: number }[] =
        [];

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
      const stockAlerts: Array<{
        inventoryProductId: string;
        warehouseId: string;
        delta: number;
        newQuantity: number;
        reorderLevel: number;
      }> = [];
      for (const d of levelDeltas) {
        const newQuantity = await this.applyLevelDelta(tx, {
          tenantId,
          inventoryProductId: d.inventoryProductId,
          warehouseId: data.warehouseId,
          delta: d.quantity,
          costMinor: d.unitCostMinor,
        });
        const reorderLevel = await this.getReorderLevel(tx, tenantId, d.inventoryProductId);
        stockAlerts.push({
          inventoryProductId: d.inventoryProductId,
          warehouseId: data.warehouseId,
          delta: d.quantity,
          newQuantity,
          reorderLevel,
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

      return {
        updatedOrder,
        stockAlerts,
        fullyReceived,
        lineCount: updatedLines.length,
        receivedLineCount: updatedLines.filter(
          (line: typeof schema.purchaseOrderLines.$inferSelect) =>
            this.num(line.receivedQuantity) >= this.num(line.quantity)
        ).length,
      };
    });

    for (const alert of result.stockAlerts) {
      await this.raiseStockThresholdEvents({ tenantId, ...alert });
    }

    await this.raisePurchaseOrderReceiptEvents(id, tenantId, result);

    return result.updatedOrder;
  }

  /**
   * `procurement` producer half that belongs to receivePurchaseOrder — split
   * out only for readability. Called AFTER receivePurchaseOrder's
   * db.transaction() has committed (see raiseProcurementEvent's doc comment).
   *
   * `fullyReceived` is reused verbatim from the transaction (it is the exact
   * same value that decided `status: 'received' | 'partially_received'`), so
   * the notification can never disagree with the order's persisted status.
   *
   * Full receipt is BOTH a new informational event (`receipt_completed`) and
   * the recovery of the two conditions it clears — the order is no longer
   * awaiting receipt, and no longer only partially received — so both are
   * re-fired with `recovered: true` on their ORIGINAL dedupKeys, which is what
   * pairs them back to the alerts raised by submitPurchaseOrder / an earlier
   * partial receipt (§28). A recovery firing for a condition that was never
   * raised is harmless: the rule engine returns 'nothing active to recover'
   * and suppresses it.
   */
  private async raisePurchaseOrderReceiptEvents(
    id: string,
    tenantId: string,
    result: {
      updatedOrder: typeof schema.purchaseOrders.$inferSelect;
      fullyReceived: boolean;
      lineCount: number;
      receivedLineCount: number;
    }
  ) {
    const { updatedOrder, fullyReceived, lineCount, receivedLineCount } = result;
    const locationId = updatedOrder?.locationId ?? undefined;
    const orderNumber = updatedOrder?.orderNumber;
    const payload = {
      purchaseOrderId: id,
      orderNumber,
      supplierId: updatedOrder?.supplierId,
      warehouseId: updatedOrder?.warehouseId,
      status: updatedOrder?.status,
      lineCount,
      receivedLineCount,
    };

    if (!fullyReceived) {
      await this.raiseProcurementEvent({
        tenantId,
        eventType: 'procurement.partial_receipt',
        dedupKey: `procurement.partial_receipt:${id}`,
        locationId,
        title: `Delimičan prijem — narudžbenica #${orderNumber}`,
        body: `Primljeno ${receivedLineCount} od ${lineCount} stavki narudžbenice #${orderNumber}.`,
        payload,
      });
      return;
    }

    await this.raiseProcurementEvent({
      tenantId,
      eventType: 'procurement.receipt_completed',
      dedupKey: `procurement.receipt_completed:${id}`,
      locationId,
      title: `Prijem završen — narudžbenica #${orderNumber}`,
      body: `Sve stavke narudžbenice #${orderNumber} su primljene.`,
      payload,
    });

    await this.raiseProcurementEvent({
      tenantId,
      eventType: 'procurement.po_awaiting_receipt',
      dedupKey: `procurement.po_awaiting_receipt:${id}`,
      locationId,
      title: `Narudžbenica #${orderNumber} više ne čeka prijem`,
      recovered: true,
      payload,
    });

    await this.raiseProcurementEvent({
      tenantId,
      eventType: 'procurement.partial_receipt',
      dedupKey: `procurement.partial_receipt:${id}`,
      locationId,
      title: `Narudžbenica #${orderNumber} više nije delimično primljena`,
      recovered: true,
      payload,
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
    totalMinor: number;
  }) {
    await this.ensureWarehouse(this.db, data.warehouseId, data.tenantId);
    if (data.supplierId) await this.ensureSupplier(this.db, data.supplierId, data.tenantId);
    if (data.purchaseOrderId) {
      const [po] = await this.db
        .select({ id: schema.purchaseOrders.id })
        .from(schema.purchaseOrders)
        .where(
          and(
            eq(schema.purchaseOrders.id, data.purchaseOrderId),
            eq(schema.purchaseOrders.tenantId, data.tenantId)
          )
        );
      if (!po) throw new NotFoundException('Purchase order not found');
    }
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
        // Always a draft: postStockReceipt is the only way to 'posted'.
        status: 'draft',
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

  async createStockCount(data: { tenantId: string; warehouseId: string; note?: string }) {
    await this.ensureWarehouse(this.db, data.warehouseId, data.tenantId);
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

  async getStockCount(id: string, tenantId: string) {
    const where = and(eq(schema.stockCounts.id, id), eq(schema.stockCounts.tenantId, tenantId));
    const [row] = await this.db.select().from(schema.stockCounts).where(where);
    if (!row) {
      throw new NotFoundException('Stock count not found');
    }
    return row;
  }

  /** Count header plus its lines, each with the product's name/sku for display. */
  async getStockCountWithLines(id: string, tenantId: string) {
    const count = await this.getStockCount(id, tenantId); // tenant-scoped, 404 otherwise
    const lines = await this.db
      .select()
      .from(schema.stockCountLines)
      .where(eq(schema.stockCountLines.stockCountId, id));
    if (lines.length === 0) return { ...count, lines: [] };

    // The products are tenant-filtered too: a line must never surface a product from another
    // tenant even if one was somehow linked (the lines table carries no tenant column).
    const products = await this.db
      .select({
        id: schema.inventoryProducts.id,
        name: schema.inventoryProducts.name,
        sku: schema.inventoryProducts.sku,
      })
      .from(schema.inventoryProducts)
      .where(
        and(
          eq(schema.inventoryProducts.tenantId, tenantId),
          inArray(
            schema.inventoryProducts.id,
            lines.map((l: any) => l.inventoryProductId)
          )
        )
      );
    const byId = new Map<string, { name: string; sku: string | null }>(
      products.map((p: any) => [p.id, p])
    );
    return {
      ...count,
      lines: lines
        .filter((l: any) => byId.has(l.inventoryProductId))
        .map((l: any) => ({
          id: l.id,
          inventoryProductId: l.inventoryProductId,
          name: byId.get(l.inventoryProductId)!.name,
          sku: byId.get(l.inventoryProductId)!.sku ?? null,
          systemQuantity: l.systemQuantity,
          countedQuantity: l.countedQuantity,
          variance: l.variance,
          note: l.note ?? null,
        }))
        .sort((a: any, b: any) => a.name.localeCompare(b.name)),
    };
  }

  /** draft -> in_progress. The UPDATE is the guard, so two starts cannot both win. */
  async startStockCount(id: string, tenantId: string) {
    const where = and(
      eq(schema.stockCounts.id, id),
      eq(schema.stockCounts.tenantId, tenantId),
      eq(schema.stockCounts.status, 'draft')
    );
    const [row] = await this.db
      .update(schema.stockCounts)
      .set({ status: 'in_progress', countedAt: new Date() })
      .where(where)
      .returning();
    if (!row) {
      throw new NotFoundException('Stock count not found or cannot be started');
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
      params?.warehouseId ? eq(schema.stockCounts.warehouseId, params.warehouseId) : undefined,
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
      note?: string;
    }
  ) {
    return this.db.transaction(async (tx: any) => {
      // Lock the count so complete/post cannot slip in between the status check and the write.
      // stockCountLines has no tenantId column of its own: the parent's tenant filter is what
      // scopes the line.
      const [count] = await tx
        .select()
        .from(schema.stockCounts)
        .where(
          and(eq(schema.stockCounts.id, stockCountId), eq(schema.stockCounts.tenantId, tenantId))
        )
        .for('update');
      if (!count) {
        throw new NotFoundException('Stock count not found');
      }
      if (count.status !== 'in_progress') {
        throw new ConflictException('Stock count is not in progress');
      }
      await this.ensureInventoryProduct(tx, data.inventoryProductId, tenantId);

      // The book quantity comes from the stock levels of THIS count's warehouse, never from the
      // client: a caller-supplied figure would let a counter pick the variance that gets posted
      // as a stock correction. No level row yet means nothing on hand.
      const [level] = await tx
        .select({ quantityOnHand: schema.inventoryLevels.quantityOnHand })
        .from(schema.inventoryLevels)
        .where(
          and(
            eq(schema.inventoryLevels.tenantId, tenantId),
            eq(schema.inventoryLevels.warehouseId, count.warehouseId),
            eq(schema.inventoryLevels.inventoryProductId, data.inventoryProductId)
          )
        );
      const systemQuantity = this.num(level?.quantityOnHand ?? 0);
      const variance = data.countedQuantity - systemQuantity;

      const [row] = await tx
        .insert(schema.stockCountLines)
        .values({
          id: lineId,
          stockCountId,
          inventoryProductId: data.inventoryProductId,
          systemQuantity: String(systemQuantity),
          countedQuantity: String(data.countedQuantity),
          variance: String(variance),
          note: data.note,
        })
        .onConflictDoUpdate({
          target: [schema.stockCountLines.stockCountId, schema.stockCountLines.inventoryProductId],
          // Re-counting refreshes the book figure too, so counted and system are read at the
          // same moment and the variance stays meaningful.
          set: {
            systemQuantity: String(systemQuantity),
            countedQuantity: String(data.countedQuantity),
            variance: String(variance),
            ...(data.note !== undefined ? { note: data.note } : {}),
            updatedAt: new Date(),
          },
        })
        .returning();
      return row;
    });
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
    const result = await this.db.transaction(async (tx: any) => {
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
      const stockAlerts: Array<{
        inventoryProductId: string;
        warehouseId: string;
        delta: number;
        newQuantity: number;
        reorderLevel: number;
      }> = [];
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

        const newQuantity = await this.applyLevelDelta(tx, {
          tenantId,
          inventoryProductId: line.inventoryProductId,
          warehouseId: row.warehouseId,
          delta: variance,
        });
        const reorderLevel = await this.getReorderLevel(tx, tenantId, line.inventoryProductId);
        stockAlerts.push({
          inventoryProductId: line.inventoryProductId,
          warehouseId: row.warehouseId,
          delta: variance,
          newQuantity,
          reorderLevel,
        });
      }

      if (movementRows.length > 0) {
        await tx.insert(schema.inventoryMovements).values(movementRows);
      }

      return { row, stockAlerts };
    });

    for (const alert of result.stockAlerts) {
      await this.raiseStockThresholdEvents({ tenantId, ...alert });
    }

    return result.row;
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
      .leftJoin(
        schema.inventoryLevels,
        eq(schema.inventoryProducts.id, schema.inventoryLevels.inventoryProductId)
      )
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

  // -------------------------------------------------------------------------
  // Stock Levels (Lager dashboard) — unlike getReorderReport, this returns
  // EVERY product (including ones with healthy stock), aggregated across
  // warehouses unless a specific warehouseId is given. The admin-web Lager
  // screen (spec UGOSTITELJSKI_POS_PHASE_4 §23) needs the full picture — total
  // active items, items below minimum, at zero, negative — which the
  // pre-filtered reorder report can't provide.
  // -------------------------------------------------------------------------

  async getStockLevels(
    tenantId: string,
    params?: { warehouseId?: string; category?: string; activeOnly?: boolean }
  ) {
    const where = and(
      eq(schema.inventoryProducts.tenantId, tenantId),
      params?.category ? eq(schema.inventoryProducts.category, params.category) : undefined,
      params?.activeOnly === false ? undefined : eq(schema.inventoryProducts.isActive, true),
      params?.warehouseId ? eq(schema.inventoryLevels.warehouseId, params.warehouseId) : undefined
    );

    const results = await this.db
      .select({
        inventoryProductId: schema.inventoryProducts.id,
        name: schema.inventoryProducts.name,
        sku: schema.inventoryProducts.sku,
        barcode: schema.inventoryProducts.barcode,
        category: schema.inventoryProducts.category,
        unitOfMeasureId: schema.inventoryProducts.unitOfMeasureId,
        isActive: schema.inventoryProducts.isActive,
        reorderLevel: schema.inventoryProducts.reorderLevel,
        // COALESCE handles products with no inventoryLevels row yet (never
        // received an opening balance) -- those must read as 0, not NULL.
        onHand: sql<string>`COALESCE(SUM(${schema.inventoryLevels.quantityOnHand}), 0)`,
        averageCostMinor: sql<string | null>`
          CASE WHEN COALESCE(SUM(${schema.inventoryLevels.quantityOnHand}), 0) > 0
            THEN SUM(${schema.inventoryLevels.quantityOnHand} * COALESCE(${schema.inventoryLevels.averageCostMinor}, 0)) / SUM(${schema.inventoryLevels.quantityOnHand})
            ELSE NULL END`,
      })
      .from(schema.inventoryProducts)
      .leftJoin(
        schema.inventoryLevels,
        eq(schema.inventoryProducts.id, schema.inventoryLevels.inventoryProductId)
      )
      .where(where)
      .groupBy(
        schema.inventoryProducts.id,
        schema.inventoryProducts.name,
        schema.inventoryProducts.sku,
        schema.inventoryProducts.barcode,
        schema.inventoryProducts.category,
        schema.inventoryProducts.unitOfMeasureId,
        schema.inventoryProducts.isActive,
        schema.inventoryProducts.reorderLevel
      )
      .orderBy(asc(schema.inventoryProducts.name));

    return results;
  }
}
