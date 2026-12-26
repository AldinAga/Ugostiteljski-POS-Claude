import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { Client } from 'pg';
import { writeDemoLicence } from '../../src/modules/demo-tenant/demo-licence';
import { DemoTenantService } from '../../src/modules/demo-tenant/demo-tenant.service';
import {
  hashDemoSecrets,
  writeDemoScenario,
} from '../../src/modules/demo-tenant/demo-scenario.writer';
import { buildDemoScenario } from '../../src/modules/demo-tenant/scenario/build-demo-scenario';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';
import { countTenantRows, createTenantShell } from './demo-fixtures';

// Each case hashes argon2 secrets and writes a full scenario, sometimes twice.
jest.setTimeout(60_000);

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

  it('two concurrent resets serialize and leave exactly one scenario', async () => {
    const service = new DemoTenantService(db as any);
    const demo = await createTenantShell(db, 'race', true);
    const scenario = buildDemoScenario(new Date(), 3);
    await db.transaction(async (tx) =>
      writeDemoScenario(tx as any, { ...demo, scenario, secrets: await hashDemoSecrets(scenario) })
    );
    // As create() would: the licence row exists before any reset, and reset renews it in place.
    await writeDemoLicence(db, demo.tenantId, new Date());
    const single = await countTenantRows(db, demo.tenantId);

    // Same seed as the initial write, so "exactly one scenario" means identical counts.
    const results = await Promise.allSettled([
      service.reset(demo.tenantId, { rngSeed: 3 }),
      service.reset(demo.tenantId, { rngSeed: 3 }),
    ]);
    // The loser waits for the row lock, but only for the service's 3 s lock_timeout; after that it
    // answers "busy" (503) by design. On a slow CI runner the winner's transaction (delete, write
    // the whole scenario, licence) can outlast that, so the loser being busy is a valid outcome.
    // What must never happen: any other failure, no winner, or a second scenario next to the first.
    expect(results.filter((r) => r.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(ServiceUnavailableException);
    }
    expect(await countTenantRows(db, demo.tenantId)).toEqual(single);
    // A busy loser is simply retried once the winner has committed, and then succeeds.
    if (results.some((r) => r.status === 'rejected')) {
      await service.reset(demo.tenantId, { rngSeed: 3 });
      expect(await countTenantRows(db, demo.tenantId)).toEqual(single);
    }
  });

  /**
   * is_demo flipped to false by another transaction that holds the tenant row
   * while reset/delete is already running. The service's own lookup passes (the
   * row exists); only the lock query's `is_demo = true`, re-evaluated by Postgres
   * after the lock wait, can refuse. Delete has no later conditional UPDATE, so
   * without that predicate it would tear down what is now a real tenant.
   */
  describe('is_demo flipped while the operation waits for the row lock', () => {
    async function seeded(label: string) {
      const shell = await createTenantShell(db, label, true);
      const scenario = buildDemoScenario(new Date(), 3);
      await db.transaction(async (tx) =>
        writeDemoScenario(tx as any, {
          ...shell,
          scenario,
          secrets: await hashDemoSecrets(scenario),
        })
      );
      return { ...shell, counts: await countTenantRows(db, shell.tenantId) };
    }

    async function raceAgainstFlip(tenantId: string, op: () => Promise<unknown>) {
      const other = new Client({ connectionString: process.env.DATABASE_URL });
      await other.connect();
      try {
        await other.query('begin');
        await other.query('update tenants set is_demo = false where id = $1', [tenantId]);
        let settled = false;
        const outcome = op().then(
          () => 'fulfilled' as const,
          (e: unknown) => e
        );
        void outcome.then(() => (settled = true));
        // Wait until the operation is actually blocked on the row lock.
        const deadline = Date.now() + 10_000;
        for (;;) {
          // Inside a transaction pg_stat_activity is a snapshot taken at first read;
          // without clearing it every poll would see the same (pre-wait) state.
          await other.query('select pg_stat_clear_snapshot()');
          const { rows } = await other.query(
            `select count(*)::int as n from pg_stat_activity
             where wait_event_type = 'Lock' and query ilike '%for update%'`
          );
          if (rows[0].n > 0) break;
          if (settled) {
            throw new Error(`operation finished before waiting for the lock: ${await outcome}`);
          }
          if (Date.now() > deadline) {
            const { rows: act } = await other.query(
              `select state, wait_event_type, left(query, 120) as q from pg_stat_activity where datname = current_database()`
            );
            throw new Error('operation never waited for the lock ' + JSON.stringify(act));
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        await other.query('commit');
        return await outcome;
      } finally {
        await other.end();
      }
    }

    it('delete ends in 409 and deletes nothing', async () => {
      const service = new DemoTenantService(db as any);
      const t = await seeded('flip-delete');
      const outcome = await raceAgainstFlip(t.tenantId, () => service.remove(t.tenantId));
      expect(outcome).toBeInstanceOf(ConflictException);
      expect(await countTenantRows(db, t.tenantId)).toEqual(t.counts);
    });

    it('reset ends in 409 and deletes nothing', async () => {
      const service = new DemoTenantService(db as any);
      const t = await seeded('flip-reset');
      const outcome = await raceAgainstFlip(t.tenantId, () =>
        service.reset(t.tenantId, { rngSeed: 3 })
      );
      expect(outcome).toBeInstanceOf(ConflictException);
      expect(await countTenantRows(db, t.tenantId)).toEqual(t.counts);
    });
  });
});
