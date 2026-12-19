import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { InventoryService } from '../../src/modules/inventory/inventory.service';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Two owners picking different default warehouses for one location at the same instant must
 * leave exactly one default. Needs a real server: PGlite is a single connection and would
 * serialise the calls, proving nothing about the unique index.
 */
describe('Default warehouse under real concurrency (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let inventory: InventoryService;

  beforeAll(async () => {
    requireRealConcurrency();
    db = await getPostgresTestDb();
    inventory = new InventoryService(db as any, undefined as any);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('two parallel setDefaultWarehouse calls leave exactly one default and at least one winner', async () => {
    for (let round = 0; round < 5; round++) {
      const suffix = `wdc-${crypto.randomUUID()}`;
      const [tenant] = await db
        .insert(schema.tenants)
        .values({ name: suffix, slug: suffix })
        .returning();
      const [le] = await db
        .insert(schema.legalEntities)
        .values({ tenantId: tenant!.id, name: suffix, isDefault: true })
        .returning();
      const [loc] = await db
        .insert(schema.locations)
        .values({ tenantId: tenant!.id, legalEntityId: le!.id, name: suffix, code: suffix })
        .returning();
      const ids: string[] = [];
      for (const i of [0, 1]) {
        const [w] = await db
          .insert(schema.warehouses)
          .values({
            tenantId: tenant!.id,
            locationId: loc!.id,
            name: `W${i}`,
            code: `${suffix}-${i}`,
          })
          .returning();
        ids.push(w!.id);
      }

      const results = await Promise.allSettled(
        ids.map((id) => inventory.setDefaultWarehouse(id, tenant!.id))
      );

      expect(results.filter((r) => r.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
      for (const r of results) {
        if (r.status === 'rejected') expect(r.reason).toMatchObject({ status: 409 });
      }
      const defaults = await db
        .select()
        .from(schema.warehouses)
        .where(eq(schema.warehouses.locationId, loc!.id));
      expect(defaults.filter((w) => w.isDefault)).toHaveLength(1);
    }
  });
});
