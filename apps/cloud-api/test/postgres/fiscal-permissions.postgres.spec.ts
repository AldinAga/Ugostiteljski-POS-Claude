import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { closePostgresTestDb, getPostgresTestDb, readMigrationFiles } from './db';

/**
 * Migration 0052 puts pos.fiscal.copy / pos.fiscal.advance into the permission catalog for
 * existing tenants (the seed only runs on demo databases) and grants Copy to every role that can
 * already take a payment. Advance is granted to nobody: owner/admin bypass RBAC and a custom
 * role gets it explicitly, because an advance receipt books money before a sale exists.
 */
describe('fiscal permissions (0052)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

  const migration = () => {
    const m = readMigrationFiles().find((f) => f.tag === '0052_fiscal_permissions');
    expect(m).toBeDefined();
    return m!;
  };
  const runMigration = async () => {
    for (const stmt of migration().statements) await db.execute(sql.raw(stmt));
  };

  async function makeRole(tenantId: string, perms: string[]): Promise<string> {
    const id = randomUUID();
    const blob = Object.fromEntries(perms.map((p) => [p, true]));
    await db.execute(
      sql`insert into roles (id, tenant_id, name, is_system, permissions)
          values (${id}, ${tenantId}, ${'r-' + id.slice(0, 8)}, false, ${JSON.stringify(blob)}::jsonb)`
    );
    for (const p of perms) {
      await db.execute(sql`insert into role_permissions (role_id, permission_key)
                           values (${id}, ${p}) on conflict do nothing`);
    }
    return id;
  }

  const granted = async (roleId: string, key: string) => {
    const j: any = await db.execute(
      sql`select 1 from role_permissions where role_id = ${roleId} and permission_key = ${key}`
    );
    const b: any = await db.execute(
      sql`select permissions ->> ${key} as v from roles where id = ${roleId}`
    );
    return { junction: j.rows.length === 1, blob: b.rows[0].v === 'true' };
  };

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('adds both keys to the catalog', async () => {
    const rows: any = await db.execute(
      sql`select key, module from permissions where key in ('pos.fiscal.copy', 'pos.fiscal.advance') order by key`
    );
    expect(rows.rows).toEqual([
      { key: 'pos.fiscal.advance', module: 'pos' },
      { key: 'pos.fiscal.copy', module: 'pos' },
    ]);
  });

  it('grants Copy, in both places RBAC reads, to roles that can take a payment, and nothing else', async () => {
    const tenant = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenant}, 'fp', ${'fp-' + tenant})`
    );
    const cashier = await makeRole(tenant, ['payments.create']);
    const blobOnly = randomUUID();
    await db.execute(
      sql`insert into roles (id, tenant_id, name, is_system, permissions)
          values (${blobOnly}, ${tenant}, 'blob-only', false, '{"payments.create": true}'::jsonb)`
    );
    const waiter = await makeRole(tenant, ['orders.create']);

    await runMigration(); // re-applying must also reach roles created after it first ran

    expect(await granted(cashier, 'pos.fiscal.copy')).toEqual({ junction: true, blob: true });
    expect(await granted(blobOnly, 'pos.fiscal.copy')).toEqual({ junction: true, blob: true });
    expect(await granted(waiter, 'pos.fiscal.copy')).toEqual({ junction: false, blob: false });
    for (const r of [cashier, blobOnly, waiter]) {
      expect(await granted(r, 'pos.fiscal.advance')).toEqual({ junction: false, blob: false });
    }
  });
});
