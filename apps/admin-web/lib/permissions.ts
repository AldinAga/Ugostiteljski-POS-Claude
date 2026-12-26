/**
 * Permission keys.
 *
 * Every key below is copied verbatim from the cloud-api permission catalog
 * (`PERMISSION_DEFAULTS` in apps/cloud-api/src/database/seed.ts) and is
 * actually enforced by a `@RequirePermission(...)` decorator on the endpoint
 * this admin app calls. No key here is invented: if an endpoint carries no
 * `@RequirePermission`, it is NOT listed here and the UI does not gate it.
 *
 * The effective permission list for the signed-in employee comes from
 * `GET /auth/me` (AuthController.me -> RbacService.getEffectivePermissions),
 * which is the ONLY endpoint that returns it — `POST /auth/login` returns
 * `{ accessToken, expiresIn, employee }` and nothing about roles.
 *
 * UI gating is a usability layer, never the security boundary: the server
 * re-checks every one of these on every request via PermissionGuard.
 */
export const PERMISSIONS = {
  // analytics module
  ANALYTICS_REPORTS_VIEW: 'analytics.reports.view',
  // orders module — GET /orders/:id and /orders/:id/item-balances
  ORDERS_READ: 'orders.read',
  ANALYTICS_REPORTS_EXPORT: 'analytics.reports.export',
  // owner module — OwnerController (/owner/dashboard, /owner/analytics/revenue)
  // guards both routes with this key, under `@RequireModule('analytics')`.
  OWNER_DASHBOARD_VIEW: 'owner.dashboard.view',
  // tenancy module
  TENANCY_USERS_MANAGE: 'tenancy.users.manage',
  TENANCY_ROLES_MANAGE: 'tenancy.roles.manage',
  TENANCY_MODULES_MANAGE: 'tenancy.modules.manage',
  // LocationController/TenantController guard writes with `settings.manage`
  // (NOT `tenancy.locations.manage`, which exists in the catalog but is not
  // referenced by any controller).
  SETTINGS_MANAGE: 'settings.manage',
  // catalog module — CatalogController guards every write with this key.
  CATALOG_MANAGE: 'catalog.manage',
  // inventory module
  INVENTORY_SETTINGS_MANAGE: 'inventory.settings.manage',
  INVENTORY_ITEM_CREATE: 'inventory.item.create',
  INVENTORY_ITEM_UPDATE: 'inventory.item.update',
  INVENTORY_ITEM_DEACTIVATE: 'inventory.item.deactivate',
  INVENTORY_OPENING_BALANCE_CREATE: 'inventory.opening_balance.create',
  INVENTORY_ADJUSTMENT_CREATE: 'inventory.adjustment.create',
  // procurement module
  PROCUREMENT_SUPPLIER_CREATE: 'procurement.supplier.create',
  PROCUREMENT_SUPPLIER_UPDATE: 'procurement.supplier.update',
  PROCUREMENT_PO_CREATE: 'procurement.po.create',
  PROCUREMENT_PO_SUBMIT: 'procurement.po.submit',
  PROCUREMENT_PO_CANCEL: 'procurement.po.cancel',
  PROCUREMENT_GOODS_RECEIPT_CREATE: 'procurement.goods_receipt.create',
  PROCUREMENT_GOODS_RECEIPT_POST: 'procurement.goods_receipt.post',
  // shifts module — ShiftController guards manager-facing routes
  // (list/labor-summary/force-close/cash-sessions) with this key.
  WORK_SHIFTS_MANAGE: 'work_shifts.manage',
  // notifications module — NotificationsController guards notification-rules
  // AND notification-webhook-endpoints (outbound webhook CRUD) with this key.
  NOTIFICATIONS_RULES_MANAGE: 'notifications.rules.manage',
  // Read keys from the fail-closed round (cloud-api migration 0032). Custom roles
  // get them implicitly from related keys (cloud-api implied-permissions.ts);
  // they are listed here so an owner can see and grant them.
  CATALOG_VIEW: 'catalog.view',
  VENUE_VIEW: 'venue.view',
  AUDIT_VIEW: 'audit.view',
  KDS_ORDERS_VIEW: 'kds.orders.view',
  INVENTORY_STOCK_READ: 'inventory.stock.read',
  POS_TABLES_MANAGE: 'pos.tables.manage',
} as const;

/** Serbian labels and groups for the read keys above, for role editing UIs. */
export const PERMISSION_LABELS: Partial<Record<PermissionKey, { group: string; label: string }>> = {
  'catalog.view': { group: 'Katalog', label: 'Pregled menija (kategorije, proizvodi)' },
  'venue.view': { group: 'Objekat', label: 'Pregled lokacija, sala i stolova' },
  'pos.tables.manage': { group: 'Objekat', label: 'Status stola i QR kod za goste' },
  'kds.orders.view': { group: 'Kuhinja', label: 'Pregled KDS table i porudžbina' },
  'inventory.stock.read': { group: 'Magacin', label: 'Pregled stanja zaliha' },
  'audit.view': { group: 'Administracija', label: 'Pregled i izvoz dnevnika aktivnosti' },
};

export type PermissionKey = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

/**
 * Deny by default. An employee with no roles resolves to `[]` server-side
 * (RbacService.getEffectivePermissions returns an empty array when the
 * employee has no role rows), so an empty list must mean "no access" — never
 * "not loaded yet, assume yes".
 *
 * `'*'` is not something cloud-api ever returns (owner/admin system roles are
 * expanded into the full explicit key list server-side); it is accepted here
 * only so a future wildcard grant does not silently lock everyone out.
 */
export function hasPermission(
  permissions: readonly string[] | null | undefined,
  required: string
): boolean {
  if (!permissions || permissions.length === 0) return false;
  return permissions.includes('*') || permissions.includes(required);
}

/** True when the caller holds at least one of `required` (empty list => open). */
export function hasAnyPermission(
  permissions: readonly string[] | null | undefined,
  required: readonly string[]
): boolean {
  if (required.length === 0) return true;
  return required.some((key) => hasPermission(permissions, key));
}
