import * as schema from '../../src/database/schema';
import { AuthController } from '../../src/modules/auth/auth.controller';
import { RbacService } from '../../src/modules/auth/rbac.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

const KEY = 'fiscal.training.manage';

/**
 * The till shows the training switch from user.permissions of GET /auth/me (login itself returns no
 * permission list). Real SQL: the owner gets the key, the admin, a custom manager and a role that
 * was explicitly granted the key do not.
 */
describe('fiscal.training.manage in GET /auth/me (real Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  beforeAll(async () => {
    db = await getPostgresTestDb();
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function employeeWith(role: { name: string; isSystem: boolean; permissions?: object }) {
    const suffix = `tp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: `t-${suffix}` })
      .returning();
    const [r] = await db
      .insert(schema.roles)
      .values({ tenantId: tenant.id, ...role, permissions: role.permissions ?? {} })
      .returning();
    const [emp] = await db
      .insert(schema.employees)
      .values({ tenantId: tenant.id, firstName: 'A', lastName: 'B' })
      .returning();
    await db.insert(schema.employeeRoles).values({ employeeId: emp.id, roleId: r.id });
    return { tenantId: tenant.id as string, employeeId: emp.id as string };
  }

  /** The real me() handler with the real RbacService; only the unrelated services are stubs. */
  const me = async (who: { tenantId: string; employeeId: string }) => {
    const self = {
      rbacService: new RbacService(db),
      employeeService: {
        findById: async () => ({
          id: who.employeeId,
          firstName: 'A',
          lastName: 'B',
          email: null,
          tenantId: who.tenantId,
        }),
        isDemoTenant: async () => false,
      },
      csrfService: { issue: () => 'csrf' },
    };
    return (AuthController.prototype.me as any).call(self, { ...who, jti: 'j' });
  };

  it('the owner is told they hold it', async () => {
    const out = await me(await employeeWith({ name: 'owner', isSystem: true }));
    expect(out.permissions).toContain(KEY);
  });

  it('the admin, who otherwise has everything, is not', async () => {
    const out = await me(await employeeWith({ name: 'admin', isSystem: true }));
    expect(out.permissions).not.toContain(KEY);
    expect(out.permissions.length).toBeGreaterThan(10);
  });

  it('a manager is not, even when the role was granted the key by hand', async () => {
    const out = await me(
      await employeeWith({
        name: 'Manager',
        isSystem: false,
        permissions: { [KEY]: true, 'orders.read': true },
      })
    );
    expect(out.permissions).toContain('orders.read');
    expect(out.permissions).not.toContain(KEY);
  });
});
