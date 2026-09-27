import { impliedBy, withImpliedPermissions } from './implied-permissions';

describe('implied permissions for custom roles', () => {
  it('a role that can take orders can read the menu, the floor plan and table QR codes', () => {
    expect(withImpliedPermissions({ 'orders.create': true, 'orders.read': true })).toEqual({
      'orders.create': true,
      'orders.read': true,
      'catalog.view': true,
      'venue.view': true,
      'pos.tables.manage': true,
    });
  });

  it('orders.create alone implies the menu and floor plan but not table management', () => {
    expect(impliedBy('orders.create').sort()).toEqual(['catalog.view', 'venue.view']);
  });

  it('kitchen, stock and people-admin keys imply their read keys', () => {
    expect(impliedBy('kds.bump_ticket')).toContain('kds.orders.view');
    expect(impliedBy('inventory.adjustment.create')).toContain('inventory.stock.read');
    expect(impliedBy('procurement.po.create')).toContain('inventory.stock.read');
    expect(impliedBy('tenancy.users.manage')).toContain('audit.view');
  });

  it('a false entry implies nothing', () => {
    expect(withImpliedPermissions({ 'orders.create': false })).toEqual({ 'orders.create': false });
  });

  it('never implies anything from an unrelated key', () => {
    expect(impliedBy('analytics.reports.view')).toEqual([]);
    expect(withImpliedPermissions({})).toEqual({});
  });

  it('an explicit false for an implied key is kept (an owner may withhold it)', () => {
    expect(
      withImpliedPermissions({ 'orders.read': true, 'pos.tables.manage': false })[
        'pos.tables.manage'
      ]
    ).toBe(false);
  });
});
