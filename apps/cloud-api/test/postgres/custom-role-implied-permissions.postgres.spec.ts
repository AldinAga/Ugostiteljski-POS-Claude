import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { RbacService } from '../../src/modules/auth/rbac.service';
import { RoleService } from '../../src/modules/auth/role.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Roles created AFTER migration 0032 get nothing from it. A custom waiter-like
 * role built through RoleService must still reach the POS reads the fail-closed
 * round put behind catalog.view (GET /catalog/*) and venue.view (GET /tables,
 * /areas, /locations) -- through both ways a role is given permissions: the
 * jsonb blob on create, and assignPermission on an existing role.
 */
describe('Custom roles created after 0032 still work on the POS', () => {
  const tenantId = randomUUID();

  beforeAll(async () => {
    const db = await getPostgresTestDb();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, 'Implied', ${'implied-' + tenantId})`
    );
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function employeeWith(roleId: string): Promise<string> {
    const db = await getPostgresTestDb();
    const employeeId = randomUUID();
    await db.execute(
      sql`insert into employees (id, tenant_id, first_name) values (${employeeId}, ${tenantId}, 'x')`
    );
    await db.execute(
      sql`insert into employee_roles (employee_id, role_id) values (${employeeId}, ${roleId})`
    );
    return employeeId;
  }

  it('a role created with orders.create/orders.read can read the menu and the tables', async () => {
    const db = await getPostgresTestDb();
    const roles = new RoleService(db);
    const rbac = new RbacService(db);
    const role = await roles.create({
      tenantId,
      name: 'Konobar 2',
      permissions: { 'orders.create': true, 'orders.read': true },
    });
    const employeeId = await employeeWith(role.id);

    await expect(rbac.canAccess(tenantId, employeeId, 'catalog.view')).resolves.toBe(true);
    await expect(rbac.canAccess(tenantId, employeeId, 'venue.view')).resolves.toBe(true);
    await expect(rbac.canAccess(tenantId, employeeId, 'pos.tables.manage')).resolves.toBe(true);
    // Only read keys are implied: taking orders never grants the audit log.
    await expect(rbac.canAccess(tenantId, employeeId, 'audit.view')).resolves.toBe(false);
  });

  it('assignPermission on an empty role adds the implied read keys too', async () => {
    const db = await getPostgresTestDb();
    const roles = new RoleService(db);
    const rbac = new RbacService(db);
    const role = await roles.create({ tenantId, name: 'Pomocnik' });
    const employeeId = await employeeWith(role.id);
    await expect(rbac.canAccess(tenantId, employeeId, 'catalog.view')).resolves.toBe(false);

    await roles.assignPermission(role.id, 'orders.create', tenantId);

    await expect(rbac.canAccess(tenantId, employeeId, 'catalog.view')).resolves.toBe(true);
    await expect(rbac.canAccess(tenantId, employeeId, 'venue.view')).resolves.toBe(true);
    await expect(rbac.canAccess(tenantId, employeeId, 'pos.tables.manage')).resolves.toBe(false);
  });
});
