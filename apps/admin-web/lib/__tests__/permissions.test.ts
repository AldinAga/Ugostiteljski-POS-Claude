import { describe, expect, it } from 'vitest';
import { PERMISSIONS, PERMISSION_LABELS, hasAnyPermission, hasPermission } from '../permissions';

describe('hasPermission', () => {
  it('grants when the exact key is present', () => {
    expect(hasPermission(['tenancy.users.manage'], PERMISSIONS.TENANCY_USERS_MANAGE)).toBe(true);
  });

  it('denies when the key is absent', () => {
    expect(hasPermission(['analytics.reports.view'], PERMISSIONS.TENANCY_USERS_MANAGE)).toBe(false);
  });

  it('denies for an empty permission list (employee with no roles)', () => {
    expect(hasPermission([], PERMISSIONS.SETTINGS_MANAGE)).toBe(false);
  });

  it('denies when permissions are unknown (not yet loaded)', () => {
    expect(hasPermission(undefined, PERMISSIONS.SETTINGS_MANAGE)).toBe(false);
    expect(hasPermission(null, PERMISSIONS.SETTINGS_MANAGE)).toBe(false);
  });

  it('does not treat a prefix as a match', () => {
    // 'tenancy.users' must never satisfy 'tenancy.users.manage'.
    expect(hasPermission(['tenancy.users'], PERMISSIONS.TENANCY_USERS_MANAGE)).toBe(false);
    expect(hasPermission(['tenancy.users.manage.extra'], PERMISSIONS.TENANCY_USERS_MANAGE)).toBe(
      false
    );
  });

  it('honours a wildcard grant', () => {
    expect(hasPermission(['*'], PERMISSIONS.TENANCY_ROLES_MANAGE)).toBe(true);
  });
});

describe('hasAnyPermission', () => {
  it('grants when at least one key matches', () => {
    expect(
      hasAnyPermission(
        ['tenancy.modules.manage'],
        [PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.TENANCY_MODULES_MANAGE]
      )
    ).toBe(true);
  });

  it('denies when none match', () => {
    expect(
      hasAnyPermission(
        ['orders.create'],
        [PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.TENANCY_MODULES_MANAGE]
      )
    ).toBe(false);
  });

  it('treats an empty requirement list as unrestricted (endpoint has no @RequirePermission)', () => {
    expect(hasAnyPermission([], [])).toBe(true);
    expect(hasAnyPermission(undefined, [])).toBe(true);
  });
});

describe('PERMISSIONS catalog', () => {
  // Guards against a typo'd key silently hiding (or exposing) a control:
  // every value must exist in apps/cloud-api/src/database/seed.ts
  // PERMISSION_DEFAULTS.
  const CATALOG = new Set([
    'analytics.reports.view',
    'analytics.reports.export',
    'owner.dashboard.view',
    'catalog.manage',
    'tenancy.users.manage',
    'tenancy.roles.manage',
    'tenancy.modules.manage',
    'settings.manage',
    'inventory.settings.manage',
    'inventory.item.create',
    'inventory.item.update',
    'inventory.item.deactivate',
    'inventory.opening_balance.create',
    'inventory.adjustment.create',
    'procurement.supplier.create',
    'procurement.supplier.update',
    'procurement.po.create',
    'procurement.po.submit',
    'procurement.po.cancel',
    'procurement.goods_receipt.create',
    'procurement.goods_receipt.post',
    'work_shifts.manage',
    'notifications.rules.manage',
    'catalog.view',
    'venue.view',
    'audit.view',
    'kds.orders.view',
    'inventory.stock.read',
    'pos.tables.manage',
    'orders.read',
  ]);

  it('labels every fail-closed read key in Serbian', () => {
    for (const key of [
      PERMISSIONS.CATALOG_VIEW,
      PERMISSIONS.VENUE_VIEW,
      PERMISSIONS.AUDIT_VIEW,
      PERMISSIONS.KDS_ORDERS_VIEW,
      PERMISSIONS.INVENTORY_STOCK_READ,
      PERMISSIONS.POS_TABLES_MANAGE,
    ]) {
      expect(PERMISSION_LABELS[key]?.label, key).toBeTruthy();
    }
  });

  it('contains only real cloud-api permission keys', () => {
    for (const key of Object.values(PERMISSIONS)) {
      expect(CATALOG.has(key), `${key} is not a known cloud-api permission key`).toBe(true);
    }
  });
});
