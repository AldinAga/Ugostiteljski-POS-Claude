import { inArray, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { PLAN_TIER_MODULES } from '../../src/modules/subscription/plan-tiers';
import { closePostgresTestDb, getPostgresTestDb, readMigrationFiles } from './db';

/**
 * Runs migration 0034's real SQL against rows carrying the legacy seed shape and proves it
 * rewrites the four built-in plans to their explicit module arrays while leaving an unknown
 * plan code, and a built-in plan an operator already set to an array, untouched.
 */
describe('0034 explicit plan modules (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  const CUSTOM = `custom-${Date.now()}`;
  const LEGACY: Record<string, unknown> = {
    free: { locations: 1, devices: 1, kds: false, fiscal: false },
    starter: { locations: 1, devices: 2, kds: false, fiscal: true },
    pro: { locations: 3, devices: 5, kds: true, fiscal: true },
    enterprise: { locations: 0, devices: 0, kds: true, fiscal: true, unlimited: true },
    [CUSTOM]: { kds: true, fiscal: false },
  };

  async function upsertPlan(code: string, features: unknown) {
    await db
      .insert(schema.plans)
      .values({ code, name: code, priceMonthlyCents: 0, features })
      .onConflictDoUpdate({ target: schema.plans.code, set: { features } });
  }

  async function featuresByCode(): Promise<Record<string, unknown>> {
    const rows = await db
      .select({ code: schema.plans.code, features: schema.plans.features })
      .from(schema.plans)
      .where(inArray(schema.plans.code, Object.keys(LEGACY)));
    return Object.fromEntries(rows.map((r) => [r.code, r.features]));
  }

  async function runMigration0034() {
    const file = readMigrationFiles().find((f) => f.tag === '0034_explicit_plan_modules');
    expect(file).toBeDefined();
    for (const statement of file!.statements) await db.execute(sql.raw(statement));
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('rewrites legacy objects to the tier arrays and leaves unknown codes alone', async () => {
    for (const [code, features] of Object.entries(LEGACY)) await upsertPlan(code, features);

    await runMigration0034();

    const after = await featuresByCode();
    expect(after.free).toEqual([...PLAN_TIER_MODULES.free]);
    expect(after.starter).toEqual([...PLAN_TIER_MODULES.starter]);
    expect(after.pro).toEqual([...PLAN_TIER_MODULES.pro]);
    expect(after.enterprise).toEqual([...PLAN_TIER_MODULES.enterprise]);
    expect(after[CUSTOM]).toEqual(LEGACY[CUSTOM]);
  });

  it('does not overwrite a built-in plan an operator already set to an explicit array', async () => {
    await upsertPlan('starter', ['catalog', 'orders']);

    await runMigration0034();

    expect((await featuresByCode()).starter).toEqual(['catalog', 'orders']);
    // Restore so later specs see the canonical tier.
    await upsertPlan('starter', [...PLAN_TIER_MODULES.starter]);
  });
});
