/**
 * Module Registry
 *
 * Static catalogue of every module in the Ugostiteljski POS system.
 * This is Phase 0: a fixed, versioned set of modules used to seed tenant
 * configuration, entitlement checks, and surface routing.
 *
 * The registry is intentionally read-only. A module is added by shipping a new
 * definition here; it cannot be mutated at runtime.
 */

import { ModuleConfig, ModuleKey } from './types';

/**
 * All modules in the system, keyed by their immutable `key`.
 *
 * Dependencies describe ordering only: a module is only considered enabled if
 * every dependency is also enabled. Cycles are rejected at load time by
 * {@link assertNoCycles} (see {@link validateModuleConfig}).
 */
export const ALL_MODULES: Record<ModuleKey, ModuleConfig> = {
  identity: {
    key: 'identity',
    name: 'Identity & Access',
    dependencies: ['tenancy'],
    surfaces: ['web', 'mobile'],
    central_control_allowed: true,
    tenant_toggle_allowed: true,
    location_override_allowed: false,
  },

  tenancy: {
    key: 'tenancy',
    name: 'Multi-Tenancy',
    dependencies: [],
    surfaces: ['web'],
    central_control_allowed: true,
    tenant_toggle_allowed: false,
    location_override_allowed: false,
  },

  devices: {
    key: 'devices',
    name: 'Devices',
    dependencies: ['identity', 'tenancy'],
    surfaces: ['web', 'edge'],
    central_control_allowed: true,
    tenant_toggle_allowed: true,
    location_override_allowed: true,
  },

  modules: {
    key: 'modules',
    name: 'Module Management',
    dependencies: ['tenancy'],
    surfaces: ['web'],
    central_control_allowed: true,
    tenant_toggle_allowed: false,
    location_override_allowed: false,
  },

  subscription: {
    key: 'subscription',
    name: 'Subscription & Billing',
    dependencies: ['tenancy'],
    surfaces: ['web'],
    central_control_allowed: true,
    tenant_toggle_allowed: false,
    location_override_allowed: false,
  },

  catalog: {
    key: 'catalog',
    name: 'Menu & Catalog',
    dependencies: ['identity'],
    surfaces: ['web', 'mobile', 'edge'],
    central_control_allowed: true,
    tenant_toggle_allowed: true,
    location_override_allowed: true,
  },

  orders: {
    key: 'orders',
    name: 'Orders',
    dependencies: ['catalog', 'identity'],
    surfaces: ['web', 'mobile', 'edge'],
    central_control_allowed: true,
    tenant_toggle_allowed: true,
    location_override_allowed: true,
  },

  payments: {
    key: 'payments',
    name: 'Payments',
    dependencies: ['orders'],
    surfaces: ['web', 'edge'],
    central_control_allowed: true,
    tenant_toggle_allowed: true,
    location_override_allowed: true,
  },

  cash: {
    key: 'cash',
    name: 'Cash Drawer',
    dependencies: ['payments', 'identity'],
    surfaces: ['edge'],
    central_control_allowed: true,
    tenant_toggle_allowed: true,
    location_override_allowed: true,
  },

  receipts: {
    key: 'receipts',
    name: 'Receipts',
    dependencies: ['orders', 'payments'],
    surfaces: ['web', 'edge'],
    central_control_allowed: true,
    tenant_toggle_allowed: true,
    location_override_allowed: true,
  },

  production: {
    key: 'production',
    name: 'Kitchen Production',
    dependencies: ['orders', 'catalog'],
    surfaces: ['web', 'mobile', 'edge'],
    central_control_allowed: true,
    tenant_toggle_allowed: true,
    location_override_allowed: true,
  },

  inventory: {
    key: 'inventory',
    name: 'Inventory',
    dependencies: ['catalog'],
    surfaces: ['web', 'mobile', 'edge'],
    central_control_allowed: true,
    tenant_toggle_allowed: true,
    location_override_allowed: true,
  },

  procurement: {
    key: 'procurement',
    name: 'Procurement & Supply',
    dependencies: ['inventory', 'catalog'],
    surfaces: ['web', 'mobile'],
    central_control_allowed: true,
    tenant_toggle_allowed: true,
    location_override_allowed: true,
  },

  fiscalization: {
    key: 'fiscalization',
    name: 'Fiscalization & Compliance',
    dependencies: ['receipts', 'payments'],
    surfaces: ['edge'],
    central_control_allowed: true,
    tenant_toggle_allowed: false,
    location_override_allowed: true,
  },

  analytics: {
    key: 'analytics',
    name: 'Analytics & Reports',
    dependencies: ['orders', 'catalog'],
    surfaces: ['web', 'mobile'],
    central_control_allowed: true,
    tenant_toggle_allowed: true,
    location_override_allowed: false,
  },

  notifications: {
    key: 'notifications',
    name: 'Notifications',
    dependencies: ['identity'],
    surfaces: ['web', 'mobile'],
    central_control_allowed: true,
    tenant_toggle_allowed: true,
    location_override_allowed: false,
  },

  audit: {
    key: 'audit',
    name: 'Audit Trail',
    dependencies: ['identity'],
    surfaces: ['web'],
    central_control_allowed: true,
    tenant_toggle_allowed: false,
    location_override_allowed: false,
  },

  // Third-party delivery marketplace integrations (Wolt, Glovo). Depends on `orders` because
  // an inbound platform order is created through OrderService exactly like a QR/staff order --
  // this module only maps and authenticates the inbound webhook, never re-implements order
  // creation. Off by default per tenant (tenant_toggle_allowed) until real platform credentials
  // exist for that tenant.
  delivery: {
    key: 'delivery',
    name: 'Delivery Platforms (Wolt/Glovo)',
    dependencies: ['orders', 'catalog'],
    surfaces: ['web', 'edge'],
    central_control_allowed: true,
    tenant_toggle_allowed: true,
    location_override_allowed: true,
  },
};

/**
 * Ordered list of every module key. Order mirrors declaration order and is
 * useful for deterministic iteration in tests and UI.
 */
export const MODULE_KEYS: readonly ModuleKey[] = Object.keys(ALL_MODULES) as ModuleKey[];

/**
 * Looks up a module definition by key.
 *
 * @returns the module config, or `undefined` when the key is unknown.
 */
export function getModule(key: string): ModuleConfig | undefined {
  return ALL_MODULES[key as ModuleKey];
}

/**
 * Returns all module definitions, keyed by module key.
 *
 * The returned record is a fresh shallow copy so callers cannot mutate the
 * canonical registry. Use {@link getModule} for single lookups.
 */
export function getAllModules(): Record<ModuleKey, ModuleConfig> {
  return { ...ALL_MODULES };
}

/**
 * Returns the keys of modules that the given module depends on.
 *
 * Returns an empty array when the key is unknown.
 */
export function getModuleDependencies(key: string): readonly ModuleKey[] {
  return getModule(key)?.dependencies ?? [];
}
