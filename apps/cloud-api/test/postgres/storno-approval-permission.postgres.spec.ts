import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { closePostgresTestDb, getPostgresTestDb, readMigrationFiles } from './db';

/**
 * Migration 0054: pos.payments.refund.approve joins the catalog and is granted to every role that
 * holds settings.manage (manager and up), in both places RBAC reads; nobody else gets it. It also
 * adds fiscal_documents.approved_by_employee_id.
 */
describe('storno approval permission (0054)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  const KEY = 'pos.payments.refund.approve';

  const runMigration = async () => {
    const m = readMigrationFiles().find((f) => f.tag === '0054_storno_approval');
    expect(m).toBeDefined();
    for (const stmt of m!.statements) await db.execute(sql.raw(stmt));
  };

  async function makeRole(tenantId: string, perms: string[], junction = true): Promise<string> {
    const id = randomUUID();
    const blob = Object.fromEntries(perms.map((p) => [p, true]));
    await db.execute(
      sql`insert into roles (id, tenant_id, name, is_system, permissions)
          values (${id}, ${tenantId}, ${'r-' + id.slice(0, 8)}, false, ${JSON.stringify(blob)}::jsonb)`
    );
    if (junction) {
      for (const p of perms) {
        await db.execute(sql`insert into role_permissions (role_id, permission_key)
                             values (${id}, ${p}) on conflict do nothing`);
      }
    }
    return id;
  }

  const granted = async (roleId: string) => {
    const j: any = await db.execute(
      sql`select 1 from role_permissions where role_id = ${roleId} and permission_key = ${KEY}`
    );
    const b: any = await db.execute(
      sql`select permissions ->> ${KEY} as v from roles where id = ${roleId}`
    );
    return { junction: j.rows.length === 1, blob: b.rows[0].v === 'true' };
  };

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('adds the key to the catalog', async () => {
    const rows: any = await db.execute(sql`select key, module from permissions where key = ${KEY}`);
    expect(rows.rows).toEqual([{ key: KEY, module: 'pos' }]);
  });

  it('grants it, in both places, to roles holding settings.manage and to no one else', async () => {
    const tenant = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenant}, 'sa', ${'sa-' + tenant})`
    );
    const manager = await makeRole(tenant, ['settings.manage']);
    // Held only in the jsonb blob, no junction row: RbacService reads both, so both must be reached.
    const blobOnly = await makeRole(tenant, ['settings.manage'], false);
    const cashier = await makeRole(tenant, ['payments.create', 'pos.payments.refund']);

    await runMigration(); // re-applying must also reach roles created after it first ran

    expect(await granted(manager)).toEqual({ junction: true, blob: true });
    expect(await granted(blobOnly)).toEqual({ junction: true, blob: true });
    expect(await granted(cashier)).toEqual({ junction: false, blob: false });
  });

  it('adds the nullable approver column to fiscal_documents', async () => {
    const cols: any = await db.execute(
      sql`select data_type, is_nullable from information_schema.columns
          where table_name = 'fiscal_documents' and column_name = 'approved_by_employee_id'`
    );
    expect(cols.rows).toEqual([{ data_type: 'uuid', is_nullable: 'YES' }]);
  });
});
