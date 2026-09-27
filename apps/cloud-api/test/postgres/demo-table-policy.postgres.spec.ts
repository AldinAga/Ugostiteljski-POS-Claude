import { sql } from 'drizzle-orm';
import {
  DEMO_RESET_DELETE_ORDER,
  DEMO_TABLE_POLICY,
  DEMO_TEARDOWN_DELETE_ORDER,
} from '../../src/modules/demo-tenant/demo-table-policy';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Real-SQL proof for the demo-tenant columns and (Task 3) the table policy
 * registry. information_schema is only meaningful against a migrated database,
 * which is why this lives in the Postgres tier rather than a unit spec.
 */
describe('demo tenant schema (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('adds is_demo (not null, default false) and the two nullable seed columns', async () => {
    const { rows } = (await db.execute(sql`
      select column_name, is_nullable, column_default, data_type
      from information_schema.columns
      where table_schema = 'public' and table_name = 'tenants'
        and column_name in ('is_demo', 'demo_seeded_at', 'demo_seed_version')
      order by column_name
    `)) as unknown as { rows: Array<Record<string, string>> };

    expect(rows).toEqual([
      expect.objectContaining({
        column_name: 'demo_seed_version',
        is_nullable: 'YES',
        data_type: 'integer',
      }),
      expect.objectContaining({
        column_name: 'demo_seeded_at',
        is_nullable: 'YES',
        data_type: 'timestamp with time zone',
      }),
      expect.objectContaining({ column_name: 'is_demo', is_nullable: 'NO', data_type: 'boolean' }),
    ]);
    expect(rows.find((r) => r.column_name === 'is_demo')!.column_default).toBe('false');
  });

  async function publicTables(): Promise<string[]> {
    const { rows } = (await db.execute(sql`
      select table_name from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE'
      order by table_name
    `)) as unknown as { rows: Array<{ table_name: string }> };
    return rows.map((r) => r.table_name);
  }

  it('classifies every table in the public schema (a new table without a policy fails here)', async () => {
    const tables = await publicTables();
    // Guard against a vacuous pass on an unmigrated database.
    expect(tables.length).toBeGreaterThanOrEqual(71);
    expect(Object.keys(DEMO_TABLE_POLICY).sort()).toEqual(tables);
  });

  it('never classifies a tenant_id table as global', async () => {
    const { rows } = (await db.execute(sql`
      select table_name from information_schema.columns
      where table_schema = 'public' and column_name = 'tenant_id'
    `)) as unknown as { rows: Array<{ table_name: string }> };
    expect(rows.length).toBeGreaterThan(40);
    const global = rows
      .map((r) => r.table_name)
      .filter((t) => DEMO_TABLE_POLICY[t]?.kind === 'global');
    expect(global).toEqual([]);
  });

  it('gives every parent-scoped table a real FK column to a tenant-scoped parent', async () => {
    for (const [table, policy] of Object.entries(DEMO_TABLE_POLICY)) {
      if (policy.kind === 'global' || policy.scope.via !== 'parent') continue;
      const { rows } = (await db.execute(sql`
        select 1 from information_schema.columns
        where table_schema = 'public' and table_name = ${table} and column_name = ${policy.scope.column}
      `)) as unknown as { rows: unknown[] };
      expect({ table, found: rows.length }).toEqual({ table, found: 1 });
      expect(DEMO_TABLE_POLICY[policy.scope.parent]?.kind).not.toBe('global');
    }
  });

  it('deletes every reset table exactly once and tears down every preserve table except tenants', () => {
    const reset = Object.entries(DEMO_TABLE_POLICY)
      .filter(([, p]) => p.kind === 'reset')
      .map(([t]) => t);
    const preserve = Object.entries(DEMO_TABLE_POLICY)
      .filter(([t, p]) => p.kind === 'preserve' && t !== 'tenants')
      .map(([t]) => t);
    expect([...DEMO_RESET_DELETE_ORDER].sort()).toEqual(reset.sort());
    expect(new Set(DEMO_RESET_DELETE_ORDER).size).toBe(DEMO_RESET_DELETE_ORDER.length);
    expect([...DEMO_TEARDOWN_DELETE_ORDER].sort()).toEqual(preserve.sort());
  });

  it('keeps devices and pairing codes out of reset (spec §3.3)', () => {
    expect(DEMO_TABLE_POLICY.devices.kind).toBe('preserve');
    expect(DEMO_TABLE_POLICY.device_pairing_codes.kind).toBe('preserve');
  });
});
