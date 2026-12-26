import { describe, expect, it } from 'vitest';
import { activeHref, navigation, visibleNavigation } from '../DashboardSidebar';

// Permission sets as /auth/me returns them. The cashier set is the seed's
// "Kasir" role after migration 0032; the owner set is every key, which is how
// RbacService expands the owner system role.
const CASHIER = [
  'orders.create',
  'orders.read',
  'orders.add_item',
  'orders.send',
  'orders.cancel_sent_item',
  'orders.cancel_order',
  'payments.create',
  'payments.view',
  'cash_shifts.open',
  'cash_shifts.close',
  'cash_shifts.cash_in',
  'work_shifts.clock',
  'roster.view',
  'catalog.view',
  'venue.view',
  'pos.tables.manage',
];
const OWNER = [
  ...new Set([
    ...CASHIER,
    'inventory.stock.read',
    'owner.dashboard.view',
    'tenancy.users.manage',
    'analytics.reports.view',
    'settings.manage',
    'tenancy.modules.manage',
    'tenancy.roles.manage',
  ]),
];

const names = (perms: string[]) => visibleNavigation(perms).map((i) => i.name);

describe('admin-web sidebar gating', () => {
  it('hides inventory, procurement and admin pages from a cashier', () => {
    const visible = names(CASHIER);
    for (const hidden of [
      'Artikli',
      'Jedinice mere',
      'Lager',
      'Magacin',
      'Nabava',
      'Zaposleni',
      'Izveštaji',
      'Postavke',
      'Poređenje lokacija',
      'Povezivanje restorana',
    ]) {
      expect(visible, hidden).not.toContain(hidden);
    }
    // What the cashier's role does read: the menu and the floor plan.
    expect(visible).toEqual(['Nadzorna ploča', 'Lokacije', 'Katalog', 'Raspored stolova']);
  });

  it('shows the owner every item', () => {
    expect(names(OWNER)).toEqual(navigation.map((i) => i.name));
    expect(navigation.length).toBeGreaterThanOrEqual(13);
  });

  it('gates every item except the dashboard on a real key', () => {
    const ungated = navigation.filter((i) => (i.anyOf ?? []).length === 0).map((i) => i.name);
    expect(ungated).toEqual(['Nadzorna ploča']);
  });

  it('lists Licenca only for tenancy.modules.manage', () => {
    expect(names(OWNER)).toContain('Licenca');
    expect(names(CASHIER)).not.toContain('Licenca');
    expect(names(['settings.manage'])).not.toContain('Licenca');
  });

  it('lists MCP ključevi only for tenancy.roles.manage, the key the owner-only routes carry', () => {
    expect(names(OWNER)).toContain('MCP ključevi');
    expect(names(CASHIER)).not.toContain('MCP ključevi');
    expect(names(['settings.manage', 'tenancy.modules.manage'])).not.toContain('MCP ključevi');
  });

  it('an employee with no permissions sees only the dashboard', () => {
    expect(names([])).toEqual(['Nadzorna ploča']);
  });
});

describe('admin-web sidebar highlight', () => {
  it('marks only the most specific item for a nested page', () => {
    expect(activeHref('/locations/connect', navigation)).toBe('/locations/connect');
    expect(activeHref('/locations', navigation)).toBe('/locations');
    expect(activeHref('/locations/abc', navigation)).toBe('/locations');
    expect(activeHref('/', navigation)).toBe('/');
  });
});
