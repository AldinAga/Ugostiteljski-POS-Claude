import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { RbacService } from '../../src/modules/auth/rbac.service';
import { closePostgresTestDb, getPostgresTestDb, readMigrationFiles } from './db';

/**
 * Migration 0032 carries the fail-closed route permissions to tenants that
 * already exist. The routes it covers used to be open to every employee, so
 * the question for a deployed database is: after the upgrade, can each role
 * still do what it legitimately did -- and nothing it could only do because a
 * route forgot its decorator?
 *
 * Roles are inserted the way they look BEFORE 0032 (both storage shapes
 * RbacService reads: role_permissions rows, and the roles.permissions jsonb
 * blob), then 0032 is applied to them, then the REAL RbacService answers. The
 * expected matrix is stated here by hand from the migration's intent, not read
 * back from the migration.
 */
describe('Migration 0032 — route permission grants for existing roles', () => {
  const tenantId = randomUUID();
  const employees: Record<string, string> = {};

  type Fixture = {
    name: string;
    isSystem?: boolean;
    junction?: string[];
    blob?: Record<string, boolean>;
  };

  // As they exist before 0032. Names match the seed where the seed has them.
  const ROLES: Record<string, Fixture> = {
    owner: { name: 'Owner', isSystem: true },
    waiter: {
      name: 'Konobar',
      junction: [
        'orders.create',
        'orders.read',
        'orders.add_item',
        'orders.send',
        'work_shifts.clock',
        'roster.view',
      ],
    },
    cashier: {
      name: 'Kasir',
      junction: ['orders.create', 'orders.read', 'payments.create', 'payments.view'],
    },
    // Takes payments through the jsonb blob only (0035 must read the blob too).
    barista: { name: 'Sanker', blob: { 'payments.create': true } },
    // payments.create present but switched off must not earn payments.void.
    formerCashier: { name: 'Bivsi kasir', blob: { 'payments.create': false } },
    // Custom kitchen role written through the jsonb blob only.
    kitchen: { name: 'Kuhinja', blob: { 'kds.bump_ticket': true, 'kds.recall_ticket': true } },
    // A key present but switched off must not count as "holds".
    formerKitchen: { name: 'Bivsi kuvar', blob: { 'kds.bump_ticket': false } },
    storekeeper: { name: 'Magacioner', junction: ['inventory.adjustment.create'] },
    manager: { name: 'Menadzer', blob: { 'tenancy.users.manage': true } },
    guest: { name: 'QR Gost', junction: ['orders.create', 'orders.add_item', 'orders.send'] },
  };

  beforeAll(async () => {
    const db = await getPostgresTestDb();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, 'RBAC 0032', ${'rbac-' + tenantId})`
    );
    for (const [key, role] of Object.entries(ROLES)) {
      const roleId = randomUUID();
      const employeeId = randomUUID();
      await db.execute(sql`
        insert into roles (id, tenant_id, name, is_system, permissions)
        values (${roleId}, ${tenantId}, ${role.name}, ${role.isSystem ?? false},
                ${JSON.stringify(role.blob ?? {})}::jsonb)`);
      for (const perm of role.junction ?? []) {
        await db.execute(
          sql`insert into role_permissions (role_id, permission_key) values (${roleId}, ${perm})`
        );
      }
      await db.execute(
        sql`insert into employees (id, tenant_id, first_name) values (${employeeId}, ${tenantId}, ${key})`
      );
      await db.execute(
        sql`insert into employee_roles (employee_id, role_id) values (${employeeId}, ${roleId})`
      );
      employees[key] = employeeId;
    }

    // The upgrade itself: 0032 already ran when the tier built the schema, before
    // these roles existed -- apply it again now that they do, as a deploy would.
    const migration = readMigrationFiles().find((m) =>
      m.tag.startsWith('0032_fail_closed_route_permissions')
    );
    expect(migration?.statements.length).toBeGreaterThanOrEqual(7);
    for (const statement of migration!.statements) await db.execute(sql.raw(statement));

    // Same for 0035 (payments.void to every role that can take a payment).
    const voidMigration = readMigrationFiles().find((m) =>
      m.tag.startsWith('0035_payment_void_permission')
    );
    expect(voidMigration?.statements.length).toBe(2);
    for (const statement of voidMigration!.statements) await db.execute(sql.raw(statement));
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('registers every new key in the permission catalog', async () => {
    const db = await getPostgresTestDb();
    const result = await db.execute(sql`
      select key from permissions where key in
        ('catalog.view','venue.view','audit.view','kds.orders.view','inventory.stock.read','pos.tables.manage','payments.void')
      order by key`);
    expect(result.rows.map((r) => (r as { key: string }).key)).toEqual([
      'audit.view',
      'catalog.view',
      'inventory.stock.read',
      'kds.orders.view',
      'payments.void',
      'pos.tables.manage',
      'venue.view',
    ]);
  });

  // [role, permission, allowed]
  const MATRIX: Array<[string, string, boolean]> = [
    ['owner', 'audit.view', true],
    ['owner', 'settings.manage', true],

    ['waiter', 'catalog.view', true],
    ['waiter', 'venue.view', true],
    ['waiter', 'pos.tables.manage', true],
    ['waiter', 'orders.read', true],
    ['waiter', 'audit.view', false],
    ['waiter', 'settings.manage', false],
    ['waiter', 'kds.orders.view', false],
    ['waiter', 'inventory.stock.read', false],
    ['waiter', 'payments.view', false],

    ['cashier', 'payments.view', true],
    ['cashier', 'pos.tables.manage', true],
    ['cashier', 'audit.view', false],
    ['cashier', 'payments.void', true],
    ['waiter', 'payments.void', false],
    ['barista', 'payments.void', true],
    ['formerCashier', 'payments.void', false],
    ['guest', 'payments.void', false],

    ['kitchen', 'kds.orders.view', true],
    ['kitchen', 'catalog.view', true],
    ['kitchen', 'venue.view', true],
    ['kitchen', 'pos.tables.manage', false],
    ['kitchen', 'audit.view', false],

    ['formerKitchen', 'kds.orders.view', false],

    ['storekeeper', 'inventory.stock.read', true],
    ['storekeeper', 'kds.orders.view', false],
    ['storekeeper', 'audit.view', false],

    ['manager', 'audit.view', true],
    ['manager', 'inventory.stock.read', false],

    ['guest', 'catalog.view', true],
    ['guest', 'orders.create', true],
    ['guest', 'venue.view', false],
    ['guest', 'pos.tables.manage', false],
    ['guest', 'audit.view', false],
  ];

  it.each(MATRIX)('%s -> %s is %s', async (role, permission, allowed) => {
    const rbac = new RbacService(await getPostgresTestDb());
    await expect(rbac.canAccess(tenantId, employees[role], permission)).resolves.toBe(allowed);
  });

  it('grants into the jsonb blob as well as the junction', async () => {
    const db = await getPostgresTestDb();
    const result = await db.execute(sql`
      select r.permissions->>'kds.orders.view' as blob,
             exists (select 1 from role_permissions rp
                      where rp.role_id = r.id and rp.permission_key = 'kds.orders.view') as junction
        from roles r where r.tenant_id = ${tenantId} and r.name = 'Kuhinja'`);
    expect(result.rows).toEqual([{ blob: 'true', junction: true }]);
  });
});
