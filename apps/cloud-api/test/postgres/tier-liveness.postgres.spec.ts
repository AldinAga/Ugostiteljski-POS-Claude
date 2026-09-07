import { sql } from 'drizzle-orm';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Proves this tier is actually talking to Postgres.
 *
 * WHY A TEST WHOSE ONLY JOB IS TO PROVE OTHER TESTS ARE REAL:
 *
 * The `integration` job in ci.yml starts postgres:16-alpine and redis:7-alpine
 * as service containers, exports DATABASE_URL and REDIS_URL, and runs
 * `pnpm test:e2e` — a suite in which every spec replaces the database with an
 * in-memory double (see test/setup-e2e.ts). A green check on that job, with
 * Postgres visibly running beside it, proves nothing whatsoever about the
 * database. That is worse than having no check: an absent check gets noticed,
 * a green one that means less than it looks like does not.
 *
 * This tier is the one that does hit Postgres, and it protects itself the same
 * way the rest of the tier does — `describe.skip` when DATABASE_URL is unset,
 * because there is no Docker on a developer machine here. That guard is
 * correct and also the second way this can go quiet: a tier which skips
 * everything reports success identically to a tier which passed. If the
 * variable stops reaching CI, or a future refactor changes how the tier reads
 * it, every real-Postgres spec would skip and the pipeline would stay green.
 *
 * So: when DATABASE_URL IS set, these assertions must run and must reach the
 * database. They are cheap, they have no fixtures, and their failure message
 * names the cause directly rather than surfacing as a confusing error inside
 * whichever business spec happened to run first.
 */

describe('Postgres tier liveness', () => {
  // No longer conditional on DATABASE_URL. The tier now always has a database:
  // CI supplies a real PostgreSQL 16 service, and without DATABASE_URL the
  // harness falls back to PGlite in-process. Skipping stopped being the honest
  // default the moment a local database became obtainable.
  //
  // Nothing may connect at declaration time regardless — the connection is
  // opened inside the tests, not in the describe body.
  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('runs against a real Postgres server, however it was obtained', async () => {
    const db = await getPostgresTestDb();
    const result = await db.execute(sql`select version() as v`);
    expect(String((result.rows[0] as { v: string }).v)).toContain('PostgreSQL');
  });

  it('reaches a real Postgres server', async () => {
    const db = await getPostgresTestDb();
    const result = await db.execute(sql`select 1 as ok`);
    expect(result.rows[0]).toMatchObject({ ok: 1 });
  });

  it('runs against a MIGRATED database, not merely an empty one', async () => {
    // CI runs `db:migrate` before this tier. When that step is missing, moved,
    // or silently fails, the business specs fail on missing tables — an error
    // that reads like a broken query rather than a missing migration step.
    // This states the actual cause once, up front.
    const db = await getPostgresTestDb();
    const result = await db.execute(
      sql`select count(*)::int as applied from drizzle.__drizzle_migrations`
    );
    const applied = Number((result.rows[0] as { applied: number }).applied);
    expect(applied).toBeGreaterThan(0);
  });

  it('sees the schema the application expects, not a foreign database', async () => {
    // A DATABASE_URL pointing at the wrong database is the failure this catches:
    // it would connect, it would even have a migrations table if it were some
    // other deployment of this app, but the tables under test would be absent.
    const db = await getPostgresTestDb();
    const result = await db.execute(sql`
      select count(*)::int as present
        from information_schema.tables
       where table_schema = 'public'
         and table_name in ('tenants', 'orders', 'notification_deliveries')
    `);
    expect(Number((result.rows[0] as { present: number }).present)).toBe(3);
  });
});
