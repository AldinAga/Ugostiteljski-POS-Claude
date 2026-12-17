import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * COGS schema (migrations 0057 and 0058). Real SQL on purpose: the backfill, the CHECKs and the
 * partial unique claim indexes are only evaluated by an engine, never by a fake-DB harness.
 */
describe('COGS schema (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function seed() {
    const suffix = `cogs-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: suffix })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [location] = await db
      .insert(schema.locations)
      .values({ tenantId: tenant.id, legalEntityId: le.id, name: `L ${suffix}`, code: suffix })
      .returning();
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        orderNumber: Math.floor(Math.random() * 1_000_000),
        businessDate: '2026-12-01',
      })
      .returning();
    return { suffix, tenantId: tenant.id, locationId: location.id, orderId: order.id };
  }

  const header = (s: Awaited<ReturnType<typeof seed>>, over: Record<string, unknown> = {}) => ({
    tenantId: s.tenantId,
    locationId: s.locationId,
    orderId: s.orderId,
    orderItemId: crypto.randomUUID(),
    kind: 'sale',
    productName: 'Espresso',
    quantitySold: 1,
    businessDate: '2026-12-01',
    costStatus: 'costed',
    cogsMinor: 120n,
    occurredAt: new Date(),
    ...over,
  });

  describe('0057 average_cost_micro backfill', () => {
    async function level() {
      const s = await seed();
      const [wh] = await db
        .insert(schema.warehouses)
        .values({ tenantId: s.tenantId, locationId: s.locationId, name: 'W', code: s.suffix })
        .returning();
      const [uom] = await db
        .insert(schema.unitsOfMeasure)
        .values({ tenantId: s.tenantId, code: `g-${s.suffix}`, name: 'g', abbreviation: 'g' })
        .returning();
      const mk = async (name: string, minor: number) => {
        const [ip] = await db
          .insert(schema.inventoryProducts)
          .values({
            tenantId: s.tenantId,
            unitOfMeasureId: uom.id,
            name: `${name} ${s.suffix}`,
            sku: `${name}-${s.suffix}`,
          })
          .returning();
        const [lv] = await db
          .insert(schema.inventoryLevels)
          .values({
            tenantId: s.tenantId,
            warehouseId: wh.id,
            inventoryProductId: ip.id,
            averageCostMinor: minor,
          })
          .returning();
        return lv.id as string;
      };
      return { mk };
    }

    // The migration's own statement, read from the file so the test cannot drift from it.
    const backfill = () =>
      readFileSync(
        join(
          __dirname,
          '..',
          '..',
          'src',
          'database',
          'migrations',
          '0057_inventory_levels_average_cost_micro.sql'
        ),
        'utf8'
      )
        .split('--> statement-breakpoint')[1]!
        .trim();

    const micro = async (id: string) => {
      const [r] = await db
        .select({ m: schema.inventoryLevels.averageCostMicro })
        .from(schema.inventoryLevels)
        .where(eq(schema.inventoryLevels.id, id));
      return r!.m;
    };

    it('seeds micro as minor x 1e6, leaves zero cost at zero, and never overwrites a later value', async () => {
      const { mk } = await level();
      const priced = await mk('priced', 1234);
      const free = await mk('free', 0);
      const later = await mk('later', 500);
      // Simulate state before the backfill ran: the default 0 is what ADD COLUMN gives old rows.
      await db.execute(
        sql`UPDATE inventory_levels SET average_cost_micro = 0 WHERE id = ${priced}`
      );
      await db.execute(sql`UPDATE inventory_levels SET average_cost_micro = 0 WHERE id = ${free}`);
      // A receipt after the migration wrote a finer value; re-applying must keep it.
      await db.execute(
        sql`UPDATE inventory_levels SET average_cost_micro = 499500 WHERE id = ${later}`
      );

      await db.execute(sql.raw(backfill()));
      expect(await micro(priced)).toBe(1_234_000_000n);
      expect(await micro(free)).toBe(0n);
      expect(await micro(later)).toBe(499_500n);

      // Re-apply is a no-op.
      await db.execute(sql.raw(backfill()));
      expect(await micro(priced)).toBe(1_234_000_000n);
      expect(await micro(later)).toBe(499_500n);
    });
  });

  describe('0058 order_item_cogs', () => {
    it('stores a sale header and a NULL (unknown) cost, not zero', async () => {
      const s = await seed();
      const [row] = await db
        .insert(schema.orderItemCogs)
        .values(header(s, { costStatus: 'no_recipe', cogsMinor: null }) as never)
        .returning();
      expect(row.cogsMinor).toBeNull();
    });

    it('claims one sale per order item: a duplicate is rejected, a different tenant item is not', async () => {
      const s = await seed();
      const h = header(s);
      await db.insert(schema.orderItemCogs).values(h as never);
      await expect(db.insert(schema.orderItemCogs).values(h as never)).rejects.toThrow();
      const claimed = await db
        .insert(schema.orderItemCogs)
        .values(h as never)
        .onConflictDoNothing()
        .returning();
      expect(claimed).toEqual([]);
      await expect(
        db.insert(schema.orderItemCogs).values(header(s) as never)
      ).resolves.toBeDefined();
    });

    it('requires reverses_id exactly for reversals, and keys reversals by (tenant, reversal_key)', async () => {
      const s = await seed();
      const [sale] = await db
        .insert(schema.orderItemCogs)
        .values(header(s) as never)
        .returning();
      // reversal without a target, and a sale with a target
      await expect(
        db.insert(schema.orderItemCogs).values(header(s, { kind: 'reversal' }) as never)
      ).rejects.toThrow();
      await expect(
        db.insert(schema.orderItemCogs).values(header(s, { reversesId: sale.id }) as never)
      ).rejects.toThrow();
      const rev = header(s, {
        kind: 'reversal',
        reversesId: sale.id,
        orderItemId: sale.orderItemId,
        reversalKey: 'storno-1',
        disposition: 'written_off',
        quantitySold: -1,
        cogsMinor: -120n,
      });
      await db.insert(schema.orderItemCogs).values(rev as never);
      await expect(db.insert(schema.orderItemCogs).values(rev as never)).rejects.toThrow();
    });

    it('rejects an unknown cost_status and a disposition on a sale', async () => {
      const s = await seed();
      await expect(
        db.insert(schema.orderItemCogs).values(header(s, { costStatus: 'guess' }) as never)
      ).rejects.toThrow();
      await expect(
        db.insert(schema.orderItemCogs).values(header(s, { disposition: 'restocked' }) as never)
      ).rejects.toThrow();
    });

    it('stores ingredient lines, rejects an unknown cost_basis, and cascades with the header', async () => {
      const s = await seed();
      const [h] = await db
        .insert(schema.orderItemCogs)
        .values(header(s) as never)
        .returning();
      const line = {
        tenantId: s.tenantId,
        cogsId: h.id,
        inventoryProductName: 'Kafa',
        quantityConsumed: '18.000000',
        quantityPerUnit: '18.000000',
        unitCostMicro: 400_000n,
        costBasis: 'average',
        costMicro: 7_200_000n,
      };
      await db.insert(schema.orderItemCogsLines).values(line as never);
      await expect(
        db.insert(schema.orderItemCogsLines).values({ ...line, costBasis: 'magic' } as never)
      ).rejects.toThrow();
      await db.delete(schema.orderItemCogs).where(eq(schema.orderItemCogs.id, h.id));
      const left = await db
        .select()
        .from(schema.orderItemCogsLines)
        .where(eq(schema.orderItemCogsLines.cogsId, h.id));
      expect(left).toEqual([]);
    });
  });
});
