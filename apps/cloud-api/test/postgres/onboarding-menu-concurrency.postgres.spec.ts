import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { DEMO_CATALOG_PRODUCTS } from '../../src/database/demo-catalog';
import { FirstRunStepsService } from '../../src/modules/onboarding/first-run-steps.service';
import { OnboardingService } from '../../src/modules/onboarding/onboarding.service';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Two overlapping sample loads must make exactly one menu. This only means something against a
 * real server (see concurrency-guard.ts): PGlite is single-connection, so the suite is skipped
 * there and the guard still throws in beforeAll if it is ever reached.
 */
const maybe = process.env.DATABASE_URL ? describe : describe.skip;

maybe('first-run step "Meni" under real concurrency', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: FirstRunStepsService;

  async function seedTenant(): Promise<string> {
    const tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, 'Trka', ${'mr-' + tenantId})`
    );
    await db.execute(
      sql`insert into legal_entities (tenant_id, name, address, is_default)
          values (${tenantId}, 'Firma', '{}'::jsonb, true)`
    );
    await service.createLocation(tenantId, { name: 'Lokal' });
    return tenantId;
  }

  async function productCount(tenantId: string): Promise<number> {
    const res: any = await db.execute(
      sql`select count(*)::int as n from products where tenant_id = ${tenantId}`
    );
    return Number(res.rows[0].n);
  }

  beforeAll(async () => {
    requireRealConcurrency();
    db = await getPostgresTestDb();
    service = new FirstRunStepsService(db as any, new OnboardingService(db as any), {} as any);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('two presses at once make exactly one menu', async () => {
    const tenantId = await seedTenant();

    const results = await Promise.allSettled([
      service.loadMenu(tenantId, 'sample'),
      service.loadMenu(tenantId, 'sample'),
    ]);

    expect(await productCount(tenantId)).toBe(DEMO_CATALOG_PRODUCTS.length);
    expect(results.filter((r) => r.status === 'fulfilled' && r.value.copied)).toHaveLength(1);
  });

  it('two presses of the sample after an empty menu copy once', async () => {
    const tenantId = await seedTenant();
    await service.loadMenu(tenantId, 'empty');

    const results = await Promise.allSettled([
      service.loadMenu(tenantId, 'sample'),
      service.loadMenu(tenantId, 'sample'),
    ]);

    expect(await productCount(tenantId)).toBe(DEMO_CATALOG_PRODUCTS.length);
    expect(results.filter((r) => r.status === 'fulfilled' && r.value.copied)).toHaveLength(1);
  });
});
