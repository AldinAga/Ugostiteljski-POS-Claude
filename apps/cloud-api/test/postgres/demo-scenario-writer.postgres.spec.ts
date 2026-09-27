import { and, eq, lt, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { buildDemoScenario } from '../../src/modules/demo-tenant/scenario/build-demo-scenario';
import {
  hashDemoSecrets,
  writeDemoScenario,
} from '../../src/modules/demo-tenant/demo-scenario.writer';
import { closePostgresTestDb, getPostgresTestDb } from './db';
import { countTenantRows, createTenantShell } from './demo-fixtures';

describe('writeDemoScenario (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  const now = new Date('2026-09-27T15:30:00.000Z');

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('writes exactly the rows it reports, all scoped to the tenant', async () => {
    const { tenantId, locationId } = await createTenantShell(db, 'writer', true);
    const scenario = buildDemoScenario(now, 7);
    const secrets = await hashDemoSecrets(scenario);
    const result = await db.transaction((tx) =>
      writeDemoScenario(tx as any, { tenantId, locationId, scenario, secrets })
    );
    const counts = await countTenantRows(db, tenantId);
    for (const [table, n] of Object.entries(result.counts)) {
      expect({ table, n: counts[table] }).toEqual({ table, n });
    }
    expect(result.counts.orders).toBe(66);
    expect(result.counts.production_tickets).toBe(3);
    expect(result.counts.guest_requests).toBe(1);
    expect(result.counts.cash_sessions).toBe(2);
  });

  it('stores order totals equal to the sum of their items', async () => {
    const { tenantId, locationId } = await createTenantShell(db, 'totals', true);
    const scenario = buildDemoScenario(now, 7);
    await db.transaction(async (tx) =>
      writeDemoScenario(tx as any, {
        tenantId,
        locationId,
        scenario,
        secrets: await hashDemoSecrets(scenario),
      })
    );
    const { rows } = (await db.execute(sql`
      select o.id from orders o
      where o.tenant_id = ${tenantId}
        and o.total_minor <> (select coalesce(sum(line_total_minor), 0) from order_items i where i.order_id = o.id)
    `)) as unknown as { rows: unknown[] };
    expect(rows).toEqual([]);
  });

  it('leaves exactly three inventory levels below their reorder level', async () => {
    const { tenantId, locationId } = await createTenantShell(db, 'stock', true);
    const scenario = buildDemoScenario(now, 7);
    await db.transaction(async (tx) =>
      writeDemoScenario(tx as any, {
        tenantId,
        locationId,
        scenario,
        secrets: await hashDemoSecrets(scenario),
      })
    );
    const below = await db
      .select({ id: schema.inventoryLevels.id })
      .from(schema.inventoryLevels)
      .innerJoin(
        schema.inventoryProducts,
        eq(schema.inventoryProducts.id, schema.inventoryLevels.inventoryProductId)
      )
      .where(
        and(
          eq(schema.inventoryLevels.tenantId, tenantId),
          lt(schema.inventoryLevels.quantityOnHand, schema.inventoryProducts.reorderLevel)
        )
      );
    expect(below).toHaveLength(3);
  });
});
