/**
 * Read permissions a custom role gets implicitly from the keys it is given.
 *
 * The fail-closed round (migration 0032) put permissions on routes that every
 * employee used to reach: the menu, the floor plan, the KDS board, stock levels,
 * the audit log. Migration 0032 granted those keys to roles that existed then;
 * this is the same rule for roles created or edited afterwards, so an owner who
 * builds a "Konobar 2" role with orders.create/orders.read gets a working POS
 * without having to know that the table map needs venue.view.
 *
 * Keep it in step with 0032's grant rules. Only READ keys are ever implied, and
 * an explicit `false` in the role's blob always wins, so an owner can still
 * withhold one.
 */
const RULES: Array<{ when: (key: string) => boolean; grants: string[] }> = [
  {
    when: (k) => k === 'orders.create' || k === 'orders.read',
    grants: ['catalog.view', 'venue.view'],
  },
  { when: (k) => k === 'orders.read' || k === 'settings.manage', grants: ['pos.tables.manage'] },
  { when: (k) => k.startsWith('kds.') && k !== 'kds.orders.view', grants: ['kds.orders.view'] },
  {
    when: (k) =>
      (k.startsWith('inventory.') && k !== 'inventory.stock.read') || k.startsWith('procurement.'),
    grants: ['inventory.stock.read'],
  },
  {
    when: (k) => k === 'tenancy.users.manage' || k === 'tenancy.roles.manage',
    grants: ['audit.view'],
  },
];

export function impliedBy(key: string): string[] {
  return [...new Set(RULES.filter((r) => r.when(key)).flatMap((r) => r.grants))];
}

export function withImpliedPermissions(
  permissions: Record<string, unknown>
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...permissions };
  for (const [key, value] of Object.entries(permissions)) {
    if (value !== true) continue;
    for (const implied of impliedBy(key)) {
      if (!(implied in result)) result[implied] = true;
    }
  }
  return result;
}
