import { roleSpecs, type SeedRoleSpec } from '../../../database/seed-role-specs';
import { DEMO_ROLES } from './demo-menu';

/**
 * DEMO_ROLES (demo-menu.ts) inserts role rows directly for demo tenants,
 * bypassing seed.ts and migration 0032 entirely (see the comment above
 * DEMO_ROLES). It must therefore carry, by hand, the exact same permission
 * set a real tenant ends up with: seed.ts's roleSpecs plus whatever migration
 * 0032 additionally grants that role. This test recomputes that expected set
 * from the two real sources instead of a hardcoded list, so it breaks the
 * moment either source drifts from DEMO_ROLES.
 *
 * Mirrors 0032_fail_closed_route_permissions.sql's five grant blocks. Keep
 * this in step with that file if it changes.
 */
function migration0032Additions(role: SeedRoleSpec): string[] {
  const perms = new Set(role.perms);
  const additions = new Set<string>();

  // catalog.view: granted to every role that existed when 0032 ran.
  additions.add('catalog.view');

  // venue.view: every role except the QR-guest identity.
  if (role.name !== 'QR Gost') additions.add('venue.view');

  // pos.tables.manage: roles that already read orders or manage settings.
  if (perms.has('orders.read') || perms.has('settings.manage')) {
    additions.add('pos.tables.manage');
  }

  // audit.view: roles that already administer employees or roles.
  if (perms.has('tenancy.users.manage') || perms.has('tenancy.roles.manage')) {
    additions.add('audit.view');
  }

  // inventory.stock.read: roles that already touch inventory or procurement.
  if (
    [...perms].some(
      (k) =>
        (k.startsWith('inventory.') && k !== 'inventory.stock.read') || k.startsWith('procurement.')
    )
  ) {
    additions.add('inventory.stock.read');
  }

  // kds.orders.view: roles that already hold another kds.* permission.
  if ([...perms].some((k) => k.startsWith('kds.') && k !== 'kds.orders.view')) {
    additions.add('kds.orders.view');
  }

  return [...additions];
}

describe('DEMO_ROLES matches seed.ts roleSpecs + migration 0032 grants', () => {
  const expectedByKey = new Map(
    roleSpecs.map((r) => [r.key, new Set([...r.perms, ...migration0032Additions(r)])])
  );

  it('covers the same role keys as seed.ts roleSpecs', () => {
    expect(new Set(DEMO_ROLES.map((r) => r.key))).toEqual(new Set(roleSpecs.map((r) => r.key)));
  });

  for (const demoRole of DEMO_ROLES) {
    it(`role "${demoRole.key}" carries exactly what seed.ts + migration 0032 grant it`, () => {
      const expected = expectedByKey.get(demoRole.key);
      if (!expected) throw new Error(`seed.ts has no roleSpec for demo role "${demoRole.key}"`);

      const actual = new Set(demoRole.permissions);

      const missing = [...expected].filter((k) => !actual.has(k));
      expect({ role: demoRole.key, missingKeys: missing }).toEqual({
        role: demoRole.key,
        missingKeys: [],
      });

      const extra = [...actual].filter((k) => !expected.has(k));
      expect({ role: demoRole.key, extraKeys: extra }).toEqual({
        role: demoRole.key,
        extraKeys: [],
      });
    });
  }
});
