import { sql, type SQL } from 'drizzle-orm';

/**
 * WHY A REGISTRY OF EVERY TABLE, NOT A LIST OF WHAT RESET DELETES.
 *
 * A reset that walks a hand-kept "delete these" list silently leaks the first
 * table someone adds without updating it — the demo keeps stale rows, or worse,
 * a later author "fixes" it with an unscoped DELETE. Here every table in the
 * public schema must be classified, and demo-table-policy.postgres.spec.ts
 * compares this object against information_schema: a new table fails the build
 * until its author decides global / preserve / reset.
 *
 * - global:   not tenant data at all; reset and delete never touch it.
 * - preserve: tenant identity that must survive reset (spec §3.3: devices and
 *             pairing keep the demo till working; location id and the demo licence
 *             keep logins valid). Only deleted by teardown.
 * - reset:    business data, deleted and regenerated on every reset.
 *
 * Every DELETE is scoped through `tenantScopeSql`, which follows `scope` up to a
 * `tenant_id = $1` predicate, so no statement can reach another tenant's rows.
 */
export type DemoScope =
  { via: 'self' } | { via: 'tenant_id' } | { via: 'parent'; column: string; parent: string };

export type DemoTablePolicy =
  | { kind: 'global'; reason: string }
  | { kind: 'preserve'; scope: DemoScope; reason: string }
  | { kind: 'reset'; scope: DemoScope };

const T = { via: 'tenant_id' } as const;
const child = (column: string, parent: string): DemoScope => ({ via: 'parent', column, parent });
const reset = (scope: DemoScope = T): DemoTablePolicy => ({ kind: 'reset', scope });
const preserve = (reason: string, scope: DemoScope = T): DemoTablePolicy => ({
  kind: 'preserve',
  scope,
  reason,
});
const global = (reason: string): DemoTablePolicy => ({ kind: 'global', reason });

export const DEMO_TABLE_POLICY: Readonly<Record<string, DemoTablePolicy>> = {
  // --- global (platform-wide, no tenant) ---
  permissions: global('permission key catalog'),
  device_update_channel_versions: global('release channel catalog'),
  gateway_announcements: global('LAN discovery by public ip, short-lived, no tenant column'),
  crash_reports: global('anonymous client crash ingest, no tenant column'),
  parent_feed_skipped: global('feed rows given up on, parent bookkeeping, not tenant data'),
  parent_feed_cursor: global('how far the parent change feed was read, not tenant data'),

  // --- preserve (identity; survives reset, removed only by teardown) ---
  tenants: preserve('the demo tenant itself', { via: 'self' }),
  legal_entities: preserve('location.legal_entity_id is RESTRICT; identity'),
  locations: preserve('device, KDS and login config point at this id'),
  devices: preserve('spec §3.3: a paired gateway keeps working after reset'),
  device_pairing_codes: preserve('spec §3.3: pairing survives reset'),
  terminal_pairing_requests: preserve(
    'spec §3.3: pairing survives reset; an approved request points at a device that survives too'
  ),
  tenant_module_settings: preserve("the restaurant's own module switches, not demo content"),
  tenant_licence_state: preserve(
    'keeps logins licensed across resets (demo licence, see demo-licence.ts)'
  ),
  location_module_settings: preserve('module config, not demo content'),
  notification_rules: preserve('alert configuration, not demo content'),
  audit_logs: preserve(
    'history of what operators did, incl. resets; kept even by teardown (FK is SET NULL)'
  ),

  // --- reset, scoped by tenant_id ---
  idempotency_keys: reset(),
  sync_inbox_events: reset(),
  fiscal_documents: reset(),
  fiscal_location_settings: reset(),
  roles: reset(),
  employees: reset(),
  tax_profiles: reset(),
  categories: reset(),
  products: reset(),
  modifier_groups: reset(),
  price_lists: reset(),
  orders: reset(),
  payment_methods: reset(),
  payments: reset(),
  cash_sessions: reset(),
  discounts: reset(),
  shift_roster_entries: reset(),
  shifts: reset(),
  kitchen_stations: reset(),
  production_tickets: reset(),
  units_of_measure: reset(),
  warehouses: reset(),
  suppliers: reset(),
  inventory_products: reset(),
  inventory_levels: reset(),
  inventory_movements: reset(),
  purchase_orders: reset(),
  stock_receipts: reset(),
  stock_counts: reset(),
  product_ingredients: reset(),
  notification_events: reset(),
  notification_deliveries: reset(),
  // Outbound/inbound integration config of a demo must not outlive a reset: a webhook URL or a
  // delivery-platform secret someone typed into the demo would otherwise keep firing at (or accepting
  // events from) a real endpoint. The demo scenario writes none, so a reset leaves them empty.
  notification_webhook_endpoints: reset(),
  delivery_platform_configs: reset(),
  // Both FK employees ON DELETE CASCADE, but reset deletes them explicitly by
  // their own tenant_id (before employees) rather than relying on the cascade.
  notification_preferences: reset(),
  push_tokens: reset(),
  guest_requests: reset(),
  mcp_api_keys: reset(),

  // --- reset, scoped through the parent FK ---
  areas: reset(child('location_id', 'locations')),
  tables: reset(child('area_id', 'areas')),
  employee_roles: reset(child('employee_id', 'employees')),
  onboarding_steps: reset(),
  role_permissions: reset(child('role_id', 'roles')),
  product_variants: reset(child('product_id', 'products')),
  modifiers: reset(child('group_id', 'modifier_groups')),
  product_modifier_groups: reset(child('product_id', 'products')),
  price_list_items: reset(child('price_list_id', 'price_lists')),
  order_items: reset(child('order_id', 'orders')),
  order_item_modifiers: reset(child('order_item_id', 'order_items')),
  order_status_history: reset(child('order_id', 'orders')),
  payment_allocations: reset(child('payment_id', 'payments')),
  cash_movements: reset(child('cash_session_id', 'cash_sessions')),
  production_ticket_items: reset(child('production_ticket_id', 'production_tickets')),
  purchase_order_lines: reset(child('purchase_order_id', 'purchase_orders')),
  stock_receipt_lines: reset(child('stock_receipt_id', 'stock_receipts')),
  stock_count_lines: reset(child('stock_count_id', 'stock_counts')),
  // COGS snapshot (migration 0058): business data derived from demo sales, regenerated with them.
  // Gap between an offline sale price and the catalog price (migration 0069): derived from demo
  // sales, reset with them. Written before order_items in the delete order below.
  order_price_differences: reset(),
  order_item_cogs: reset(),
  order_item_cogs_lines: reset(),
};

/**
 * Children before parents, and every RESTRICT FK's referencing table before the
 * referenced one (payments before orders, shifts before employees, tickets before
 * kitchen_stations, movements before inventory_products/warehouses, products
 * before units_of_measure). A wrong order fails loudly with an FK violation in
 * the Postgres tier; it can never delete another tenant's rows.
 */
export const DEMO_RESET_DELETE_ORDER: readonly string[] = [
  'guest_requests',
  'production_ticket_items',
  'production_tickets',
  'discounts',
  'payment_allocations',
  'cash_movements',
  'payments',
  'cash_sessions',
  'order_item_cogs_lines',
  'order_item_cogs',
  'order_item_modifiers',
  'order_status_history',
  'order_price_differences',
  'order_items',
  'orders',
  'notification_deliveries',
  'notification_webhook_endpoints',
  'delivery_platform_configs',
  'notification_events',
  'notification_preferences',
  'push_tokens',
  'mcp_api_keys',
  'shift_roster_entries',
  'shifts',
  'idempotency_keys',
  'sync_inbox_events',
  'fiscal_documents',
  'fiscal_location_settings',
  'inventory_movements',
  'stock_receipt_lines',
  'stock_receipts',
  'stock_count_lines',
  'stock_counts',
  'purchase_order_lines',
  'purchase_orders',
  'product_ingredients',
  'inventory_levels',
  'inventory_products',
  'units_of_measure',
  'warehouses',
  'suppliers',
  'kitchen_stations',
  'price_list_items',
  'price_lists',
  'product_modifier_groups',
  'product_variants',
  'modifiers',
  'modifier_groups',
  'products',
  'categories',
  'tax_profiles',
  'payment_methods',
  'employee_roles',
  'role_permissions',
  'onboarding_steps',
  'employees',
  'roles',
  'tables',
  'areas',
];

/** Teardown of a demo tenant after its business data is purged; `tenants` goes last, separately. */
export const DEMO_TEARDOWN_DELETE_ORDER: readonly string[] = [
  // Before devices: a request references its gateway and the terminal it produced.
  'terminal_pairing_requests',
  'devices',
  'device_pairing_codes',
  'location_module_settings',
  'tenant_module_settings',
  'tenant_licence_state',
  'notification_rules',
  'locations',
  'legal_entities',
];

/**
 * Preserve-class tables teardown deliberately leaves behind. audit_logs records
 * who reset and who deleted the demo — including the teardown itself — and its
 * tenant_id/location_id FKs are ON DELETE SET NULL, so the rows outlive the tenant.
 */
export const DEMO_TEARDOWN_RETAINED: readonly string[] = ['audit_logs'];

/**
 * The WHERE predicate that confines a statement on `table` to one tenant. Table
 * and column names come only from DEMO_TABLE_POLICY (compile-time constants),
 * never from a request; the tenant id is always a bound parameter. Every column
 * is qualified with its table name so a nested subquery can never resolve an
 * unqualified `id`/`tenant_id` against the outer table.
 */
export function tenantScopeSql(table: string, tenantId: string): SQL {
  const policy = DEMO_TABLE_POLICY[table];
  if (!policy || policy.kind === 'global') {
    throw new Error(`Table ${table} has no tenant scope`);
  }
  const col = (c: string) => sql`${sql.identifier(table)}.${sql.identifier(c)}`;
  const scope = policy.scope;
  if (scope.via === 'self') return sql`${col('id')} = ${tenantId}`;
  if (scope.via === 'tenant_id') return sql`${col('tenant_id')} = ${tenantId}`;
  const parent = sql.identifier(scope.parent);
  return sql`${col(scope.column)} in (select ${parent}.${sql.identifier('id')} from ${parent} where ${tenantScopeSql(
    scope.parent,
    tenantId
  )})`;
}
