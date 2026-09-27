import { sql } from 'drizzle-orm';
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
});
