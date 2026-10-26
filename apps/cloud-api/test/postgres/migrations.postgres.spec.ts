import { is, sql } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import * as schema from '../../src/database/schema';
import { closePostgresTestDb, getPostgresTestDb, readMigrationFiles } from './db';

/**
 * Proves the migrations produce the schema the application code assumes.
 *
 * WHY THIS TIER AND NOT A UNIT TEST:
 *
 * `migration-integrity.spec.ts` already checks the migration FILES — journal
 * parity, dense indices, increasing `when`, house style. It reads text. It
 * cannot know whether the SQL inside those files runs, or what it produces
 * when it does. Until this tier could run locally, nothing did: every one of
 * these migrations was written and reviewed, and none had ever been executed
 * anywhere, because CI has never run in this repository.
 *
 * These assertions close that gap. They compare the database that the whole
 * journal actually builds against what `schema/index.ts` declares — which is
 * the pairing that breaks in practice, because the two are maintained by hand
 * in separate files and a change to one is easy to land without the other.
 */
describe('Migrations produce the declared schema', () => {
  afterAll(async () => {
    await closePostgresTestDb();
  });

  /** Every `pgTable` reachable from the schema module, by its SQL name. */
  function declaredTableNames(): string[] {
    // `Object.values` over the module namespace types each entry as the union
    // of every export — tables, enums, relations. TypeScript then refuses a
    // `value is PgTable` predicate because the generic `PgTable` is not
    // assignable to any one member of that union. Widening to `unknown` first
    // is the narrowing this needs; `is()` is the real check either way.
    return (Object.values(schema) as unknown[])
      .filter((value): value is PgTable => is(value, PgTable))
      .map((table) => getTableConfig(table).name);
  }

  async function actualTableNames(): Promise<string[]> {
    const db = await getPostgresTestDb();
    const result = await db.execute(sql`
      select table_name
        from information_schema.tables
       where table_schema = 'public'
         and table_type = 'BASE TABLE'
    `);
    return result.rows.map((row) => String((row as { table_name: string }).table_name));
  }

  it('has a table for every table the schema module declares, and no extras', async () => {
    // A COUNT would pass while one table is added and another dropped, which is
    // exactly the shape of a bad rename. So both directions are reported, and
    // both are named in the failure rather than left to be diffed by hand.
    const declared = new Set(declaredTableNames());
    const actual = new Set(await actualTableNames());

    // Guard the guard: an empty declared set would make both differences empty
    // and this test vacuous. It has to be able to fail.
    expect(declared.size).toBeGreaterThan(50);
    expect(actual.size).toBeGreaterThan(50);

    const declaredButAbsent = [...declared].filter((name) => !actual.has(name)).sort();
    const presentButUndeclared = [...actual].filter((name) => !declared.has(name)).sort();

    expect({ declaredButAbsent, presentButUndeclared }).toEqual({
      declaredButAbsent: [],
      presentButUndeclared: [],
    });
  });

  it('has notification_channel carrying exactly the four channels the code dispatches on', async () => {
    // `NotificationDispatchService` switches on this enum. A value present in
    // TypeScript and absent from the database fails at INSERT time, in
    // production, on the first event of that kind — 0020 exists precisely
    // because adding 'webhook' needed its own migration, and this asserts that
    // migration did what it was split out to do.
    const db = await getPostgresTestDb();
    const result = await db.execute(sql`
      select e.enumlabel as label
        from pg_enum e
        join pg_type t on t.oid = e.enumtypid
       where t.typname = 'notification_channel'
       order by e.enumsortorder
    `);
    const labels = result.rows.map((row) => String((row as { label: string }).label));

    expect(labels.sort()).toEqual(['email', 'in_app', 'push', 'webhook']);
  });

  it('has every index the schema module declares on devices, locator and parent included', async () => {
    // 0044: the start page's where (by locator_hash) and every child-of-gateway lookup
    // (parent_device_id) would otherwise scan the table.
    const declared = getTableConfig(schema.devices).indexes.map((i) => String(i.config.name));
    expect(declared).toEqual(
      expect.arrayContaining(['devices_locator_hash_idx', 'devices_parent_device_idx'])
    );
    const db = await getPostgresTestDb();
    const result = await db.execute(sql`
      select indexname, indexdef from pg_indexes
       where schemaname = 'public' and tablename = 'devices'
    `);
    const rows = result.rows as Array<{ indexname: string; indexdef: string }>;
    const actual = new Set(rows.map((r) => r.indexname));
    expect(declared.filter((name) => !actual.has(name))).toEqual([]);
    expect(rows.find((r) => r.indexname === 'devices_locator_hash_idx')?.indexdef).toMatch(
      /\(locator_hash\)/
    );
    expect(rows.find((r) => r.indexname === 'devices_parent_device_idx')?.indexdef).toMatch(
      /\(parent_device_id\)/
    );
  });

  it('has notification_webhook_endpoints keyed to a tenant by a real foreign key', async () => {
    // The table is tenant-scoped in every service predicate that touches it.
    // A missing FK would let an endpoint outlive its tenant and be dispatched
    // to afterwards, so the constraint is part of the isolation story rather
    // than schema decoration.
    const db = await getPostgresTestDb();
    const result = await db.execute(sql`
      select
          kcu.column_name        as column_name,
          ccu.table_name         as references_table,
          ccu.column_name        as references_column
        from information_schema.table_constraints tc
        join information_schema.key_column_usage kcu
          on kcu.constraint_name = tc.constraint_name
         and kcu.constraint_schema = tc.constraint_schema
        join information_schema.constraint_column_usage ccu
          on ccu.constraint_name = tc.constraint_name
         and ccu.constraint_schema = tc.constraint_schema
       where tc.constraint_type = 'FOREIGN KEY'
         and tc.table_schema = 'public'
         and tc.table_name = 'notification_webhook_endpoints'
         and kcu.column_name = 'tenant_id'
    `);

    expect(result.rows).toEqual([
      { column_name: 'tenant_id', references_table: 'tenants', references_column: 'id' },
    ]);
  });

  /**
   * The house style — `IF NOT EXISTS` guards — begins at 0014, where the
   * migrations stopped being generated and started being written by hand.
   * `migration-integrity.spec.ts` enforces the style over exactly this range,
   * and so does the assertion below.
   */
  const FIRST_HAND_WRITTEN = 14;

  it('applies every hand-written migration a second time without raising', async () => {
    // This is what the `IF NOT EXISTS` house style is FOR, and the only way to
    // find out is to do it. A migration missing its guard is invisible on a
    // fresh database and only surfaces when someone re-runs `db:migrate`
    // against an environment that is already at that version.
    //
    // WHY 0014 AND NOT THE WHOLE JOURNAL — measured, not assumed. Running the
    // whole journal twice fails on 0001, at:
    //
    //   ALTER TABLE "kitchen_stations" ADD CONSTRAINT
    //     "kitchen_stations_tenant_id_tenants_id_fk" FOREIGN KEY ...
    //
    // drizzle-kit emitted bare ADD CONSTRAINT statements with no DO/EXCEPTION
    // wrapper, so 0000–0013 are not re-appliable and never were. That is not a
    // defect to fix: editing an already-applied migration changes its hash, and
    // drizzle would then treat it as new. Those files are frozen, and drizzle's
    // journal is what stops them from ever running twice. The guarantee this
    // project actually makes — and can keep — covers the migrations it writes
    // itself, so that is what gets asserted.
    //
    // Runs last on purpose: if a statement does turn out to be unguarded, the
    // assertions above have already been made against a database no one
    // re-applied anything to.
    const db = await getPostgresTestDb();

    // Migrations whose only objects a LATER migration dropped (0038 removed POS's own central
    // admin and licence signer). Re-running them against a fully migrated database would act on
    // tables that no longer exist -- a situation drizzle's journal never produces, since it
    // never re-runs an applied file -- and their text must not be edited (it is applied history).
    // Each entry names the dropped table it depends on, and that table's absence is asserted:
    // if the table ever comes back, the exemption stops being true and this fails.
    const SUPERSEDED_BY_DROP: Record<string, string> = {
      '0015_entitlement_snapshot_revision_unique': 'entitlement_snapshots',
      '0034_explicit_plan_modules': 'plans',
    };
    const present = new Set(await actualTableNames());
    for (const [tag, table] of Object.entries(SUPERSEDED_BY_DROP)) {
      expect({ tag, tablePresent: present.has(table) }).toEqual({ tag, tablePresent: false });
    }

    const migrations = readMigrationFiles().filter(
      (migration) =>
        Number(migration.tag.slice(0, 4)) >= FIRST_HAND_WRITTEN &&
        !(migration.tag in SUPERSEDED_BY_DROP)
    );

    // Non-vacuity: a tag-parsing slip would leave this list empty and the loop
    // below would "pass" without executing a single statement.
    expect(migrations.length).toBeGreaterThan(5);

    for (const migration of migrations) {
      for (const statement of migration.statements) {
        try {
          await db.execute(sql.raw(statement));
        } catch (error) {
          // Name the migration and the statement. Without this the failure is
          // a bare Postgres error with no indication of which of 22 files it
          // came from.
          throw new Error(
            `Re-applying ${migration.tag} raised — it is missing an IF NOT EXISTS guard.\n` +
              `Statement:\n${statement}\n` +
              `Cause: ${(error as Error).message}`
          );
        }
      }
    }
  });
});
