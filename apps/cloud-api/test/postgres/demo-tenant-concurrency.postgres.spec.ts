import { DemoTenantService } from '../../src/modules/demo-tenant/demo-tenant.service';
import {
  hashDemoSecrets,
  writeDemoScenario,
} from '../../src/modules/demo-tenant/demo-scenario.writer';
import { buildDemoScenario } from '../../src/modules/demo-tenant/scenario/build-demo-scenario';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';
import { countTenantRows, createTenantShell } from './demo-fixtures';

/** Real server only: two concurrent resets must serialize on the tenant row lock. */
describe('DemoTenantService concurrent reset (Postgres, real server)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    requireRealConcurrency();
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('both resets succeed serially and leave exactly one scenario', async () => {
    const service = new DemoTenantService(db as any, { create: jest.fn() } as any);
    const demo = await createTenantShell(db, 'race', true);
    const scenario = buildDemoScenario(new Date(), 3);
    await db.transaction(async (tx) =>
      writeDemoScenario(tx as any, { ...demo, scenario, secrets: await hashDemoSecrets(scenario) })
    );
    const single = await countTenantRows(db, demo.tenantId);

    // Same seed as the initial write, so "exactly one scenario" means identical counts.
    const results = await Promise.allSettled([
      service.reset(demo.tenantId, { rngSeed: 3 }),
      service.reset(demo.tenantId, { rngSeed: 3 }),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await countTenantRows(db, demo.tenantId)).toEqual(single);
  });
});
