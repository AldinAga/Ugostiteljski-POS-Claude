import { RbacService } from './rbac.service';

/**
 * fiscal.training.manage decides what counts as turnover and VAT, so the admin bypass and a
 * custom role's grant must not reach it: only the system role `owner` does.
 */
const KEY = 'fiscal.training.manage';

function rbacWith(roles: Array<{ name: string; isSystem: boolean; permissions?: any }>) {
  const roleRows = roles.map((r, i) => ({ id: `r${i}`, permissions: {}, ...r }));
  const catalog = [{ key: KEY }, { key: 'settings.manage' }];
  // joined role read -> roleRows; the catalog is awaited directly; role_permissions has no rows.
  const db = {
    select: () => ({
      from: () => ({
        innerJoin: () => ({ where: async () => roleRows }),
        where: async () => [],
        then: (resolve: (rows: unknown[]) => unknown) => resolve(catalog),
      }),
    }),
  };
  return new RbacService(db as any);
}

describe('owner-only permission fiscal.training.manage', () => {
  it('owner holds it', async () => {
    const rbac = rbacWith([{ name: 'Owner', isSystem: true }]);
    expect(await rbac.canAccess('t', 'e', KEY)).toBe(true);
    expect(await rbac.getEffectivePermissions('t', 'e')).toContain(KEY);
  });

  it('admin bypass does not reach it, but still gets the other keys', async () => {
    const rbac = rbacWith([{ name: 'Admin', isSystem: true }]);
    expect(await rbac.canAccess('t', 'e', KEY)).toBe(false);
    expect(await rbac.canAccess('t', 'e', 'settings.manage')).toBe(true);
    const keys = await rbac.getEffectivePermissions('t', 'e');
    expect(keys).not.toContain(KEY);
    expect(keys).toContain('settings.manage');
  });

  it('a custom role granted the key still does not hold it', async () => {
    const rbac = rbacWith([{ name: 'Manager', isSystem: false, permissions: { [KEY]: true } }]);
    expect(await rbac.canAccess('t', 'e', KEY)).toBe(false);
    expect(await rbac.getEffectivePermissions('t', 'e')).not.toContain(KEY);
  });
});
