import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { hasPgErrorCode } from '../../src/common/errors';
import { InventoryService } from '../../src/modules/inventory/inventory.service';
import { closeOrderIfFullyPaid } from '../../src/modules/orders/close-order';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Default warehouse per location (migration 0059). Real SQL on purpose: the backfill, the partial
 * unique index and the resolver's choice between warehouses are only evaluated by an engine.
 */
describe('Default warehouse (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let inventory: InventoryService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    inventory = new InventoryService(db as any, undefined as any);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function tenantWithLocations(locations = 1) {
    const suffix = `wd-${crypto.randomUUID()}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: suffix })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant!.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const locs: string[] = [];
    for (let i = 0; i < locations; i++) {
      const [l] = await db
        .insert(schema.locations)
        .values({
          tenantId: tenant!.id,
          legalEntityId: le!.id,
          name: `L${i} ${suffix}`,
          code: `${suffix}-${i}`,
        })
        .returning();
      locs.push(l!.id);
    }
    const wh = async (locationId: string | null, over: Record<string, unknown> = {}) =>
      (
        await db
          .insert(schema.warehouses)
          .values({
            tenantId: tenant!.id,
            locationId,
            name: 'W',
            code: `w-${crypto.randomUUID()}`,
            ...over,
          } as any)
          .returning()
      )[0]!;
    return { tenantId: tenant!.id as string, locs, wh, suffix };
  }

  const isDefault = async (id: string) =>
    (
      await db
        .select({ d: schema.warehouses.isDefault })
        .from(schema.warehouses)
        .where(eq(schema.warehouses.id, id))
    )[0]!.d;

  describe('0059 backfill', () => {
    // The migration's own statement, read from the file so the test cannot drift from it.
    const backfill = readFileSync(
      join(__dirname, '..', '..', 'src', 'database', 'migrations', '0059_warehouse_default.sql'),
      'utf8'
    )
      .split('--> statement-breakpoint')[2]!
      .trim();

    it('makes the only active warehouse of a location its default and guesses nothing else', async () => {
      const t = await tenantWithLocations(3);
      const lone = await t.wh(t.locs[0]!);
      const twoA = await t.wh(t.locs[1]!);
      const twoB = await t.wh(t.locs[1]!);
      const activePlusInactive = await t.wh(t.locs[2]!);
      await t.wh(t.locs[2]!, { isActive: false });
      const noLocation = await t.wh(null);

      await db.execute(sql.raw(backfill));

      expect(await isDefault(lone.id)).toBe(true);
      expect(await isDefault(twoA.id)).toBe(false);
      expect(await isDefault(twoB.id)).toBe(false);
      expect(await isDefault(activePlusInactive.id)).toBe(true);
      expect(await isDefault(noLocation.id)).toBe(false);

      // Re-apply changes nothing.
      await db.execute(sql.raw(backfill));
      expect(await isDefault(lone.id)).toBe(true);
      expect(await isDefault(twoA.id)).toBe(false);
    });
  });

  it('backfill leaves a location that already has a default alone instead of violating the index', async () => {
    const t = await tenantWithLocations(1);
    const staleDefault = await t.wh(t.locs[0]!, { isDefault: true, isActive: false });
    const active = await t.wh(t.locs[0]!);
    const backfill = readFileSync(
      join(__dirname, '..', '..', 'src', 'database', 'migrations', '0059_warehouse_default.sql'),
      'utf8'
    )
      .split('--> statement-breakpoint')[2]!
      .trim();

    await db.execute(sql.raw(backfill));

    expect(await isDefault(staleDefault.id)).toBe(true);
    expect(await isDefault(active.id)).toBe(false);
  });

  it('allows one default per location and refuses a second', async () => {
    const t = await tenantWithLocations(2);
    await t.wh(t.locs[0]!, { isDefault: true });
    await t.wh(t.locs[1]!, { isDefault: true });
    const err = await t.wh(t.locs[0]!, { isDefault: true }).catch((e: unknown) => e);
    expect(hasPgErrorCode(err, '23505')).toBe(true);
  });

  describe('setDefaultWarehouse', () => {
    it('moves the default within the location and leaves other locations alone', async () => {
      const t = await tenantWithLocations(2);
      const a = await t.wh(t.locs[0]!, { isDefault: true });
      const b = await t.wh(t.locs[0]!);
      const other = await t.wh(t.locs[1]!, { isDefault: true });

      const row = await inventory.setDefaultWarehouse(b.id, t.tenantId);

      expect(row.isDefault).toBe(true);
      expect(await isDefault(a.id)).toBe(false);
      expect(await isDefault(b.id)).toBe(true);
      expect(await isDefault(other.id)).toBe(true);
    });

    it("never touches another tenant's warehouse", async () => {
      const mine = await tenantWithLocations();
      const theirs = await tenantWithLocations();
      const foreign = await theirs.wh(theirs.locs[0]!);
      const foreignDefault = await theirs.wh(theirs.locs[0]!, { isDefault: true });

      await expect(inventory.setDefaultWarehouse(foreign.id, mine.tenantId)).rejects.toMatchObject({
        status: 404,
      });
      expect(await isDefault(foreign.id)).toBe(false);
      expect(await isDefault(foreignDefault.id)).toBe(true);
    });

    it('refuses an inactive or location-less warehouse and keeps the current default', async () => {
      const t = await tenantWithLocations();
      const current = await t.wh(t.locs[0]!, { isDefault: true });
      const inactive = await t.wh(t.locs[0]!, { isActive: false });
      const nowhere = await t.wh(null);

      await expect(inventory.setDefaultWarehouse(inactive.id, t.tenantId)).rejects.toMatchObject({
        status: 400,
      });
      await expect(inventory.setDefaultWarehouse(nowhere.id, t.tenantId)).rejects.toMatchObject({
        status: 400,
      });
      expect(await isDefault(current.id)).toBe(true);
    });

    it('a warehouse that is deactivated or moved stops being the default', async () => {
      const t = await tenantWithLocations(2);
      const a = await t.wh(t.locs[0]!, { isDefault: true });
      await inventory.updateWarehouse(a.id, t.tenantId, { isActive: false });
      expect(await isDefault(a.id)).toBe(false);

      const b = await t.wh(t.locs[0]!, { isDefault: true });
      await inventory.updateWarehouse(b.id, t.tenantId, { name: 'Novo ime' });
      expect(await isDefault(b.id)).toBe(true);
      await inventory.updateWarehouse(b.id, t.tenantId, { locationId: t.locs[1]! });
      expect(await isDefault(b.id)).toBe(false);
    });
  });

  describe('resolver in consumeForOrder', () => {
    async function sale(t: Awaited<ReturnType<typeof tenantWithLocations>>, whIds: string[]) {
      const [uom] = await db
        .insert(schema.unitsOfMeasure)
        .values({
          tenantId: t.tenantId,
          code: `k-${crypto.randomUUID()}`,
          name: 'kom',
          abbreviation: 'kom',
        })
        .returning();
      const [ing] = await db
        .insert(schema.inventoryProducts)
        .values({
          tenantId: t.tenantId,
          unitOfMeasureId: uom!.id,
          name: 'S',
          sku: `s-${crypto.randomUUID()}`,
          defaultCostMinor: 10,
        })
        .returning();
      for (const w of whIds) {
        await db.insert(schema.inventoryLevels).values({
          tenantId: t.tenantId,
          warehouseId: w,
          inventoryProductId: ing!.id,
          quantityOnHand: '20',
          averageCostMinor: 10,
          averageCostMicro: 10_000_000n,
        });
      }
      const [product] = await db
        .insert(schema.products)
        .values({
          tenantId: t.tenantId,
          name: 'P',
          sku: `p-${crypto.randomUUID()}`,
          basePriceMinor: 1,
        })
        .returning();
      await db.insert(schema.productIngredients).values({
        tenantId: t.tenantId,
        productId: product!.id,
        inventoryProductId: ing!.id,
        quantityPerUnit: '1',
        unitOfMeasureId: uom!.id,
      });
      const [order] = await db
        .insert(schema.orders)
        .values({
          tenantId: t.tenantId,
          locationId: t.locs[0]!,
          orderNumber: Math.floor(Math.random() * 1_000_000_000),
          businessDate: '2026-12-10',
          status: 'open',
          totalMinor: 100,
          paidMinor: 100,
        } as any)
        .returning();
      await db.insert(schema.orderItems).values({
        orderId: order!.id,
        productId: product!.id,
        productName: 'P',
        quantity: 1,
        lineTotalMinor: 100,
      });
      await db.transaction((tx) =>
        closeOrderIfFullyPaid(tx, { orderId: order!.id, tenantId: t.tenantId, inventory })
      );
      const [header] = await db
        .select()
        .from(schema.orderItemCogs)
        .where(eq(schema.orderItemCogs.orderId, order!.id));
      const onHand = async (w: string) =>
        Number(
          (
            await db
              .select()
              .from(schema.inventoryLevels)
              .where(
                and(
                  eq(schema.inventoryLevels.warehouseId, w),
                  eq(schema.inventoryLevels.inventoryProductId, ing!.id)
                )
              )
          )[0]?.quantityOnHand ?? NaN
        );
      return { header: header!, onHand };
    }

    it('deducts from the default warehouse, not from another active one', async () => {
      const t = await tenantWithLocations();
      const a = await t.wh(t.locs[0]!);
      const b = await t.wh(t.locs[0]!, { isDefault: true });
      const r = await sale(t, [a.id, b.id]);
      expect(r.header.costStatus).toBe('costed');
      expect(await r.onHand(b.id)).toBe(19);
      expect(await r.onHand(a.id)).toBe(20);
    });

    it('falls back to the only active warehouse when none is marked default', async () => {
      const t = await tenantWithLocations();
      const only = await t.wh(t.locs[0]!);
      await t.wh(t.locs[0]!, { isActive: false });
      const r = await sale(t, [only.id]);
      expect(r.header.costStatus).toBe('costed');
      expect(await r.onHand(only.id)).toBe(19);
    });

    it('reports no_warehouse for several active warehouses without a default, and deducts nothing', async () => {
      const t = await tenantWithLocations();
      const a = await t.wh(t.locs[0]!);
      const b = await t.wh(t.locs[0]!);
      const r = await sale(t, [a.id, b.id]);
      expect(r.header).toMatchObject({ costStatus: 'no_warehouse', cogsMinor: null });
      expect(await r.onHand(a.id)).toBe(20);
      expect(await r.onHand(b.id)).toBe(20);
    });

    it('ignores a default that is inactive', async () => {
      const t = await tenantWithLocations();
      // Inactive default (e.g. deactivated by a direct write): the lone active one is used.
      await t.wh(t.locs[0]!, { isDefault: true, isActive: false });
      const active = await t.wh(t.locs[0]!);
      const r = await sale(t, [active.id]);
      expect(await r.onHand(active.id)).toBe(19);
    });
  });
});
