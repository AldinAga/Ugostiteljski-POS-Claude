import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { FirstRunStepsService } from '../../src/modules/onboarding/first-run-steps.service';
import { OnboardingService } from '../../src/modules/onboarding/onboarding.service';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Two overlapping createLocation calls for one tenant must produce exactly one location and one
 * `created: true`. This only means something against a real server (see concurrency-guard.ts), so
 * the suite is skipped, not run, when DATABASE_URL is unset (PGlite tier); the guard still throws
 * in beforeAll if it is ever reached on PGlite.
 */
const maybe = process.env.DATABASE_URL ? describe : describe.skip;

maybe('first-run step "Lokal" under real concurrency', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

  beforeAll(async () => {
    requireRealConcurrency();
    db = await getPostgresTestDb();
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('two simultaneous calls create one location and agree on its id', async () => {
    const tenant = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenant}, 'Race', ${'race-' + tenant})`
    );
    await db.execute(
      sql`insert into legal_entities (tenant_id, name, is_default) values (${tenant}, 'Race d.o.o.', true)`
    );
    const service = new FirstRunStepsService(
      db as any,
      new OnboardingService(db as any),
      {} as any
    );

    const [a, b] = await Promise.all([
      service.createLocation(tenant, { name: 'Lokal 1' }),
      service.createLocation(tenant, { name: 'Lokal 2' }),
    ]);

    const count: any = await db.execute(
      sql`select count(*)::int as n from locations where tenant_id = ${tenant}`
    );
    expect(count.rows[0].n).toBe(1);
    expect([a.created, b.created].filter(Boolean)).toHaveLength(1);
    expect(a.locationId).toBe(b.locationId);
  });
});
