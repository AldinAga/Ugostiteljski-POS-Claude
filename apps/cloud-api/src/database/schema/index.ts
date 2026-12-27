import {
  pgTable,
  type AnyPgColumn,
  uuid,
  varchar,
  text,
  jsonb,
  timestamp,
  boolean,
  integer,
  bigint,
  numeric,
  index,
  uniqueIndex,
  primaryKey,
  check,
  pgEnum,
} from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';

export const tenantStatusEnum = pgEnum('tenant_status', ['active', 'suspended', 'deleted']);
export const legalEntityTypeEnum = pgEnum('legal_entity_type', [
  'llc',
  'corporation',
  'sole_proprietorship',
  'partnership',
  'other',
]);
export const locationTypeEnum = pgEnum('location_type', [
  'restaurant',
  'cafe',
  'bar',
  'bakery',
  'food_truck',
  'catering',
  'other',
]);
export const areaTypeEnum = pgEnum('area_type', [
  'dining_room',
  'terrace',
  'bar',
  'private_room',
  'kitchen',
  'storage',
  'other',
]);
export const tableStatusEnum = pgEnum('table_status', [
  'available',
  'occupied',
  'reserved',
  'cleaning',
  'maintenance',
  'closed',
]);

export const tenants = pgTable(
  'tenants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: varchar('name', { length: 255 }).notNull(),
    slug: varchar('slug', { length: 100 }).notNull().unique(),
    branding: jsonb('branding').notNull().default({}),
    status: tenantStatusEnum('status').notNull().default('active'),
    // Feature #9 (migration 0033). Only a demo tenant may be reset/deleted by
    // DemoTenantService, and that check happens under a row lock.
    isDemo: boolean('is_demo').notNull().default(false),
    demoSeededAt: timestamp('demo_seeded_at', { withTimezone: true }),
    demoSeedVersion: integer('demo_seed_version'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    slugIdx: uniqueIndex('tenants_slug_idx').on(table.slug),
    statusIdx: index('tenants_status_idx').on(table.status),
  })
);

export const legalEntities = pgTable(
  'legal_entities',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 255 }).notNull(),
    type: legalEntityTypeEnum('type').notNull().default('llc'),
    taxId: varchar('tax_id', { length: 50 }),
    registrationNumber: varchar('registration_number', { length: 100 }),
    address: jsonb('address').notNull().default({}),
    contactEmail: varchar('contact_email', { length: 255 }),
    contactPhone: varchar('contact_phone', { length: 50 }),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index('legal_entities_tenant_idx').on(table.tenantId),
    defaultIdx: index('legal_entities_default_idx').on(table.tenantId, table.isDefault),
  })
);

export const locations = pgTable(
  'locations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    legalEntityId: uuid('legal_entity_id')
      .notNull()
      .references(() => legalEntities.id, { onDelete: 'restrict' }),
    name: varchar('name', { length: 255 }).notNull(),
    code: varchar('code', { length: 50 }).notNull(),
    type: locationTypeEnum('type').notNull().default('restaurant'),
    address: jsonb('address').notNull().default({}),
    timezone: varchar('timezone', { length: 50 }).notNull().default('Europe/Belgrade'),
    currency: varchar('currency', { length: 3 }).notNull().default('RSD'),
    language: varchar('language', { length: 10 }).notNull().default('sr-Latn'),
    settings: jsonb('settings').notNull().default({}),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index('locations_tenant_idx').on(table.tenantId),
    legalEntityIdx: index('locations_legal_entity_idx').on(table.legalEntityId),
    codeIdx: uniqueIndex('locations_code_tenant_idx').on(table.tenantId, table.code),
    activeIdx: index('locations_active_idx').on(table.tenantId, table.isActive),
  })
);

export const areas = pgTable(
  'areas',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 255 }).notNull(),
    code: varchar('code', { length: 50 }).notNull(),
    type: areaTypeEnum('type').notNull().default('dining_room'),
    displayOrder: integer('display_order').notNull().default(0),
    settings: jsonb('settings').notNull().default({}),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    locationIdx: index('areas_location_idx').on(table.locationId),
    codeIdx: uniqueIndex('areas_code_location_idx').on(table.locationId, table.code),
    activeIdx: index('areas_active_idx').on(table.locationId, table.isActive),
  })
);

export const tables = pgTable(
  'tables',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    areaId: uuid('area_id')
      .notNull()
      .references(() => areas.id, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
    name: varchar('name', { length: 100 }),
    capacity: integer('capacity').notNull().default(4),
    status: tableStatusEnum('status').notNull().default('available'),
    position: jsonb('position').notNull().default({}),
    settings: jsonb('settings').notNull().default({}),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    areaIdx: index('tables_area_idx').on(table.areaId),
    numberIdx: uniqueIndex('tables_number_area_idx').on(table.areaId, table.number),
    statusIdx: index('tables_status_idx').on(table.areaId, table.status),
    activeIdx: index('tables_active_idx').on(table.areaId, table.isActive),
  })
);

export const tenantRelations = relations(tenants, ({ many }) => ({
  legalEntities: many(legalEntities),
  locations: many(locations),
}));

export const legalEntityRelations = relations(legalEntities, ({ one, many }) => ({
  tenant: one(tenants, { fields: [legalEntities.tenantId], references: [tenants.id] }),
  locations: many(locations),
}));

export const locationRelations = relations(locations, ({ one, many }) => ({
  tenant: one(tenants, { fields: [locations.tenantId], references: [tenants.id] }),
  legalEntity: one(legalEntities, {
    fields: [locations.legalEntityId],
    references: [legalEntities.id],
  }),
  areas: many(areas),
}));

export const areaRelations = relations(areas, ({ one, many }) => ({
  location: one(locations, { fields: [areas.locationId], references: [locations.id] }),
  tables: many(tables),
}));

export const tableRelations = relations(tables, ({ one }) => ({
  area: one(areas, { fields: [tables.areaId], references: [areas.id] }),
}));

export const actorTypeEnum = pgEnum('actor_type', [
  'user',
  'employee',
  'system',
  'device',
  'integration',
]);

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'set null' }),
    actorType: actorTypeEnum('actor_type').notNull(),
    actorId: varchar('actor_id', { length: 100 }),
    action: varchar('action', { length: 150 }).notNull(),
    resourceType: varchar('resource_type', { length: 100 }),
    resourceId: varchar('resource_id', { length: 100 }),
    locationId: uuid('location_id').references(() => locations.id, { onDelete: 'set null' }),
    correlationId: varchar('correlation_id', { length: 100 }),
    requestId: varchar('request_id', { length: 100 }),
    before: jsonb('before'),
    after: jsonb('after'),
    metadata: jsonb('metadata'),
    ipAddress: varchar('ip_address', { length: 64 }),
    userAgent: varchar('user_agent', { length: 512 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantTimeIdx: index('audit_tenant_time_idx').on(table.tenantId, table.createdAt),
    actorIdx: index('audit_actor_idx').on(table.actorType, table.actorId, table.createdAt),
    correlationIdx: index('audit_correlation_idx').on(table.correlationId),
    resourceIdx: index('audit_resource_idx').on(table.resourceType, table.resourceId),
  })
);

export const auditLogRelations = relations(auditLogs, ({ one }) => ({
  tenant: one(tenants, { fields: [auditLogs.tenantId], references: [tenants.id] }),
  location: one(locations, { fields: [auditLogs.locationId], references: [locations.id] }),
}));

// ----------------------------------------------------------------------------
// Idempotency
// ----------------------------------------------------------------------------

export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    idempotencyKey: varchar('idempotency_key', { length: 255 }).notNull(),
    commandType: varchar('command_type', { length: 100 }).notNull(),
    requestHash: varchar('request_hash', { length: 64 }).notNull(),
    responseStatus: integer('response_status'),
    responseBody: jsonb('response_body'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantKeyIdx: uniqueIndex('idempotency_keys_tenant_key_idx').on(
      table.tenantId,
      table.idempotencyKey
    ),
  })
);

// ----------------------------------------------------------------------------
// Gateway -> Cloud sync inbox (Phase 0 §22/§24: cloud-side inbox/dedup for the
// Site Gateway transactional-outbox worker). `event_id` is the Gateway-issued
// outbox row id; the unique (tenant_id, event_id) constraint is the real dedup
// boundary — a redelivered event resolves as an idempotent "duplicate" ack here.
// ----------------------------------------------------------------------------

export const syncInboxEvents = pgTable(
  'sync_inbox_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    eventId: varchar('event_id', { length: 255 }).notNull(),
    gatewayId: varchar('gateway_id', { length: 255 }),
    aggregateType: varchar('aggregate_type', { length: 100 }).notNull(),
    aggregateId: varchar('aggregate_id', { length: 255 }).notNull(),
    eventType: varchar('event_type', { length: 100 }).notNull(),
    payload: jsonb('payload').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantEventIdx: uniqueIndex('sync_inbox_events_tenant_event_idx').on(
      table.tenantId,
      table.eventId
    ),
  })
);

// Subscriptions, plans, signed entitlement snapshots and POS's own operator accounts were
// dropped in migration 0038: restaurants and their licences now come from Centralni admin
// (tenant_licence_state, below).

// ----------------------------------------------------------------------------
// RBAC tables (roles, permissions, employees)
// ----------------------------------------------------------------------------

export const roles = pgTable(
  'roles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 100 }).notNull(),
    description: text('description'),
    isSystem: boolean('is_system').notNull().default(false),
    permissions: jsonb('permissions').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index('roles_tenant_idx').on(table.tenantId),
    nameIdx: index('roles_name_tenant_idx').on(table.tenantId, table.name),
  })
);

export const permissions = pgTable(
  'permissions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    key: varchar('key', { length: 150 }).notNull().unique(),
    module: varchar('module', { length: 100 }).notNull(),
    description: text('description'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    moduleIdx: index('permissions_module_idx').on(table.module),
  })
);

export const employees = pgTable(
  'employees',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id').references(() => locations.id, { onDelete: 'set null' }),
    userId: uuid('user_id'),
    email: varchar('email', { length: 255 }),
    firstName: varchar('first_name', { length: 100 }),
    lastName: varchar('last_name', { length: 100 }),
    phone: varchar('phone', { length: 50 }),
    employeeCode: varchar('employee_code', { length: 50 }),
    pinHash: varchar('pin_hash', { length: 255 }),
    // Keyed digest of (tenant, PIN) that PIN-only login searches on; see common/auth/pin-lookup.ts.
    // NULL until the employee's PIN is set again after migration 0040.
    pinLookup: varchar('pin_lookup', { length: 64 }),
    passwordHash: varchar('password_hash', { length: 255 }),
    isActive: boolean('is_active').notNull().default(true),
    hiredAt: timestamp('hired_at', { withTimezone: true }),
    // Null = no wage on file. The labor report must show "unknown", not treat
    // this as a free-of-cost hour — see shift-reporting.service.ts.
    hourlyRateMinor: integer('hourly_rate_minor'),
    // Set when the PIN, a role or the active flag changes. JwtAuthGuard refuses an access token
    // issued before it, so a token stolen before a reset cannot outlive the reset. NULL = never.
    credentialsChangedAt: timestamp('credentials_changed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index('employees_tenant_idx').on(table.tenantId),
    codeIdx: uniqueIndex('employees_code_tenant_idx').on(table.tenantId, table.employeeCode),
    emailIdx: uniqueIndex('employees_email_tenant_idx').on(table.tenantId, table.email),
    pinLookupIdx: uniqueIndex('employees_pin_lookup_tenant_idx').on(
      table.tenantId,
      table.pinLookup
    ),
    activeIdx: index('employees_active_idx').on(table.tenantId, table.isActive),
  })
);

export const employeeRoles = pgTable(
  'employee_roles',
  {
    employeeId: uuid('employee_id')
      .notNull()
      .references(() => employees.id, { onDelete: 'cascade' }),
    roleId: uuid('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: uniqueIndex('employee_roles_pk').on(table.employeeId, table.roleId),
    roleIdx: index('employee_roles_role_idx').on(table.roleId),
  })
);

// A sale made at the till's price while the catalog price had changed (0069). The cloud keeps the
// catalog price; the gap stays an open item until a manager writes it off (who and when recorded).
export const orderPriceDifferences = pgTable(
  'order_price_differences',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    orderItemId: uuid('order_item_id')
      .notNull()
      .references(() => orderItems.id, { onDelete: 'cascade' }),
    productName: varchar('product_name', { length: 255 }).notNull(),
    quantity: integer('quantity').notNull(),
    tillUnitPriceMinor: integer('till_unit_price_minor').notNull(),
    catalogUnitPriceMinor: integer('catalog_unit_price_minor').notNull(),
    // (catalog - till) * quantity: positive = the guest paid less than the bill now says.
    differenceMinor: integer('difference_minor').notNull(),
    status: varchar('status', { length: 20 }).notNull().default('open'),
    resolvedBy: uuid('resolved_by'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolutionNote: text('resolution_note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    itemIdx: uniqueIndex('order_price_differences_item_idx').on(table.orderItemId),
    tenantStatusIdx: index('order_price_differences_tenant_status_idx').on(
      table.tenantId,
      table.status,
      table.createdAt
    ),
    statusCheck: check(
      'order_price_differences_status_check',
      sql`${table.status} IN ('open', 'written_off')`
    ),
  })
);

// Automation keys (MCP). One row = one key of one restaurant, acting as the employee who made it.
// Only the SHA-256 of the key is stored; see docs/superpowers/specs/mcp-api-keys-design.md.
export const mcpApiKeys = pgTable(
  'mcp_api_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    employeeId: uuid('employee_id')
      .notNull()
      .references(() => employees.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 100 }).notNull(),
    keyPrefix: varchar('key_prefix', { length: 8 }).notNull(),
    keyHash: varchar('key_hash', { length: 64 }).notNull(),
    scope: varchar('scope', { length: 10 }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    hashIdx: uniqueIndex('mcp_api_keys_hash_idx').on(table.keyHash),
    tenantIdx: index('mcp_api_keys_tenant_idx').on(table.tenantId, table.createdAt),
    scopeChk: check('mcp_api_keys_scope_chk', sql`${table.scope} IN ('read', 'write')`),
  })
);

export const rolePermissions = pgTable(
  'role_permissions',
  {
    roleId: uuid('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    permissionKey: varchar('permission_key', { length: 150 }).notNull(),
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: uniqueIndex('role_permissions_pk').on(table.roleId, table.permissionKey),
    permIdx: index('role_permissions_key_idx').on(table.permissionKey),
  })
);

export const roleRelations = relations(roles, ({ one, many }) => ({
  tenant: one(tenants, { fields: [roles.tenantId], references: [tenants.id] }),
  employeeRoles: many(employeeRoles),
  rolePermissions: many(rolePermissions),
}));

export const permissionRelations = relations(permissions, () => ({}));

export const employeeRelations = relations(employees, ({ one, many }) => ({
  tenant: one(tenants, { fields: [employees.tenantId], references: [tenants.id] }),
  location: one(locations, { fields: [employees.locationId], references: [locations.id] }),
  employeeRoles: many(employeeRoles),
}));

export const employeeRoleRelations = relations(employeeRoles, ({ one }) => ({
  employee: one(employees, { fields: [employeeRoles.employeeId], references: [employees.id] }),
  role: one(roles, { fields: [employeeRoles.roleId], references: [roles.id] }),
}));

export const rolePermissionRelations = relations(rolePermissions, ({ one }) => ({
  role: one(roles, { fields: [rolePermissions.roleId], references: [roles.id] }),
}));

export type Tenant = typeof tenants.$inferSelect;
export type NewTenant = typeof tenants.$inferInsert;
export type LegalEntity = typeof legalEntities.$inferSelect;
export type NewLegalEntity = typeof legalEntities.$inferInsert;
export type Location = typeof locations.$inferSelect;
export type NewLocation = typeof locations.$inferInsert;
export type Area = typeof areas.$inferSelect;
export type NewArea = typeof areas.$inferInsert;
export type Table = typeof tables.$inferSelect;
export type NewTable = typeof tables.$inferInsert;
export type AuditLog = typeof auditLogs.$inferSelect;
export type NewAuditLog = typeof auditLogs.$inferInsert;
export type Role = typeof roles.$inferSelect;
export type NewRole = typeof roles.$inferInsert;
export type Permission = typeof permissions.$inferSelect;
export type NewPermission = typeof permissions.$inferInsert;
export type Employee = typeof employees.$inferSelect;
export type NewEmployee = typeof employees.$inferInsert;
export type EmployeeRole = typeof employeeRoles.$inferSelect;
export type NewEmployeeRole = typeof employeeRoles.$inferInsert;
export type RolePermission = typeof rolePermissions.$inferSelect;
export type NewRolePermission = typeof rolePermissions.$inferInsert;

// ----------------------------------------------------------------------------
// Phase 2 — Catalog
// ----------------------------------------------------------------------------

export const taxRateTypeEnum = pgEnum('tax_rate_type', ['standard', 'reduced', 'zero', 'exempt']);
export const productStatusEnum = pgEnum('product_status', ['active', 'inactive', 'archived']);
export const priceListScopeEnum = pgEnum('price_list_scope', ['location', 'channel', 'global']);

export const taxProfiles = pgTable(
  'tax_profiles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    code: varchar('code', { length: 50 }).notNull(),
    name: varchar('name', { length: 150 }).notNull(),
    rateBps: integer('rate_bps').notNull().default(0), // basis points: 2000 = 20%
    rateType: taxRateTypeEnum('rate_type').notNull().default('standard'),
    isDefault: boolean('is_default').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantCodeIdx: uniqueIndex('tax_profiles_tenant_code_idx').on(table.tenantId, table.code),
    tenantIdx: index('tax_profiles_tenant_idx').on(table.tenantId),
  })
);

export const categories = pgTable(
  'categories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    parentId: uuid('parent_id'),
    name: varchar('name', { length: 255 }).notNull(),
    code: varchar('code', { length: 50 }).notNull(),
    description: text('description'),
    displayOrder: integer('display_order').notNull().default(0),
    color: varchar('color', { length: 20 }),
    icon: varchar('icon', { length: 50 }),
    imageUrl: text('image_url'),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantCodeIdx: uniqueIndex('categories_tenant_code_idx').on(table.tenantId, table.code),
    tenantIdx: index('categories_tenant_idx').on(table.tenantId),
    parentIdx: index('categories_parent_idx').on(table.parentId),
  })
);

export const products = pgTable(
  'products',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    categoryId: uuid('category_id').references(() => categories.id, { onDelete: 'set null' }),
    taxProfileId: uuid('tax_profile_id').references(() => taxProfiles.id, { onDelete: 'set null' }),
    sku: varchar('sku', { length: 100 }),
    barcode: varchar('barcode', { length: 64 }),
    name: varchar('name', { length: 255 }).notNull(),
    description: text('description'),
    status: productStatusEnum('status').notNull().default('active'),
    // Price in minor units (RSD para = 1/100 dinar)
    basePriceMinor: integer('base_price_minor').notNull().default(0),
    currency: varchar('currency', { length: 3 }).notNull().default('RSD'),
    isSoldByWeight: boolean('is_sold_by_weight').notNull().default(false),
    kitchenStation: varchar('kitchen_station', { length: 50 }),
    preparationMinutes: integer('preparation_minutes'),
    allergens: jsonb('allergens').notNull().default([]),
    tags: jsonb('tags').notNull().default([]),
    imageUrl: text('image_url'),
    displayOrder: integer('display_order').notNull().default(0),
    metadata: jsonb('metadata').notNull().default({}),
    isActive: boolean('is_active').notNull().default(true),
    // Outcome of the goods on a full-bill storno (migration 0061): 'written_off' | 'restocked'.
    refundDisposition: varchar('refund_disposition', { length: 20 })
      .notNull()
      .default('written_off'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    refundDispositionChk: check(
      'products_refund_disposition_chk',
      sql`${table.refundDisposition} IN ('written_off', 'restocked')`
    ),
    tenantIdx: index('products_tenant_idx').on(table.tenantId),
    categoryIdx: index('products_category_idx').on(table.categoryId),
    skuIdx: uniqueIndex('products_tenant_sku_idx').on(table.tenantId, table.sku),
    barcodeIdx: index('products_barcode_idx').on(table.barcode),
    statusIdx: index('products_status_idx').on(table.tenantId, table.status),
  })
);

export const productVariants = pgTable(
  'product_variants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 150 }).notNull(),
    sku: varchar('sku', { length: 100 }),
    priceDeltaMinor: integer('price_delta_minor').notNull().default(0),
    isDefault: boolean('is_default').notNull().default(false),
    displayOrder: integer('display_order').notNull().default(0),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    productIdx: index('product_variants_product_idx').on(table.productId),
  })
);

export const modifierGroups = pgTable(
  'modifier_groups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 150 }).notNull(),
    code: varchar('code', { length: 50 }).notNull(),
    minSelect: integer('min_select').notNull().default(0),
    // NULL = no upper bound (migration 0055); minSelect still applies.
    maxSelect: integer('max_select').default(1),
    isRequired: boolean('is_required').notNull().default(false),
    displayOrder: integer('display_order').notNull().default(0),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantCodeIdx: uniqueIndex('modifier_groups_tenant_code_idx').on(table.tenantId, table.code),
    tenantIdx: index('modifier_groups_tenant_idx').on(table.tenantId),
  })
);

export const modifiers = pgTable(
  'modifiers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    groupId: uuid('group_id')
      .notNull()
      .references(() => modifierGroups.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 150 }).notNull(),
    priceDeltaMinor: integer('price_delta_minor').notNull().default(0),
    isDefault: boolean('is_default').notNull().default(false),
    displayOrder: integer('display_order').notNull().default(0),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    groupIdx: index('modifiers_group_idx').on(table.groupId),
  })
);

export const productModifierGroups = pgTable(
  'product_modifier_groups',
  {
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    groupId: uuid('group_id')
      .notNull()
      .references(() => modifierGroups.id, { onDelete: 'cascade' }),
    displayOrder: integer('display_order').notNull().default(0),
  },
  (table) => ({
    pk: uniqueIndex('product_modifier_groups_pk').on(table.productId, table.groupId),
  })
);

export const priceLists = pgTable(
  'price_lists',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id').references(() => locations.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 150 }).notNull(),
    code: varchar('code', { length: 50 }).notNull(),
    scope: priceListScopeEnum('scope').notNull().default('location'),
    currency: varchar('currency', { length: 3 }).notNull().default('RSD'),
    validFrom: timestamp('valid_from', { withTimezone: true }),
    validTo: timestamp('valid_to', { withTimezone: true }),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantCodeIdx: uniqueIndex('price_lists_tenant_code_idx').on(table.tenantId, table.code),
    locationIdx: index('price_lists_location_idx').on(table.locationId),
  })
);

export const priceListItems = pgTable(
  'price_list_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    priceListId: uuid('price_list_id')
      .notNull()
      .references(() => priceLists.id, { onDelete: 'cascade' }),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    variantId: uuid('variant_id').references(() => productVariants.id, { onDelete: 'cascade' }),
    priceMinor: integer('price_minor').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    listProductIdx: uniqueIndex('price_list_items_list_product_variant_idx').on(
      table.priceListId,
      table.productId,
      table.variantId
    ),
    productIdx: index('price_list_items_product_idx').on(table.productId),
  })
);

// ----------------------------------------------------------------------------
// Phase 2 — Orders
// ----------------------------------------------------------------------------

export const orderStatusEnum = pgEnum('order_status', [
  'draft',
  'open',
  'sent',
  'in_progress',
  'ready',
  'served',
  'closed',
  'voided',
  'cancelled',
]);
export const orderTypeEnum = pgEnum('order_type', ['dine_in', 'takeaway', 'delivery', 'counter']);
export const orderItemStatusEnum = pgEnum('order_item_status', [
  'pending',
  'sent',
  'preparing',
  'ready',
  'served',
  'voided',
  'cancelled',
]);

export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'restrict' }),
    tableId: uuid('table_id').references(() => tables.id, { onDelete: 'set null' }),
    areaId: uuid('area_id').references(() => areas.id, { onDelete: 'set null' }),
    // fiscal | training | non_fiscal (migration 0069): training is outside turnover and VAT.
    receiptKind: varchar('receipt_kind', { length: 16 }).notNull().default('fiscal'),
    employeeId: uuid('employee_id').references(() => employees.id, { onDelete: 'set null' }),
    orderNumber: integer('order_number').notNull(),
    externalRef: varchar('external_ref', { length: 100 }),
    // 'wolt' | 'glovo' | null -- set only for an order created from that platform's inbound
    // webhook (see modules/delivery). externalRef (above, pre-existing) carries the
    // platform's own order id in that case; ordinary QR/staff orders leave both null.
    externalPlatform: varchar('external_platform', { length: 20 }),
    type: orderTypeEnum('type').notNull().default('dine_in'),
    status: orderStatusEnum('status').notNull().default('draft'),
    guestCount: integer('guest_count').notNull().default(1),
    currency: varchar('currency', { length: 3 }).notNull().default('RSD'),
    // Money in minor units
    subtotalMinor: integer('subtotal_minor').notNull().default(0),
    taxMinor: integer('tax_minor').notNull().default(0),
    discountMinor: integer('discount_minor').notNull().default(0),
    tipMinor: integer('tip_minor').notNull().default(0),
    totalMinor: integer('total_minor').notNull().default(0),
    paidMinor: integer('paid_minor').notNull().default(0),
    note: text('note'),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    businessDate: varchar('business_date', { length: 10 }), // YYYY-MM-DD in location TZ
    // 0036: a QR guest order taken over by a till's Site Gateway (SyncService.adoptOrderForDevice).
    // Once set, the guest can no longer add to or send the order -- the till's copy is the bill.
    adoptedByDeviceId: uuid('adopted_by_device_id'),
    adoptedAt: timestamp('adopted_at', { withTimezone: true }),
    revision: integer('revision').notNull().default(1),
    metadata: jsonb('metadata').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantLocationIdx: index('orders_tenant_location_idx').on(table.tenantId, table.locationId),
    statusIdx: index('orders_status_idx').on(table.locationId, table.status),
    tableIdx: index('orders_table_idx').on(table.tableId),
    numberIdx: uniqueIndex('orders_location_number_idx').on(
      table.locationId,
      table.orderNumber,
      table.businessDate
    ),
    businessDateIdx: index('orders_business_date_idx').on(table.locationId, table.businessDate),
    openIdx: index('orders_open_idx').on(table.locationId, table.status, table.openedAt),
    // Partial: only platform-originated orders need this uniqueness (dedupes a redelivered
    // webhook into a no-op) -- ordinary QR/staff orders (externalPlatform IS NULL) are never
    // compared against each other by this index.
    externalPlatformRefIdx: uniqueIndex('orders_external_platform_ref_idx')
      .on(table.tenantId, table.externalPlatform, table.externalRef)
      .where(sql`${table.externalPlatform} IS NOT NULL`),
  })
);

export const orderItems = pgTable(
  'order_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    productId: uuid('product_id').references(() => products.id, { onDelete: 'set null' }),
    variantId: uuid('variant_id').references(() => productVariants.id, { onDelete: 'set null' }),
    productName: varchar('product_name', { length: 255 }).notNull(),
    variantName: varchar('variant_name', { length: 150 }),
    quantity: integer('quantity').notNull().default(1), // for weight: quantity * 1000 grams etc stored as integer
    unitPriceMinor: integer('unit_price_minor').notNull().default(0),
    taxRateBps: integer('tax_rate_bps').notNull().default(0),
    taxMinor: integer('tax_minor').notNull().default(0),
    discountMinor: integer('discount_minor').notNull().default(0),
    lineTotalMinor: integer('line_total_minor').notNull().default(0),
    status: orderItemStatusEnum('status').notNull().default('pending'),
    kitchenStation: varchar('kitchen_station', { length: 50 }),
    note: text('note'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    readyAt: timestamp('ready_at', { withTimezone: true }),
    servedAt: timestamp('served_at', { withTimezone: true }),
    voidedAt: timestamp('voided_at', { withTimezone: true }),
    voidReason: text('void_reason'),
    seatNumber: integer('seat_number'),
    course: integer('course').notNull().default(1),
    displayOrder: integer('display_order').notNull().default(0),
    metadata: jsonb('metadata').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    orderIdx: index('order_items_order_idx').on(table.orderId),
    statusIdx: index('order_items_status_idx').on(table.orderId, table.status),
    productIdx: index('order_items_product_idx').on(table.productId),
    // 0066: KdsService.listItems sorts by sent_at, created_at (limit 200), optionally filtered.
    sentIdx: index('order_items_sent_idx').on(table.sentAt, table.createdAt),
    statusSentIdx: index('order_items_status_sent_idx').on(
      table.status,
      table.sentAt,
      table.createdAt
    ),
    stationStatusSentIdx: index('order_items_station_status_sent_idx').on(
      table.kitchenStation,
      table.status,
      table.sentAt,
      table.createdAt
    ),
  })
);

export const orderItemModifiers = pgTable(
  'order_item_modifiers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderItemId: uuid('order_item_id')
      .notNull()
      .references(() => orderItems.id, { onDelete: 'cascade' }),
    modifierId: uuid('modifier_id').references(() => modifiers.id, { onDelete: 'set null' }),
    groupId: uuid('group_id').references(() => modifierGroups.id, { onDelete: 'set null' }),
    name: varchar('name', { length: 150 }).notNull(),
    priceDeltaMinor: integer('price_delta_minor').notNull().default(0),
    quantity: integer('quantity').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    itemIdx: index('order_item_modifiers_item_idx').on(table.orderItemId),
  })
);

export const orderStatusHistory = pgTable(
  'order_status_history',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    fromStatus: orderStatusEnum('from_status'),
    toStatus: orderStatusEnum('to_status').notNull(),
    employeeId: uuid('employee_id').references(() => employees.id, { onDelete: 'set null' }),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    orderIdx: index('order_status_history_order_idx').on(table.orderId, table.createdAt),
  })
);

// ----------------------------------------------------------------------------
// Phase 2 — Payments / Cash
// ----------------------------------------------------------------------------

export const paymentMethodTypeEnum = pgEnum('payment_method_type', [
  'cash',
  'card',
  'voucher',
  'bank_transfer',
  'online',
  'other',
]);
export const paymentStatusEnum = pgEnum('payment_status', [
  'pending',
  'authorized',
  'captured',
  'failed',
  'refunded',
  'partially_refunded',
  'voided',
]);
export const cashSessionStatusEnum = pgEnum('cash_session_status', [
  'open',
  'closed',
  'reconciled',
]);
export const cashMovementTypeEnum = pgEnum('cash_movement_type', [
  'open_float',
  'sale',
  'refund',
  'pay_in',
  'pay_out',
  'tip',
  'close_count',
  'adjustment',
]);

export const paymentMethods = pgTable(
  'payment_methods',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    code: varchar('code', { length: 50 }).notNull(),
    name: varchar('name', { length: 100 }).notNull(),
    type: paymentMethodTypeEnum('type').notNull().default('cash'),
    isActive: boolean('is_active').notNull().default(true),
    requiresReference: boolean('requires_reference').notNull().default(false),
    displayOrder: integer('display_order').notNull().default(0),
    settings: jsonb('settings').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantCodeIdx: uniqueIndex('payment_methods_tenant_code_idx').on(table.tenantId, table.code),
  })
);

export const payments = pgTable(
  'payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'restrict' }),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'restrict' }),
    paymentMethodId: uuid('payment_method_id').references(() => paymentMethods.id, {
      onDelete: 'set null',
    }),
    methodType: paymentMethodTypeEnum('method_type').notNull().default('cash'),
    status: paymentStatusEnum('status').notNull().default('pending'),
    amountMinor: integer('amount_minor').notNull(),
    tipMinor: integer('tip_minor').notNull().default(0),
    currency: varchar('currency', { length: 3 }).notNull().default('RSD'),
    reference: varchar('reference', { length: 150 }),
    employeeId: uuid('employee_id').references(() => employees.id, { onDelete: 'set null' }),
    cashSessionId: uuid('cash_session_id'),
    capturedAt: timestamp('captured_at', { withTimezone: true }),
    voidedAt: timestamp('voided_at', { withTimezone: true }),
    metadata: jsonb('metadata').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    orderIdx: index('payments_order_idx').on(table.orderId),
    locationIdx: index('payments_location_idx').on(table.locationId, table.createdAt),
    statusIdx: index('payments_status_idx').on(table.status),
    sessionIdx: index('payments_cash_session_idx').on(table.cashSessionId),
  })
);

export const paymentAllocations = pgTable(
  'payment_allocations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // 0063: every item-balance predicate carries the tenant (order_items has no tenant column).
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    paymentId: uuid('payment_id')
      .notNull()
      .references(() => payments.id, { onDelete: 'cascade' }),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    orderItemId: uuid('order_item_id').references(() => orderItems.id, { onDelete: 'set null' }),
    amountMinor: integer('amount_minor').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    paymentIdx: index('payment_allocations_payment_idx').on(table.paymentId),
    orderIdx: index('payment_allocations_order_idx').on(table.orderId),
    tenantItemIdx: index('payment_allocations_tenant_item_idx').on(
      table.tenantId,
      table.orderItemId
    ),
  })
);

export const cashSessions = pgTable(
  'cash_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'restrict' }),
    employeeId: uuid('employee_id').references(() => employees.id, { onDelete: 'set null' }),
    status: cashSessionStatusEnum('status').notNull().default('open'),
    openingFloatMinor: integer('opening_float_minor').notNull().default(0),
    closingCountMinor: integer('closing_count_minor'),
    expectedCashMinor: integer('expected_cash_minor'),
    varianceMinor: integer('variance_minor'),
    currency: varchar('currency', { length: 3 }).notNull().default('RSD'),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    // NULL = the reconciled figures on this row still describe reality.
    // Non-NULL = at least one cash movement was recorded AFTER this session was
    // closed (a late offline-sync sale, a correction), so closingCountMinor /
    // expectedCashMinor / varianceMinor above no longer add up. Movements are
    // deliberately still accepted in that case — refusing them would fail a
    // real payment at the till — so this column is what keeps the divergence
    // from being silent. It records the FIRST such occurrence and is never
    // cleared: reconcileCashSession only flips the status, it does not recompute
    // the variance, so "reconciled" must not be allowed to erase the fact that
    // the figures went stale.
    reconciliationStaleAt: timestamp('reconciliation_stale_at', { withTimezone: true }),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    locationStatusIdx: index('cash_sessions_location_status_idx').on(
      table.locationId,
      table.status
    ),
    tenantIdx: index('cash_sessions_tenant_idx').on(table.tenantId),
  })
);

export const cashMovements = pgTable(
  'cash_movements',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cashSessionId: uuid('cash_session_id')
      .notNull()
      .references(() => cashSessions.id, { onDelete: 'cascade' }),
    type: cashMovementTypeEnum('type').notNull(),
    amountMinor: integer('amount_minor').notNull(),
    paymentId: uuid('payment_id').references(() => payments.id, { onDelete: 'set null' }),
    employeeId: uuid('employee_id').references(() => employees.id, { onDelete: 'set null' }),
    note: text('note'),
    // Set together or not at all (CHECK in migration 0053): the key a client may send so a repeat
    // returns this movement instead of writing a second one. tenant_id exists only to scope it.
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }),
    idempotencyKey: varchar('idempotency_key', { length: 100 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sessionIdx: index('cash_movements_session_idx').on(table.cashSessionId, table.createdAt),
    idempotencyIdx: uniqueIndex('cash_movements_tenant_idempotency_key_idx').on(
      table.tenantId,
      table.idempotencyKey
    ),
  })
);

export const discounts = pgTable(
  'discounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    orderId: uuid('order_id').references(() => orders.id, { onDelete: 'cascade' }),
    orderItemId: uuid('order_item_id').references(() => orderItems.id, { onDelete: 'cascade' }),
    code: varchar('code', { length: 50 }),
    name: varchar('name', { length: 150 }).notNull(),
    // Either percent (bps) or fixed minor
    percentBps: integer('percent_bps'),
    amountMinor: integer('amount_minor'),
    appliedMinor: integer('applied_minor').notNull().default(0),
    employeeId: uuid('employee_id').references(() => employees.id, { onDelete: 'set null' }),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    orderIdx: index('discounts_order_idx').on(table.orderId),
    tenantIdx: index('discounts_tenant_idx').on(table.tenantId),
  })
);

// Relations — Catalog
export const taxProfileRelations = relations(taxProfiles, ({ one, many }) => ({
  tenant: one(tenants, { fields: [taxProfiles.tenantId], references: [tenants.id] }),
  products: many(products),
}));

export const categoryRelations = relations(categories, ({ one, many }) => ({
  tenant: one(tenants, { fields: [categories.tenantId], references: [tenants.id] }),
  products: many(products),
}));

export const productRelations = relations(products, ({ one, many }) => ({
  tenant: one(tenants, { fields: [products.tenantId], references: [tenants.id] }),
  category: one(categories, { fields: [products.categoryId], references: [categories.id] }),
  taxProfile: one(taxProfiles, { fields: [products.taxProfileId], references: [taxProfiles.id] }),
  variants: many(productVariants),
  productModifierGroups: many(productModifierGroups),
  inventoryProducts: many(inventoryProducts),
  productIngredients: many(productIngredients),
}));

export const productVariantRelations = relations(productVariants, ({ one }) => ({
  product: one(products, { fields: [productVariants.productId], references: [products.id] }),
}));

export const modifierGroupRelations = relations(modifierGroups, ({ one, many }) => ({
  tenant: one(tenants, { fields: [modifierGroups.tenantId], references: [tenants.id] }),
  modifiers: many(modifiers),
}));

export const modifierRelations = relations(modifiers, ({ one }) => ({
  group: one(modifierGroups, { fields: [modifiers.groupId], references: [modifierGroups.id] }),
}));

export const productModifierGroupRelations = relations(productModifierGroups, ({ one }) => ({
  product: one(products, { fields: [productModifierGroups.productId], references: [products.id] }),
  group: one(modifierGroups, {
    fields: [productModifierGroups.groupId],
    references: [modifierGroups.id],
  }),
}));

export const priceListRelations = relations(priceLists, ({ one, many }) => ({
  tenant: one(tenants, { fields: [priceLists.tenantId], references: [tenants.id] }),
  location: one(locations, { fields: [priceLists.locationId], references: [locations.id] }),
  items: many(priceListItems),
}));

export const priceListItemRelations = relations(priceListItems, ({ one }) => ({
  priceList: one(priceLists, { fields: [priceListItems.priceListId], references: [priceLists.id] }),
  product: one(products, { fields: [priceListItems.productId], references: [products.id] }),
  variant: one(productVariants, {
    fields: [priceListItems.variantId],
    references: [productVariants.id],
  }),
}));

// Relations — Orders
export const orderRelations = relations(orders, ({ one, many }) => ({
  tenant: one(tenants, { fields: [orders.tenantId], references: [tenants.id] }),
  location: one(locations, { fields: [orders.locationId], references: [locations.id] }),
  table: one(tables, { fields: [orders.tableId], references: [tables.id] }),
  employee: one(employees, { fields: [orders.employeeId], references: [employees.id] }),
  items: many(orderItems),
  payments: many(payments),
  statusHistory: many(orderStatusHistory),
}));

export const orderItemRelations = relations(orderItems, ({ one, many }) => ({
  order: one(orders, { fields: [orderItems.orderId], references: [orders.id] }),
  product: one(products, { fields: [orderItems.productId], references: [products.id] }),
  modifiers: many(orderItemModifiers),
}));

export const orderItemModifierRelations = relations(orderItemModifiers, ({ one }) => ({
  orderItem: one(orderItems, {
    fields: [orderItemModifiers.orderItemId],
    references: [orderItems.id],
  }),
}));

export const orderStatusHistoryRelations = relations(orderStatusHistory, ({ one }) => ({
  order: one(orders, { fields: [orderStatusHistory.orderId], references: [orders.id] }),
}));

// Relations — Payments
export const paymentMethodRelations = relations(paymentMethods, ({ one }) => ({
  tenant: one(tenants, { fields: [paymentMethods.tenantId], references: [tenants.id] }),
}));

export const paymentRelations = relations(payments, ({ one, many }) => ({
  order: one(orders, { fields: [payments.orderId], references: [orders.id] }),
  method: one(paymentMethods, {
    fields: [payments.paymentMethodId],
    references: [paymentMethods.id],
  }),
  allocations: many(paymentAllocations),
}));

export const paymentAllocationRelations = relations(paymentAllocations, ({ one }) => ({
  payment: one(payments, { fields: [paymentAllocations.paymentId], references: [payments.id] }),
  order: one(orders, { fields: [paymentAllocations.orderId], references: [orders.id] }),
}));

export const cashSessionRelations = relations(cashSessions, ({ one, many }) => ({
  tenant: one(tenants, { fields: [cashSessions.tenantId], references: [tenants.id] }),
  location: one(locations, { fields: [cashSessions.locationId], references: [locations.id] }),
  movements: many(cashMovements),
}));

export const cashMovementRelations = relations(cashMovements, ({ one }) => ({
  session: one(cashSessions, {
    fields: [cashMovements.cashSessionId],
    references: [cashSessions.id],
  }),
}));

export const discountRelations = relations(discounts, ({ one }) => ({
  order: one(orders, { fields: [discounts.orderId], references: [orders.id] }),
}));

// ----------------------------------------------------------------------------
// Shifts and roster — employee working-period tracking, deliberately
// independent of cash_sessions (a cash session is about a till, a shift is
// about a person's working period). See
// docs/superpowers/plans/2026-09-14-c2-shifts.md for the full design.
// ----------------------------------------------------------------------------

export const shiftRosterStatusEnum = pgEnum('shift_roster_status', [
  'scheduled',
  'fulfilled',
  'no_show',
  'cancelled',
]);
export const shiftStatusEnum = pgEnum('shift_status', ['open', 'closed']);

export const shiftRosterEntries = pgTable(
  'shift_roster_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'restrict' }),
    employeeId: uuid('employee_id')
      .notNull()
      .references(() => employees.id, { onDelete: 'cascade' }),
    roleId: uuid('role_id').references(() => roles.id, { onDelete: 'set null' }),
    scheduledStart: timestamp('scheduled_start', { withTimezone: true }).notNull(),
    scheduledEnd: timestamp('scheduled_end', { withTimezone: true }).notNull(),
    status: shiftRosterStatusEnum('status').notNull().default('scheduled'),
    note: text('note'),
    createdByEmployeeId: uuid('created_by_employee_id').references(() => employees.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index('shift_roster_entries_tenant_idx').on(table.tenantId),
    locationStartIdx: index('shift_roster_entries_location_start_idx').on(
      table.locationId,
      table.scheduledStart
    ),
    employeeStartIdx: index('shift_roster_entries_employee_start_idx').on(
      table.employeeId,
      table.scheduledStart
    ),
  })
);

export const shifts = pgTable(
  'shifts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'restrict' }),
    employeeId: uuid('employee_id')
      .notNull()
      .references(() => employees.id, { onDelete: 'restrict' }),
    rosterEntryId: uuid('roster_entry_id').references(() => shiftRosterEntries.id, {
      onDelete: 'set null',
    }),
    roleId: uuid('role_id').references(() => roles.id, { onDelete: 'set null' }),
    status: shiftStatusEnum('status').notNull().default('open'),
    clockInAt: timestamp('clock_in_at', { withTimezone: true }).notNull().defaultNow(),
    clockOutAt: timestamp('clock_out_at', { withTimezone: true }),
    openedByEmployeeId: uuid('opened_by_employee_id').references(() => employees.id, {
      onDelete: 'set null',
    }),
    closedByEmployeeId: uuid('closed_by_employee_id').references(() => employees.id, {
      onDelete: 'set null',
    }),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index('shifts_tenant_idx').on(table.tenantId),
    locationStatusIdx: index('shifts_location_status_idx').on(table.locationId, table.status),
    // Enforcement, not documentation: at most one OPEN shift per employee per
    // tenant. The clock-in INSERT is the concurrency guard — a second
    // concurrent clock-in for the same employee fails this constraint
    // instead of racing a read-then-insert check, the same claim idiom
    // PaymentService.closeCashSession uses for cash sessions.
    oneOpenPerEmployeeIdx: uniqueIndex('shifts_one_open_per_employee_idx')
      .on(table.tenantId, table.employeeId)
      .where(sql`${table.status} = 'open'`),
  })
);

export const shiftRosterEntryRelations = relations(shiftRosterEntries, ({ one, many }) => ({
  tenant: one(tenants, { fields: [shiftRosterEntries.tenantId], references: [tenants.id] }),
  location: one(locations, {
    fields: [shiftRosterEntries.locationId],
    references: [locations.id],
  }),
  employee: one(employees, {
    fields: [shiftRosterEntries.employeeId],
    references: [employees.id],
  }),
  role: one(roles, { fields: [shiftRosterEntries.roleId], references: [roles.id] }),
  createdByEmployee: one(employees, {
    fields: [shiftRosterEntries.createdByEmployeeId],
    references: [employees.id],
  }),
  shifts: many(shifts),
}));

export const shiftRelations = relations(shifts, ({ one }) => ({
  tenant: one(tenants, { fields: [shifts.tenantId], references: [tenants.id] }),
  location: one(locations, { fields: [shifts.locationId], references: [locations.id] }),
  employee: one(employees, { fields: [shifts.employeeId], references: [employees.id] }),
  rosterEntry: one(shiftRosterEntries, {
    fields: [shifts.rosterEntryId],
    references: [shiftRosterEntries.id],
  }),
  role: one(roles, { fields: [shifts.roleId], references: [roles.id] }),
  openedByEmployee: one(employees, {
    fields: [shifts.openedByEmployeeId],
    references: [employees.id],
  }),
  closedByEmployee: one(employees, {
    fields: [shifts.closedByEmployeeId],
    references: [employees.id],
  }),
}));

// ----------------------------------------------------------------------------
// Phase 3 — KDS (Kitchen Display System)
// ----------------------------------------------------------------------------

/**
 * KDS prikazna stanica. Grupiše stavke (po `order_items.kitchen_station`) na
 * ekran kuhinje. Kod je jedinstven po lokaciji (koristi se i kao vrednost
 * `order_items.kitchen_station` pri rutiranju). `settings` omogućava
 * per-stanica podešavanja (npr. prikaz modifikatora, vreme alarma).
 */
export const kitchenStations = pgTable(
  'kitchen_stations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'cascade' }),
    code: varchar('code', { length: 50 }).notNull(),
    name: varchar('name', { length: 100 }).notNull(),
    displayOrder: integer('display_order').notNull().default(0),
    settings: jsonb('settings').notNull().default({}),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index('kitchen_stations_tenant_idx').on(table.tenantId),
    locationIdx: index('kitchen_stations_location_idx').on(table.locationId),
    codeIdx: uniqueIndex('kitchen_stations_code_location_idx').on(table.locationId, table.code),
    activeIdx: index('kitchen_stations_active_idx').on(table.locationId, table.isActive),
  })
);

export const kitchenStationRelations = relations(kitchenStations, ({ one }) => ({
  tenant: one(tenants, { fields: [kitchenStations.tenantId], references: [tenants.id] }),
  location: one(locations, { fields: [kitchenStations.locationId], references: [locations.id] }),
}));

// ----------------------------------------------------------------------------
// Phase 3 — Production domain (ProductionTicket / ProductionTicketItem)
//
// First real slice of the Phase 3 KDS production model (FAZA 3 §10-23), which
// replaces `order_items.status` as the *only* KDS state — the anti-pattern
// FAZA 3 §212.1 explicitly forbids. `order_items` stays the POS-facing source
// of truth for "what's in this order"; these two tables become the KDS-facing
// source of truth for "what's queued/preparing/ready at a station right now".
//
// See docs/superpowers/specs/2026-08-18-production-ticket-model.md for the
// full design (granularity, routing-snapshot rationale, deferred scope).
// ----------------------------------------------------------------------------

export const productionTicketStatusEnum = pgEnum('production_ticket_status', [
  'queued',
  'preparing',
  'partially_ready',
  'ready',
  'completed',
  'cancelled',
]);
export const productionTicketItemStatusEnum = pgEnum('production_ticket_item_status', [
  'queued',
  'preparing',
  'ready',
  'completed',
  'cancelled',
]);

/**
 * One ProductionTicket = one round of an order sent to one station (FAZA 3
 * §16-18). Never mutated to absorb a later round — a second "send to
 * kitchen" for the same order creates a new ticket (new `sourceRoundId`),
 * even for the same station.
 */
export const productionTickets = pgTable(
  'production_tickets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'cascade' }),
    stationId: uuid('station_id')
      .notNull()
      .references(() => kitchenStations.id, { onDelete: 'restrict' }),
    sourceOrderId: uuid('source_order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    sourceOrderNumber: integer('source_order_number').notNull(),
    // Groups every ticket (across stations) created by the same "send to
    // kitchen" call — one round. Not a FK (rounds aren't a persisted entity
    // in this slice), just a shared correlation id.
    sourceRoundId: uuid('source_round_id').notNull(),
    orderTypeSnapshot: orderTypeEnum('order_type_snapshot').notNull(),
    tableId: uuid('table_id').references(() => tables.id, { onDelete: 'set null' }),
    tableDisplayNameSnapshot: varchar('table_display_name_snapshot', { length: 100 }),
    operatorId: uuid('operator_id').references(() => employees.id, { onDelete: 'set null' }),
    priority: varchar('priority', { length: 20 }).notNull().default('normal'),
    status: productionTicketStatusEnum('status').notNull().default('queued'),
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull().defaultNow(),
    firstStartedAt: timestamp('first_started_at', { withTimezone: true }),
    readyAt: timestamp('ready_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantLocationIdx: index('production_tickets_tenant_location_idx').on(
      table.tenantId,
      table.locationId
    ),
    stationStatusIdx: index('production_tickets_station_status_idx').on(
      table.stationId,
      table.status
    ),
    orderIdx: index('production_tickets_order_idx').on(table.sourceOrderId),
    // Idempotency: a retried send-to-kitchen call for the same round must not
    // create a second ticket for the same station (FAZA 3 §212.11).
    roundStationIdx: uniqueIndex('production_tickets_round_station_idx').on(
      table.sourceRoundId,
      table.stationId
    ),
  })
);

/**
 * One row per production task within a ticket. Fields prefixed `*Snapshot`
 * are captured at dispatch time (FAZA 3 §15 routing snapshot) and never
 * re-derived from `order_items` afterwards — if the item's catalog routing
 * or display fields change later, this row is unaffected.
 */
export const productionTicketItems = pgTable(
  'production_ticket_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    productionTicketId: uuid('production_ticket_id')
      .notNull()
      .references(() => productionTickets.id, { onDelete: 'cascade' }),
    sourceOrderItemId: uuid('source_order_item_id')
      .notNull()
      .references(() => orderItems.id, { onDelete: 'cascade' }),
    catalogItemId: uuid('catalog_item_id'),
    nameSnapshot: varchar('name_snapshot', { length: 255 }).notNull(),
    variantNameSnapshot: varchar('variant_name_snapshot', { length: 150 }),
    quantitySnapshot: integer('quantity_snapshot').notNull().default(1),
    modifierSnapshot: jsonb('modifier_snapshot').notNull().default([]),
    noteSnapshot: text('note_snapshot'),
    seatNumberSnapshot: integer('seat_number_snapshot'),
    courseSnapshot: integer('course_snapshot').notNull().default(1),
    displayOrderSnapshot: integer('display_order_snapshot').notNull().default(0),
    status: productionTicketItemStatusEnum('status').notNull().default('queued'),
    queuedAt: timestamp('queued_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    readyAt: timestamp('ready_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    // Slice 3 (recall + cancel/change delta events, see
    // docs/superpowers/specs/2026-08-18-production-ticket-model.md §10). Kept
    // as audit trail columns rather than deleting/overwriting history: a
    // recalled item is NOT reset back to "never happened" (readyAt is cleared
    // because the item genuinely is no longer ready, but recalledAt/recallReason/
    // recallCount preserve that a recall occurred, by whom-noted-in-history and
    // why). Same rationale for cancelReason next to the pre-existing cancelledAt.
    recalledAt: timestamp('recalled_at', { withTimezone: true }),
    recallReason: varchar('recall_reason', { length: 255 }),
    recallCount: integer('recall_count').notNull().default(0),
    cancelReason: varchar('cancel_reason', { length: 255 }),
    // SLA alert crossing marker (Phase 6 §24 producer, KdsService). NULL means
    // "no SLA alert is currently outstanding for this item"; a non-NULL level
    // ('critical') means the alert for that level has ALREADY been raised for
    // the current episode. KdsService.getBoard claims the crossing with a
    // single conditional UPDATE (`... WHERE id IN (...) AND sla_alert_level IS
    // NULL RETURNING *`), so N concurrent KDS screens polling the same board
    // produce exactly ONE fan-out per crossing instead of one per poll — and
    // notification_events.occurrence_count therefore counts real crossings,
    // not board reads. Cleared back to NULL when the item leaves the critical
    // state (bump to 'ready', or a recall that re-arms the item), which is what
    // makes a genuinely NEW crossing able to fire again.
    slaAlertLevel: varchar('sla_alert_level', { length: 20 }),
    slaAlertedAt: timestamp('sla_alerted_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    ticketIdx: index('production_ticket_items_ticket_idx').on(table.productionTicketId),
    // One production task per source order item per ticket — a retried bump
    // or a retried send-to-kitchen call resolves to the same row.
    ticketSourceItemIdx: uniqueIndex('production_ticket_items_ticket_source_item_idx').on(
      table.productionTicketId,
      table.sourceOrderItemId
    ),
    sourceItemIdx: index('production_ticket_items_source_item_idx').on(table.sourceOrderItemId),
  })
);

export const productionTicketRelations = relations(productionTickets, ({ one, many }) => ({
  tenant: one(tenants, { fields: [productionTickets.tenantId], references: [tenants.id] }),
  location: one(locations, { fields: [productionTickets.locationId], references: [locations.id] }),
  station: one(kitchenStations, {
    fields: [productionTickets.stationId],
    references: [kitchenStations.id],
  }),
  order: one(orders, { fields: [productionTickets.sourceOrderId], references: [orders.id] }),
  items: many(productionTicketItems),
}));

export const productionTicketItemRelations = relations(productionTicketItems, ({ one }) => ({
  ticket: one(productionTickets, {
    fields: [productionTicketItems.productionTicketId],
    references: [productionTickets.id],
  }),
  sourceOrderItem: one(orderItems, {
    fields: [productionTicketItems.sourceOrderItemId],
    references: [orderItems.id],
  }),
}));

// ----------------------------------------------------------------------------
// Phase 4 — Inventory & Procurement
// ----------------------------------------------------------------------------

export const unitTypeEnum = pgEnum('unit_type', ['weight', 'volume', 'count', 'length', 'other']);
export const warehouseTypeEnum = pgEnum('warehouse_type', [
  'storage',
  'kitchen',
  'bar',
  'kiosk',
  'transfer',
  'other',
]);
export const inventoryMovementTypeEnum = pgEnum('inventory_movement_type', [
  'opening_balance',
  'purchase_in',
  'return_in',
  'production_in',
  'sale_out',
  'transfer_in',
  'transfer_out',
  'adjustment_in',
  'adjustment_out',
  'wastage',
  'recipe_use',
  'count_correction',
]);
export const purchaseOrderStatusEnum = pgEnum('purchase_order_status', [
  'draft',
  'submitted',
  'confirmed',
  'partially_received',
  'received',
  'cancelled',
]);
export const stockReceiptStatusEnum = pgEnum('stock_receipt_status', [
  'draft',
  'received',
  'posted',
  'cancelled',
]);
export const stockCountStatusEnum = pgEnum('stock_count_status', [
  'draft',
  'in_progress',
  'completed',
  'posted',
  'cancelled',
]);

export const unitsOfMeasure = pgTable(
  'units_of_measure',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    code: varchar('code', { length: 50 }).notNull(),
    name: varchar('name', { length: 150 }).notNull(),
    abbreviation: varchar('abbreviation', { length: 20 }).notNull(),
    type: unitTypeEnum('type').notNull().default('count'),
    // Self-reference for unit conversion: ONE of this unit equals conversionFactorToBase of the base
    // unit (gram: 0.001 of kilogram), so quantity in base = quantity * factor. Confirmed on the
    // demo seed and on staging (G 0.001 -> KG, ML 0.001 -> L).
    // Plain uuid (no inline FK) to avoid a TypeScript circular-inference cycle; linked via relations.
    baseUnitId: uuid('base_unit_id'),
    conversionFactorToBase: numeric('conversion_factor_to_base', { precision: 20, scale: 6 }),
    isBaseUnit: boolean('is_base_unit').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantCodeIdx: uniqueIndex('units_of_measure_tenant_code_idx').on(table.tenantId, table.code),
    tenantIdx: index('units_of_measure_tenant_idx').on(table.tenantId),
  })
);

export const warehouses = pgTable(
  'warehouses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id').references(() => locations.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 150 }).notNull(),
    code: varchar('code', { length: 50 }).notNull(),
    type: warehouseTypeEnum('type').notNull().default('storage'),
    address: jsonb('address').notNull().default({}),
    isActive: boolean('is_active').notNull().default(true),
    // The warehouse a sale deducts from on this location (migration 0059); at most one per
    // location, enforced by the partial unique index below.
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    defaultPerLocationIdx: uniqueIndex('warehouses_default_per_location_idx')
      .on(table.tenantId, table.locationId)
      .where(sql`${table.isDefault}`),
    tenantCodeIdx: uniqueIndex('warehouses_tenant_code_idx').on(table.tenantId, table.code),
    tenantIdx: index('warehouses_tenant_idx').on(table.tenantId),
    locationIdx: index('warehouses_location_idx').on(table.locationId),
    activeIdx: index('warehouses_active_idx').on(table.tenantId, table.isActive),
  })
);

export const suppliers = pgTable(
  'suppliers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 255 }).notNull(),
    code: varchar('code', { length: 50 }).notNull(),
    contactName: varchar('contact_name', { length: 150 }),
    contactEmail: varchar('contact_email', { length: 255 }),
    contactPhone: varchar('contact_phone', { length: 50 }),
    address: jsonb('address').notNull().default({}),
    taxId: varchar('tax_id', { length: 50 }),
    paymentTerms: varchar('payment_terms', { length: 100 }),
    leadTimeDays: integer('lead_time_days'),
    isPreferred: boolean('is_preferred').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantCodeIdx: uniqueIndex('suppliers_tenant_code_idx').on(table.tenantId, table.code),
    tenantIdx: index('suppliers_tenant_idx').on(table.tenantId),
    activeIdx: index('suppliers_active_idx').on(table.tenantId, table.isActive),
  })
);

export const inventoryProducts = pgTable(
  'inventory_products',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    // Optional link to a catalog product when the stocked item is also sold
    productId: uuid('product_id').references(() => products.id, { onDelete: 'set null' }),
    unitOfMeasureId: uuid('unit_of_measure_id').references(() => unitsOfMeasure.id, {
      onDelete: 'restrict',
    }),
    name: varchar('name', { length: 255 }).notNull(),
    sku: varchar('sku', { length: 100 }),
    barcode: varchar('barcode', { length: 64 }),
    category: varchar('category', { length: 100 }),
    description: text('description'),
    purchasePriceMinor: integer('purchase_price_minor').notNull().default(0),
    defaultCostMinor: integer('default_cost_minor').notNull().default(0),
    // Minimum quantity before reorder is triggered (in base unit)
    reorderLevel: numeric('reorder_level', { precision: 20, scale: 6 }),
    reorderQuantity: numeric('reorder_quantity', { precision: 20, scale: 6 }),
    isPerishable: boolean('is_perishable').notNull().default(false),
    isTracked: boolean('is_tracked').notNull().default(true),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index('inventory_products_tenant_idx').on(table.tenantId),
    tenantSkuIdx: uniqueIndex('inventory_products_tenant_sku_idx').on(table.tenantId, table.sku),
    productIdx: index('inventory_products_product_idx').on(table.productId),
    barcodeIdx: index('inventory_products_barcode_idx').on(table.barcode),
    activeIdx: index('inventory_products_active_idx').on(table.tenantId, table.isActive),
  })
);

export const inventoryLevels = pgTable(
  'inventory_levels',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    warehouseId: uuid('warehouse_id')
      .notNull()
      .references(() => warehouses.id, { onDelete: 'cascade' }),
    inventoryProductId: uuid('inventory_product_id')
      .notNull()
      .references(() => inventoryProducts.id, { onDelete: 'cascade' }),
    quantityOnHand: numeric('quantity_on_hand', { precision: 20, scale: 6 }).notNull().default('0'),
    quantityReserved: numeric('quantity_reserved', { precision: 20, scale: 6 })
      .notNull()
      .default('0'),
    quantityIncoming: numeric('quantity_incoming', { precision: 20, scale: 6 })
      .notNull()
      .default('0'),
    averageCostMinor: integer('average_cost_minor').notNull().default(0),
    // Source of truth for the average, in 1e-6 minor units (migration 0057); averageCostMinor is
    // its rounded derived value. mode 'bigint' because micro values exceed Number's safe range.
    averageCostMicro: bigint('average_cost_micro', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    lastCountedAt: timestamp('last_counted_at', { withTimezone: true }),
    lastMovementAt: timestamp('last_movement_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    warehouseProductIdx: uniqueIndex('inventory_levels_warehouse_product_idx').on(
      table.warehouseId,
      table.inventoryProductId
    ),
    tenantIdx: index('inventory_levels_tenant_idx').on(table.tenantId),
    productIdx: index('inventory_levels_product_idx').on(table.inventoryProductId),
  })
);

export const inventoryMovements = pgTable(
  'inventory_movements',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    inventoryProductId: uuid('inventory_product_id')
      .notNull()
      .references(() => inventoryProducts.id, { onDelete: 'restrict' }),
    warehouseId: uuid('warehouse_id')
      .notNull()
      .references(() => warehouses.id, { onDelete: 'restrict' }),
    type: inventoryMovementTypeEnum('type').notNull(),
    // Signed quantity in base unit: positive = inbound, negative = outbound
    quantity: numeric('quantity', { precision: 20, scale: 6 }).notNull(),
    unitCostMinor: integer('unit_cost_minor').notNull().default(0),
    batchRef: varchar('batch_ref', { length: 100 }),
    // Polymorphic source reference (purchase order, receipt, count, transfer, order, etc.)
    referenceType: varchar('reference_type', { length: 50 }),
    referenceId: uuid('reference_id'),
    fromWarehouseId: uuid('from_warehouse_id'),
    toWarehouseId: uuid('to_warehouse_id'),
    employeeId: uuid('employee_id').references(() => employees.id, { onDelete: 'set null' }),
    note: text('note'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index('inventory_movements_tenant_idx').on(table.tenantId),
    productIdx: index('inventory_movements_product_idx').on(
      table.inventoryProductId,
      table.occurredAt
    ),
    warehouseIdx: index('inventory_movements_warehouse_idx').on(
      table.warehouseId,
      table.occurredAt
    ),
    typeIdx: index('inventory_movements_type_idx').on(table.type),
    referenceIdx: index('inventory_movements_reference_idx').on(
      table.referenceType,
      table.referenceId
    ),
  })
);

// Immutable COGS snapshot (migration 0058): one header row per order item and kind, negative
// 'reversal' rows point back through reversesId and the original is never edited. cogsMinor NULL =
// cost unknown, never 0. orderItemId has no FK on purpose; the partial unique index is the claim.
export const orderItemCogs = pgTable(
  'order_item_cogs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'restrict' }),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    orderItemId: uuid('order_item_id').notNull(),
    kind: varchar('kind', { length: 10 }).notNull(),
    reversesId: uuid('reverses_id').references((): AnyPgColumn => orderItemCogs.id),
    reversalKey: varchar('reversal_key', { length: 100 }),
    disposition: varchar('disposition', { length: 20 }),
    productId: uuid('product_id').references(() => products.id, { onDelete: 'set null' }),
    productName: varchar('product_name', { length: 255 }).notNull(),
    quantitySold: integer('quantity_sold').notNull(),
    businessDate: varchar('business_date', { length: 10 }).notNull(),
    employeeId: uuid('employee_id').references(() => employees.id, { onDelete: 'set null' }),
    cashSessionId: uuid('cash_session_id'),
    costStatus: varchar('cost_status', { length: 30 }).notNull(),
    cogsMinor: bigint('cogs_minor', { mode: 'bigint' }),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    saleClaimIdx: uniqueIndex('order_item_cogs_sale_claim_idx')
      .on(table.tenantId, table.orderItemId)
      .where(sql`${table.kind} = 'sale'`),
    reversalKeyIdx: uniqueIndex('order_item_cogs_reversal_key_idx')
      .on(table.tenantId, table.reversalKey)
      .where(sql`${table.reversalKey} IS NOT NULL`),
    locationDateIdx: index('order_item_cogs_location_date_idx').on(
      table.tenantId,
      table.locationId,
      table.businessDate
    ),
    cashSessionIdx: index('order_item_cogs_cash_session_idx').on(
      table.tenantId,
      table.cashSessionId
    ),
    productDateIdx: index('order_item_cogs_product_date_idx').on(
      table.tenantId,
      table.productId,
      table.businessDate
    ),
    kindChk: check('order_item_cogs_kind_chk', sql`${table.kind} IN ('sale', 'reversal')`),
    reversalChk: check(
      'order_item_cogs_reversal_chk',
      sql`(${table.kind} = 'reversal') = (${table.reversesId} IS NOT NULL)`
    ),
    dispositionChk: check(
      'order_item_cogs_disposition_chk',
      sql`${table.disposition} IS NULL OR (${table.kind} = 'reversal' AND ${table.disposition} IN ('restocked', 'written_off'))`
    ),
    costStatusChk: check(
      'order_item_cogs_cost_status_chk',
      sql`${table.costStatus} IN ('pending', 'costed', 'estimated', 'no_recipe', 'ingredient_without_cost', 'no_warehouse')`
    ),
  })
);

// One row per ingredient of an order_item_cogs header (migration 0058); copies recipe quantity,
// unit factor and unit cost in micro-minor units so the snapshot never reads the live recipe.
export const orderItemCogsLines = pgTable(
  'order_item_cogs_lines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    cogsId: uuid('cogs_id')
      .notNull()
      .references(() => orderItemCogs.id, { onDelete: 'cascade' }),
    inventoryProductId: uuid('inventory_product_id').references(() => inventoryProducts.id, {
      onDelete: 'set null',
    }),
    inventoryProductName: varchar('inventory_product_name', { length: 255 }).notNull(),
    warehouseId: uuid('warehouse_id'),
    movementId: uuid('movement_id').references(() => inventoryMovements.id, {
      onDelete: 'set null',
    }),
    quantityConsumed: numeric('quantity_consumed', { precision: 20, scale: 6 }).notNull(),
    quantityPerUnit: numeric('quantity_per_unit', { precision: 20, scale: 6 }).notNull(),
    recipeUnitId: uuid('recipe_unit_id'),
    unitFactorToBase: numeric('unit_factor_to_base', { precision: 20, scale: 6 }),
    unitCostMicro: bigint('unit_cost_micro', { mode: 'bigint' }),
    costBasis: varchar('cost_basis', { length: 30 }).notNull(),
    stockAfter: numeric('stock_after', { precision: 20, scale: 6 }),
    costMicro: bigint('cost_micro', { mode: 'bigint' }),
  },
  (table) => ({
    cogsIdx: index('order_item_cogs_lines_cogs_idx').on(table.cogsId),
    tenantProductIdx: index('order_item_cogs_lines_tenant_product_idx').on(
      table.tenantId,
      table.inventoryProductId
    ),
    costBasisChk: check(
      'order_item_cogs_lines_cost_basis_chk',
      sql`${table.costBasis} IN ('average', 'average_negative_stock', 'standard_fallback', 'none', 'unit_mismatch')`
    ),
  })
);

export const purchaseOrders = pgTable(
  'purchase_orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id').references(() => locations.id, { onDelete: 'set null' }),
    supplierId: uuid('supplier_id').references(() => suppliers.id, { onDelete: 'set null' }),
    warehouseId: uuid('warehouse_id').references(() => warehouses.id, { onDelete: 'set null' }),
    orderNumber: integer('order_number').notNull(),
    externalRef: varchar('external_ref', { length: 100 }),
    status: purchaseOrderStatusEnum('status').notNull().default('draft'),
    currency: varchar('currency', { length: 3 }).notNull().default('RSD'),
    subtotalMinor: integer('subtotal_minor').notNull().default(0),
    taxMinor: integer('tax_minor').notNull().default(0),
    shippingMinor: integer('shipping_minor').notNull().default(0),
    totalMinor: integer('total_minor').notNull().default(0),
    expectedDeliveryDate: timestamp('expected_delivery_date', { withTimezone: true }),
    orderedByEmployeeId: uuid('ordered_by_employee_id').references(() => employees.id, {
      onDelete: 'set null',
    }),
    receivedByEmployeeId: uuid('received_by_employee_id').references(() => employees.id, {
      onDelete: 'set null',
    }),
    note: text('note'),
    metadata: jsonb('metadata').notNull().default({}),
    orderedAt: timestamp('ordered_at', { withTimezone: true }),
    receivedAt: timestamp('received_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantNumberIdx: uniqueIndex('purchase_orders_tenant_number_idx').on(
      table.tenantId,
      table.orderNumber
    ),
    tenantIdx: index('purchase_orders_tenant_idx').on(table.tenantId),
    supplierIdx: index('purchase_orders_supplier_idx').on(table.supplierId),
    warehouseIdx: index('purchase_orders_warehouse_idx').on(table.warehouseId),
    statusIdx: index('purchase_orders_status_idx').on(table.tenantId, table.status),
  })
);

export const purchaseOrderLines = pgTable(
  'purchase_order_lines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    purchaseOrderId: uuid('purchase_order_id')
      .notNull()
      .references(() => purchaseOrders.id, { onDelete: 'cascade' }),
    inventoryProductId: uuid('inventory_product_id').references(() => inventoryProducts.id, {
      onDelete: 'set null',
    }),
    lineNumber: integer('line_number').notNull().default(1),
    description: varchar('description', { length: 255 }),
    quantity: numeric('quantity', { precision: 20, scale: 6 }).notNull(),
    receivedQuantity: numeric('received_quantity', { precision: 20, scale: 6 })
      .notNull()
      .default('0'),
    unitCostMinor: integer('unit_cost_minor').notNull().default(0),
    taxRateBps: integer('tax_rate_bps').notNull().default(0),
    taxMinor: integer('tax_minor').notNull().default(0),
    lineTotalMinor: integer('line_total_minor').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    orderIdx: index('purchase_order_lines_order_idx').on(table.purchaseOrderId),
    productIdx: index('purchase_order_lines_product_idx').on(table.inventoryProductId),
  })
);

export const stockReceipts = pgTable(
  'stock_receipts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    purchaseOrderId: uuid('purchase_order_id').references(() => purchaseOrders.id, {
      onDelete: 'set null',
    }),
    supplierId: uuid('supplier_id').references(() => suppliers.id, { onDelete: 'set null' }),
    warehouseId: uuid('warehouse_id')
      .notNull()
      .references(() => warehouses.id, { onDelete: 'restrict' }),
    receiptNumber: integer('receipt_number').notNull(),
    status: stockReceiptStatusEnum('status').notNull().default('draft'),
    currency: varchar('currency', { length: 3 }).notNull().default('RSD'),
    totalMinor: integer('total_minor').notNull().default(0),
    receivedByEmployeeId: uuid('received_by_employee_id').references(() => employees.id, {
      onDelete: 'set null',
    }),
    note: text('note'),
    receivedAt: timestamp('received_at', { withTimezone: true }),
    postedAt: timestamp('posted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantNumberIdx: uniqueIndex('stock_receipts_tenant_number_idx').on(
      table.tenantId,
      table.receiptNumber
    ),
    tenantIdx: index('stock_receipts_tenant_idx').on(table.tenantId),
    poIdx: index('stock_receipts_po_idx').on(table.purchaseOrderId),
    warehouseIdx: index('stock_receipts_warehouse_idx').on(table.warehouseId),
    statusIdx: index('stock_receipts_status_idx').on(table.tenantId, table.status),
  })
);

export const stockReceiptLines = pgTable(
  'stock_receipt_lines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    stockReceiptId: uuid('stock_receipt_id')
      .notNull()
      .references(() => stockReceipts.id, { onDelete: 'cascade' }),
    inventoryProductId: uuid('inventory_product_id').references(() => inventoryProducts.id, {
      onDelete: 'set null',
    }),
    purchaseOrderLineId: uuid('purchase_order_line_id').references(() => purchaseOrderLines.id, {
      onDelete: 'set null',
    }),
    quantity: numeric('quantity', { precision: 20, scale: 6 }).notNull(),
    unitCostMinor: integer('unit_cost_minor').notNull().default(0),
    lineTotalMinor: integer('line_total_minor').notNull().default(0),
    batchRef: varchar('batch_ref', { length: 100 }),
    expiryDate: timestamp('expiry_date', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    receiptIdx: index('stock_receipt_lines_receipt_idx').on(table.stockReceiptId),
    productIdx: index('stock_receipt_lines_product_idx').on(table.inventoryProductId),
  })
);

export const stockCounts = pgTable(
  'stock_counts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    warehouseId: uuid('warehouse_id')
      .notNull()
      .references(() => warehouses.id, { onDelete: 'restrict' }),
    status: stockCountStatusEnum('status').notNull().default('draft'),
    countedByEmployeeId: uuid('counted_by_employee_id').references(() => employees.id, {
      onDelete: 'set null',
    }),
    note: text('note'),
    countedAt: timestamp('counted_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    postedAt: timestamp('posted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index('stock_counts_tenant_idx').on(table.tenantId),
    warehouseIdx: index('stock_counts_warehouse_idx').on(table.warehouseId, table.createdAt),
    statusIdx: index('stock_counts_status_idx').on(table.warehouseId, table.status),
  })
);

export const stockCountLines = pgTable(
  'stock_count_lines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    stockCountId: uuid('stock_count_id')
      .notNull()
      .references(() => stockCounts.id, { onDelete: 'cascade' }),
    inventoryProductId: uuid('inventory_product_id')
      .notNull()
      .references(() => inventoryProducts.id, { onDelete: 'cascade' }),
    systemQuantity: numeric('system_quantity', { precision: 20, scale: 6 }).notNull().default('0'),
    countedQuantity: numeric('counted_quantity', { precision: 20, scale: 6 }),
    variance: numeric('variance', { precision: 20, scale: 6 }),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    countIdx: index('stock_count_lines_count_idx').on(table.stockCountId),
    countProductIdx: uniqueIndex('stock_count_lines_count_product_idx').on(
      table.stockCountId,
      table.inventoryProductId
    ),
    productIdx: index('stock_count_lines_product_idx').on(table.inventoryProductId),
  })
);

// Recipe / bill-of-materials: how a sold catalog product consumes inventory items
export const productIngredients = pgTable(
  'product_ingredients',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    inventoryProductId: uuid('inventory_product_id')
      .notNull()
      .references(() => inventoryProducts.id, { onDelete: 'cascade' }),
    quantityPerUnit: numeric('quantity_per_unit', { precision: 20, scale: 6 }).notNull(),
    unitOfMeasureId: uuid('unit_of_measure_id').references(() => unitsOfMeasure.id, {
      onDelete: 'set null',
    }),
    isWasteable: boolean('is_wasteable').notNull().default(false),
    displayOrder: integer('display_order').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index('product_ingredients_tenant_idx').on(table.tenantId),
    productIdx: index('product_ingredients_product_idx').on(table.productId),
    productIngredientIdx: uniqueIndex('product_ingredients_product_inventory_idx').on(
      table.productId,
      table.inventoryProductId
    ),
  })
);

// Relations — Inventory & Procurement
export const unitOfMeasureRelations = relations(unitsOfMeasure, ({ one }) => ({
  tenant: one(tenants, { fields: [unitsOfMeasure.tenantId], references: [tenants.id] }),
  baseUnit: one(unitsOfMeasure, {
    fields: [unitsOfMeasure.baseUnitId],
    references: [unitsOfMeasure.id],
  }),
}));

export const warehouseRelations = relations(warehouses, ({ one, many }) => ({
  tenant: one(tenants, { fields: [warehouses.tenantId], references: [tenants.id] }),
  location: one(locations, { fields: [warehouses.locationId], references: [locations.id] }),
  levels: many(inventoryLevels),
}));

export const supplierRelations = relations(suppliers, ({ one, many }) => ({
  tenant: one(tenants, { fields: [suppliers.tenantId], references: [tenants.id] }),
  purchaseOrders: many(purchaseOrders),
  receipts: many(stockReceipts),
}));

export const inventoryProductRelations = relations(inventoryProducts, ({ one, many }) => ({
  tenant: one(tenants, { fields: [inventoryProducts.tenantId], references: [tenants.id] }),
  product: one(products, { fields: [inventoryProducts.productId], references: [products.id] }),
  unitOfMeasure: one(unitsOfMeasure, {
    fields: [inventoryProducts.unitOfMeasureId],
    references: [unitsOfMeasure.id],
  }),
  levels: many(inventoryLevels),
  movements: many(inventoryMovements),
}));

export const inventoryLevelRelations = relations(inventoryLevels, ({ one }) => ({
  tenant: one(tenants, { fields: [inventoryLevels.tenantId], references: [tenants.id] }),
  warehouse: one(warehouses, {
    fields: [inventoryLevels.warehouseId],
    references: [warehouses.id],
  }),
  inventoryProduct: one(inventoryProducts, {
    fields: [inventoryLevels.inventoryProductId],
    references: [inventoryProducts.id],
  }),
}));

export const inventoryMovementRelations = relations(inventoryMovements, ({ one }) => ({
  tenant: one(tenants, { fields: [inventoryMovements.tenantId], references: [tenants.id] }),
  inventoryProduct: one(inventoryProducts, {
    fields: [inventoryMovements.inventoryProductId],
    references: [inventoryProducts.id],
  }),
  warehouse: one(warehouses, {
    fields: [inventoryMovements.warehouseId],
    references: [warehouses.id],
  }),
  fromWarehouse: one(warehouses, {
    fields: [inventoryMovements.fromWarehouseId],
    references: [warehouses.id],
  }),
  toWarehouse: one(warehouses, {
    fields: [inventoryMovements.toWarehouseId],
    references: [warehouses.id],
  }),
  employee: one(employees, { fields: [inventoryMovements.employeeId], references: [employees.id] }),
}));

export const purchaseOrderRelations = relations(purchaseOrders, ({ one, many }) => ({
  tenant: one(tenants, { fields: [purchaseOrders.tenantId], references: [tenants.id] }),
  location: one(locations, { fields: [purchaseOrders.locationId], references: [locations.id] }),
  supplier: one(suppliers, { fields: [purchaseOrders.supplierId], references: [suppliers.id] }),
  warehouse: one(warehouses, { fields: [purchaseOrders.warehouseId], references: [warehouses.id] }),
  lines: many(purchaseOrderLines),
  receipts: many(stockReceipts),
}));

export const purchaseOrderLineRelations = relations(purchaseOrderLines, ({ one, many }) => ({
  purchaseOrder: one(purchaseOrders, {
    fields: [purchaseOrderLines.purchaseOrderId],
    references: [purchaseOrders.id],
  }),
  inventoryProduct: one(inventoryProducts, {
    fields: [purchaseOrderLines.inventoryProductId],
    references: [inventoryProducts.id],
  }),
  receiptLines: many(stockReceiptLines),
}));

export const stockReceiptRelations = relations(stockReceipts, ({ one, many }) => ({
  tenant: one(tenants, { fields: [stockReceipts.tenantId], references: [tenants.id] }),
  purchaseOrder: one(purchaseOrders, {
    fields: [stockReceipts.purchaseOrderId],
    references: [purchaseOrders.id],
  }),
  supplier: one(suppliers, { fields: [stockReceipts.supplierId], references: [suppliers.id] }),
  warehouse: one(warehouses, { fields: [stockReceipts.warehouseId], references: [warehouses.id] }),
  lines: many(stockReceiptLines),
}));

export const stockReceiptLineRelations = relations(stockReceiptLines, ({ one }) => ({
  stockReceipt: one(stockReceipts, {
    fields: [stockReceiptLines.stockReceiptId],
    references: [stockReceipts.id],
  }),
  inventoryProduct: one(inventoryProducts, {
    fields: [stockReceiptLines.inventoryProductId],
    references: [inventoryProducts.id],
  }),
  purchaseOrderLine: one(purchaseOrderLines, {
    fields: [stockReceiptLines.purchaseOrderLineId],
    references: [purchaseOrderLines.id],
  }),
}));

export const stockCountRelations = relations(stockCounts, ({ one, many }) => ({
  tenant: one(tenants, { fields: [stockCounts.tenantId], references: [tenants.id] }),
  warehouse: one(warehouses, { fields: [stockCounts.warehouseId], references: [warehouses.id] }),
  lines: many(stockCountLines),
}));

export const stockCountLineRelations = relations(stockCountLines, ({ one }) => ({
  stockCount: one(stockCounts, {
    fields: [stockCountLines.stockCountId],
    references: [stockCounts.id],
  }),
  inventoryProduct: one(inventoryProducts, {
    fields: [stockCountLines.inventoryProductId],
    references: [inventoryProducts.id],
  }),
}));

export const productIngredientRelations = relations(productIngredients, ({ one }) => ({
  tenant: one(tenants, { fields: [productIngredients.tenantId], references: [tenants.id] }),
  product: one(products, { fields: [productIngredients.productId], references: [products.id] }),
  inventoryProduct: one(inventoryProducts, {
    fields: [productIngredients.inventoryProductId],
    references: [inventoryProducts.id],
  }),
  unitOfMeasure: one(unitsOfMeasure, {
    fields: [productIngredients.unitOfMeasureId],
    references: [unitsOfMeasure.id],
  }),
}));

export type TaxProfile = typeof taxProfiles.$inferSelect;
export type NewTaxProfile = typeof taxProfiles.$inferInsert;
export type Category = typeof categories.$inferSelect;
export type NewCategory = typeof categories.$inferInsert;
export type Product = typeof products.$inferSelect;
export type NewProduct = typeof products.$inferInsert;
export type ProductVariant = typeof productVariants.$inferSelect;
export type NewProductVariant = typeof productVariants.$inferInsert;
export type ModifierGroup = typeof modifierGroups.$inferSelect;
export type NewModifierGroup = typeof modifierGroups.$inferInsert;
export type Modifier = typeof modifiers.$inferSelect;
export type NewModifier = typeof modifiers.$inferInsert;
export type PriceList = typeof priceLists.$inferSelect;
export type NewPriceList = typeof priceLists.$inferInsert;
export type PriceListItem = typeof priceListItems.$inferSelect;
export type NewPriceListItem = typeof priceListItems.$inferInsert;
export type Order = typeof orders.$inferSelect;
export type NewOrder = typeof orders.$inferInsert;
export type OrderItem = typeof orderItems.$inferSelect;
export type NewOrderItem = typeof orderItems.$inferInsert;
export type OrderItemModifier = typeof orderItemModifiers.$inferSelect;
export type NewOrderItemModifier = typeof orderItemModifiers.$inferInsert;
export type Payment = typeof payments.$inferSelect;
export type NewPayment = typeof payments.$inferInsert;
export type PaymentMethod = typeof paymentMethods.$inferSelect;
export type NewPaymentMethod = typeof paymentMethods.$inferInsert;
export type CashSession = typeof cashSessions.$inferSelect;
export type NewCashSession = typeof cashSessions.$inferInsert;
export type CashMovement = typeof cashMovements.$inferSelect;
export type NewCashMovement = typeof cashMovements.$inferInsert;
export type Discount = typeof discounts.$inferSelect;
export type NewDiscount = typeof discounts.$inferInsert;
export type ShiftRosterEntry = typeof shiftRosterEntries.$inferSelect;
export type NewShiftRosterEntry = typeof shiftRosterEntries.$inferInsert;
export type Shift = typeof shifts.$inferSelect;
export type NewShift = typeof shifts.$inferInsert;
export type KitchenStation = typeof kitchenStations.$inferSelect;
export type NewKitchenStation = typeof kitchenStations.$inferInsert;
export type ProductionTicket = typeof productionTickets.$inferSelect;
export type NewProductionTicket = typeof productionTickets.$inferInsert;
export type ProductionTicketItem = typeof productionTicketItems.$inferSelect;
export type NewProductionTicketItem = typeof productionTicketItems.$inferInsert;
export type UnitOfMeasure = typeof unitsOfMeasure.$inferSelect;
export type NewUnitOfMeasure = typeof unitsOfMeasure.$inferInsert;
export type Warehouse = typeof warehouses.$inferSelect;
export type NewWarehouse = typeof warehouses.$inferInsert;
export type Supplier = typeof suppliers.$inferSelect;
export type NewSupplier = typeof suppliers.$inferInsert;
export type InventoryProduct = typeof inventoryProducts.$inferSelect;
export type NewInventoryProduct = typeof inventoryProducts.$inferInsert;
export type InventoryLevel = typeof inventoryLevels.$inferSelect;
export type NewInventoryLevel = typeof inventoryLevels.$inferInsert;
export type InventoryMovement = typeof inventoryMovements.$inferSelect;
export type NewInventoryMovement = typeof inventoryMovements.$inferInsert;
export type PurchaseOrder = typeof purchaseOrders.$inferSelect;
export type NewPurchaseOrder = typeof purchaseOrders.$inferInsert;
export type PurchaseOrderLine = typeof purchaseOrderLines.$inferSelect;
export type NewPurchaseOrderLine = typeof purchaseOrderLines.$inferInsert;
export type StockReceipt = typeof stockReceipts.$inferSelect;
export type NewStockReceipt = typeof stockReceipts.$inferInsert;
export type StockReceiptLine = typeof stockReceiptLines.$inferSelect;
export type NewStockReceiptLine = typeof stockReceiptLines.$inferInsert;
export type StockCount = typeof stockCounts.$inferSelect;
export type NewStockCount = typeof stockCounts.$inferInsert;
export type StockCountLine = typeof stockCountLines.$inferSelect;
export type NewStockCountLine = typeof stockCountLines.$inferInsert;
export type ProductIngredient = typeof productIngredients.$inferSelect;
export type NewProductIngredient = typeof productIngredients.$inferInsert;

// ----------------------------------------------------------------------------
// Phase 1 — Device Registry (pairing / registration / revoke)
// ----------------------------------------------------------------------------

export const deviceTypeEnum = pgEnum('device_type', [
  'pos',
  'kds',
  'site_gateway',
  'backoffice_terminal',
  'print_agent',
  'owner_mobile',
]);
export const deviceStatusEnum = pgEnum('device_status', ['active', 'revoked']);
// ADR-0021 staged rollout — which release
// channel this device's Gateway/POS/KDS build pulls from. Default 'stable' so
// every existing/newly-registered device is conservative until an operator
// deliberately moves it into 'pilot'/'internal' for early rollout.
export const deviceUpdateChannelEnum = pgEnum('device_update_channel', [
  'internal',
  'pilot',
  'stable',
]);

export const devices = pgTable(
  'devices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id').references(() => locations.id, { onDelete: 'set null' }),
    deviceType: deviceTypeEnum('device_type').notNull(),
    name: varchar('name', { length: 150 }).notNull(),
    platform: varchar('platform', { length: 100 }),
    appVersion: varchar('app_version', { length: 50 }),
    stationId: varchar('station_id', { length: 100 }),
    // SHA-256 hex digest of the device credential issued at pairing time (lookup hash,
    // not a password hash — see docs/superpowers/specs/2026-08-17-device-registry-design.md §3).
    // NULL only for a terminal row (parent_device_id set): the gateway vouches for it. The
    // devices_credential_or_parent_chk constraint (migration 0041) refuses any other NULL.
    credentialHash: varchar('credential_hash', { length: 128 }),
    parentDeviceId: uuid('parent_device_id').references((): AnyPgColumn => devices.id),
    locatorHash: varchar('locator_hash', { length: 128 }),
    lanUrls: jsonb('lan_urls').$type<string[]>(),
    pairedOffline: boolean('paired_offline').notNull().default(false),
    kitchenStationId: uuid('kitchen_station_id').references(() => kitchenStations.id, {
      onDelete: 'set null',
    }),
    // Gateway-clock time a terminal was last reported; only used to see that a report advanced.
    gatewaySeenAt: timestamp('gateway_seen_at', { withTimezone: true }),
    legacyTerminalCount: integer('legacy_terminal_count').notNull().default(0),
    status: deviceStatusEnum('status').notNull().default('active'),
    updateChannel: deviceUpdateChannelEnum('update_channel').notNull().default('stable'),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    registeredAt: timestamp('registered_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index('devices_tenant_idx').on(table.tenantId),
    locationIdx: index('devices_location_idx').on(table.locationId),
    statusIdx: index('devices_status_idx').on(table.tenantId, table.status),
    // 0044: where() looks a terminal up by its locator digest, and every child-of-gateway read
    // (guard, heartbeat, revoke cascade) filters on parent_device_id.
    locatorHashIdx: index('devices_locator_hash_idx').on(table.locatorHash),
    parentDeviceIdx: index('devices_parent_device_idx').on(table.parentDeviceId),
  })
);

export const devicePairingCodes = pgTable(
  'device_pairing_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id').references(() => locations.id, { onDelete: 'set null' }),
    deviceType: deviceTypeEnum('device_type').notNull(),
    // SHA-256 hex digest of the plaintext one-time pairing code.
    codeHash: varchar('code_hash', { length: 64 }).notNull(),
    createdByEmployeeId: uuid('created_by_employee_id').references(() => employees.id, {
      onDelete: 'set null',
    }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }),
    redeemedDeviceId: uuid('redeemed_device_id').references(() => devices.id, {
      onDelete: 'set null',
    }),
    // Set when a gateway issued the code: the terminal it creates becomes that gateway's child.
    authorityDeviceId: uuid('authority_device_id').references(() => devices.id),
    kitchenStationId: uuid('kitchen_station_id').references(() => kitchenStations.id, {
      onDelete: 'set null',
    }),
    displayName: varchar('display_name', { length: 150 }),
    // The announcement the wizard operator picked for a gateway link code; when set, only the
    // gateway holding that announcement's secret can redeem the code.
    locatedAnnounceId: varchar('located_announce_id', { length: 64 }),
    // Set by locate when it offered announced gateways for this code. From then on the code can
    // only be redeemed with a recorded pick (located_announce_id), never without one.
    locatedAt: timestamp('located_at', { withTimezone: true }),
    // The public IP locate saw when it offered announced gateways for this code. The announcements
    // the code may be picked from are matched on THIS address, not on whoever calls later, so an
    // owner working away from the restaurant can still pick (the pick itself stays authenticated).
    locatedIp: varchar('located_ip', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index('device_pairing_codes_tenant_idx').on(table.tenantId),
    codeHashIdx: uniqueIndex('device_pairing_codes_code_hash_idx').on(table.codeHash),
    expiresIdx: index('device_pairing_codes_expires_idx').on(table.expiresAt),
  })
);

// A gateway on a restaurant LAN announces itself so a browser on the same public IP can find it.
export const gatewayAnnouncements = pgTable(
  'gateway_announcements',
  {
    announceId: varchar('announce_id', { length: 64 }).primaryKey(),
    publicIp: varchar('public_ip', { length: 64 }).notNull(),
    lanUrls: jsonb('lan_urls').$type<string[]>().notNull(),
    hostname: varchar('hostname', { length: 100 }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
    // SHA-256 of the secret returned once to the announcing gateway; null on pre-0042 rows.
    secretHash: varchar('secret_hash', { length: 64 }),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    // Claim code (0049): SHA-256 of the 8-char code the gateway shows; the plain code is returned
    // once at mint and never stored. Valid 15 minutes from minting.
    claimCodeHash: varchar('claim_code_hash', { length: 64 }),
    claimExpiresAt: timestamp('claim_expires_at', { withTimezone: true }),
    // Filled by the one conditional UPDATE that binds the announcement to a tenant + location.
    // claimedAt non-null means announce must not mint another code for it.
    claimedTenantId: uuid('claimed_tenant_id'),
    claimedLocationId: uuid('claimed_location_id'),
    claimedBy: varchar('claimed_by', { length: 64 }),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
  },
  (table) => ({
    ipSeenIdx: index('gateway_announcements_ip_seen_idx').on(table.publicIp, table.lastSeenAt),
  })
);

// ADR-0021 — platform-wide (NOT per-tenant) reference of "what's the latest
// site-gateway version for this channel". A stand-in for a real release
// manifest feed (ADR-0021's UpdateManager fetches a per-device manifest URL
// from object storage, not this table directly) — this is only what backs
// POST /devices/:id/update-channel's `latestVersionForChannel` until
// that manifest feed exists. `channel` is both PK and FK-shaped (references
// the same 3 enum values as devices.update_channel) by construction, not by
// a DB constraint, since Postgres enums don't support cross-table FK syntax.
export const deviceUpdateChannelVersions = pgTable('device_update_channel_versions', {
  channel: deviceUpdateChannelEnum('channel').primaryKey(),
  latestVersion: varchar('latest_version', { length: 50 }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const deviceRelations = relations(devices, ({ one, many }) => ({
  tenant: one(tenants, { fields: [devices.tenantId], references: [tenants.id] }),
  location: one(locations, { fields: [devices.locationId], references: [locations.id] }),
  pairingCodes: many(devicePairingCodes),
}));

export const devicePairingCodeRelations = relations(devicePairingCodes, ({ one }) => ({
  tenant: one(tenants, { fields: [devicePairingCodes.tenantId], references: [tenants.id] }),
  location: one(locations, { fields: [devicePairingCodes.locationId], references: [locations.id] }),
  createdByEmployee: one(employees, {
    fields: [devicePairingCodes.createdByEmployeeId],
    references: [employees.id],
  }),
  redeemedDevice: one(devices, {
    fields: [devicePairingCodes.redeemedDeviceId],
    references: [devices.id],
  }),
}));

// A till or kitchen screen asked its gateway to be approved; the gateway relayed it here (migration
// 0046, which carries the full rationale). Decided only by a conditional UPDATE on status.
// 'withdrawn' (0047): the gateway took it back after a till approved it while offline.
export const terminalPairingRequests = pgTable(
  'terminal_pairing_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'cascade' }),
    gatewayDeviceId: uuid('gateway_device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    localRequestId: text('local_request_id').notNull(),
    deviceType: text('device_type').$type<'pos' | 'kds'>().notNull(),
    suggestedName: text('suggested_name').notNull(),
    verificationCode: text('verification_code').notNull(),
    status: text('status')
      .$type<'pending' | 'approved' | 'rejected' | 'expired' | 'withdrawn'>()
      .notNull()
      .default('pending'),
    kitchenStationId: uuid('kitchen_station_id').references(() => kitchenStations.id, {
      onDelete: 'set null',
    }),
    terminalDeviceId: uuid('terminal_device_id').references(() => devices.id, {
      onDelete: 'set null',
    }),
    decidedByEmployeeId: uuid('decided_by_employee_id').references(() => employees.id, {
      onDelete: 'set null',
    }),
    // Plaintext locator of the approved terminal, kept only until the gateway acknowledges.
    pendingLocatorToken: text('pending_locator_token'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
    // 0048: an approval the gateway could not apply (its terminal was revoked). Status stays
    // 'approved' -- the owner did approve -- and these say it was never applied, and why.
    unappliedAt: timestamp('unapplied_at', { withTimezone: true }),
    unappliedReason: text('unapplied_reason').$type<'not_applied' | 'lost'>(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('terminal_pairing_requests_gateway_local_idx').on(
      table.gatewayDeviceId,
      table.localRequestId
    ),
    index('terminal_pairing_requests_tenant_location_status_idx').on(
      table.tenantId,
      table.locationId,
      table.status
    ),
    check(
      'terminal_pairing_requests_status_check',
      sql`${table.status} IN ('pending', 'approved', 'rejected', 'expired', 'withdrawn')`
    ),
    check(
      'terminal_pairing_requests_device_type_check',
      sql`${table.deviceType} IN ('pos', 'kds')`
    ),
    check('terminal_pairing_requests_code_check', sql`${table.verificationCode} ~ '^[0-9]{6}$'`),
    // Named the way PostgreSQL names 0048's inline column CHECK.
    check(
      'terminal_pairing_requests_unapplied_reason_check',
      sql`${table.unappliedReason} IN ('not_applied', 'lost')`
    ),
  ]
);

export type TerminalPairingRequest = typeof terminalPairingRequests.$inferSelect;

export type Device = typeof devices.$inferSelect;
export type NewDevice = typeof devices.$inferInsert;
export type DevicePairingCode = typeof devicePairingCodes.$inferSelect;
export type NewDevicePairingCode = typeof devicePairingCodes.$inferInsert;

// ---------------------------------------------------------------------------
// Module-entitlement precedence chain (Phase 1 §7): LOCAL TENANT DISABLE /
// LOCATION DISABLE tiers, below the licence from Centralni admin (see ModuleGuard).
//
// `set_by_actor_type` used to separate a central operator's override from the
// restaurant's own switch. That operator UI is gone -- Centralni admin switches
// modules on the licence itself -- and migration 0038 deleted the operator rows.
// The database enum keeps the retired label (Postgres has no DROP VALUE, and
// rewriting the column buys nothing); leaving it out here means the code can
// never write it again. The column and the unique index stay as they are.
export const moduleSettingActorTypeEnum = pgEnum('module_setting_actor_type', ['tenant_admin']);

export const tenantModuleSettings = pgTable(
  'tenant_module_settings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    moduleKey: varchar('module_key', { length: 100 }).notNull(),
    // true = re-enable a licensed module the restaurant had switched off itself
    // (never beyond the licence — see ModuleGuard), false = switched off.
    enabled: boolean('enabled').notNull(),
    setByActorType: moduleSettingActorTypeEnum('set_by_actor_type').notNull(),
    // Employee id of whoever set this row, as a string (mirrors
    // `auditLogs.actorId`'s convention of not FK-ing the actor).
    setBy: varchar('set_by', { length: 100 }).notNull(),
    setAt: timestamp('set_at', { withTimezone: true }).notNull().defaultNow(),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    // One row per (tenant, module, actor type): a new PATCH upserts in place
    // rather than accumulating history (module_state_history, §24.7, is the
    // audit trail — out of scope here).
    tenantModuleActorIdx: uniqueIndex('tenant_module_settings_tenant_module_actor_idx').on(
      table.tenantId,
      table.moduleKey,
      table.setByActorType
    ),
    tenantIdx: index('tenant_module_settings_tenant_idx').on(table.tenantId),
  })
);

export const locationModuleSettings = pgTable(
  'location_module_settings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Denormalized alongside locationId per Phase 1 §24.4's column list —
    // lets ModuleGuard/queries scope by tenant without a join to `locations`.
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'cascade' }),
    moduleKey: varchar('module_key', { length: 100 }).notNull(),
    // Location-disable can only force OFF (§7 tier 8 sits below tenant-level
    // tiers and can only narrow access further), so `enabled` is always false
    // for a row that exists; there is no location-level "force on".
    enabled: boolean('enabled').notNull().default(false),
    setBy: varchar('set_by', { length: 100 }).notNull(),
    setAt: timestamp('set_at', { withTimezone: true }).notNull().defaultNow(),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    locationModuleIdx: uniqueIndex('location_module_settings_location_module_idx').on(
      table.locationId,
      table.moduleKey
    ),
    tenantIdx: index('location_module_settings_tenant_idx').on(table.tenantId),
    locationIdx: index('location_module_settings_location_idx').on(table.locationId),
  })
);

export const tenantModuleSettingRelations = relations(tenantModuleSettings, ({ one }) => ({
  tenant: one(tenants, { fields: [tenantModuleSettings.tenantId], references: [tenants.id] }),
}));

export const locationModuleSettingRelations = relations(locationModuleSettings, ({ one }) => ({
  tenant: one(tenants, { fields: [locationModuleSettings.tenantId], references: [tenants.id] }),
  location: one(locations, {
    fields: [locationModuleSettings.locationId],
    references: [locations.id],
  }),
}));

export type TenantModuleSetting = typeof tenantModuleSettings.$inferSelect;
export type NewTenantModuleSetting = typeof tenantModuleSettings.$inferInsert;
export type LocationModuleSetting = typeof locationModuleSettings.$inferSelect;
export type NewLocationModuleSetting = typeof locationModuleSettings.$inferInsert;

// ---------------------------------------------------------------------------
// PHASE 6 §23-28, §49-50 — Notification Engine
//
// Business Event -> Notification Rule Engine -> Notification Event ->
// Delivery Queue -> Push / In-App / Email adapter (§23). Modeled as four
// tables:
//   - notification_rules: per-tenant configurable trigger (event type +
//     condition + severity + channels + cooldown). `is_locked` implements
//     §26 "critical/compliance notifications ne mogu se potpuno ugasiti za
//     Owner/Admin" — UI/service must refuse to disable a locked rule.
//   - notification_events: the deduplicated "alert" itself (§28) — one row
//     per (tenant, dedup_key) that flips between 'active' and 'recovered'
//     instead of accumulating duplicate rows while a condition persists.
//   - notification_deliveries: per-recipient, per-channel delivery log
//     (§50) — QUEUED/SENT/DELIVERED/FAILED/EXPIRED. A failed push must never
//     roll back or mutate the business event (§50) — deliveries are
//     append-only and independent of notification_events' lifecycle.
//   - notification_preferences: per-employee, per-event-type, per-channel
//     opt-in/out (§26).
//   - push_tokens: per-employee/device push token registry (§49) — supports
//     multiple devices per user and safe rotation (a token is a device
//     credential, never a user identity).
// ---------------------------------------------------------------------------

export const notificationSeverityEnum = pgEnum('notification_severity', [
  'info',
  'warning',
  'high',
  'critical',
]);
export const notificationEventStatusEnum = pgEnum('notification_event_status', [
  'active',
  'recovered',
]);
export const notificationChannelEnum = pgEnum('notification_channel', [
  'in_app',
  'push',
  'email',
  // Unlike the three above, 'webhook' addresses a system rather than a person:
  // it is delivered once per event to the tenant's configured endpoint, with
  // notification_deliveries.employee_id left NULL. See
  // notificationWebhookEndpoints below.
  'webhook',
]);
export const notificationDeliveryStatusEnum = pgEnum('notification_delivery_status', [
  'queued',
  'sent',
  'delivered',
  'failed',
  'expired',
]);
export const pushPlatformEnum = pgEnum('push_platform', ['android', 'ios', 'web']);

export const notificationRules = pgTable(
  'notification_rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    // Stable catalog key, e.g. 'inventory.low_stock', 'kds.ticket_late',
    // 'fiscalization.provider_offline' (§24 categories).
    ruleKey: varchar('rule_key', { length: 150 }).notNull(),
    name: varchar('name', { length: 200 }).notNull(),
    category: varchar('category', { length: 50 }).notNull(),
    eventType: varchar('event_type', { length: 150 }).notNull(),
    severity: notificationSeverityEnum('severity').notNull().default('warning'),
    enabled: boolean('enabled').notNull().default(true),
    // Threshold/comparator config evaluated against the incoming business
    // event payload, e.g. { field: 'quantityOnHand', op: 'lte', value: 0 }.
    conditions: jsonb('conditions').notNull().default({}),
    channels: jsonb('channels').notNull().default(['in_app']),
    cooldownSeconds: integer('cooldown_seconds').notNull().default(1800),
    locationScope: jsonb('location_scope'),
    // §26: some security/compliance rules (fiscalization CRITICAL, subscription
    // expired) may not be fully disabled for Owner/Admin roles.
    isLocked: boolean('is_locked').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantRuleKeyIdx: uniqueIndex('notification_rules_tenant_rule_key_idx').on(
      table.tenantId,
      table.ruleKey
    ),
    tenantEventTypeIdx: index('notification_rules_tenant_event_type_idx').on(
      table.tenantId,
      table.eventType
    ),
  })
);

export const notificationEvents = pgTable(
  'notification_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    ruleId: uuid('rule_id').references(() => notificationRules.id, { onDelete: 'set null' }),
    locationId: uuid('location_id').references(() => locations.id, { onDelete: 'set null' }),
    eventType: varchar('event_type', { length: 150 }).notNull(),
    // Deduplication key (§28) — e.g. `kds.station_offline:{stationId}`. A
    // second occurrence with the same key while still ACTIVE bumps
    // last_detected_at/occurrence_count instead of creating a new row; a
    // RECOVERED event that fires again re-activates the same row.
    dedupKey: varchar('dedup_key', { length: 300 }).notNull(),
    severity: notificationSeverityEnum('severity').notNull().default('warning'),
    status: notificationEventStatusEnum('status').notNull().default('active'),
    title: varchar('title', { length: 255 }).notNull(),
    body: text('body'),
    payload: jsonb('payload').notNull().default({}),
    firstDetectedAt: timestamp('first_detected_at', { withTimezone: true }).notNull().defaultNow(),
    lastDetectedAt: timestamp('last_detected_at', { withTimezone: true }).notNull().defaultNow(),
    recoveredAt: timestamp('recovered_at', { withTimezone: true }),
    occurrenceCount: integer('occurrence_count').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantDedupIdx: uniqueIndex('notification_events_tenant_dedup_idx').on(
      table.tenantId,
      table.dedupKey
    ),
    tenantStatusIdx: index('notification_events_tenant_status_idx').on(
      table.tenantId,
      table.status
    ),
    tenantEventTypeIdx: index('notification_events_tenant_event_type_idx').on(
      table.tenantId,
      table.eventType
    ),
  })
);

export const notificationDeliveries = pgTable(
  'notification_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    notificationEventId: uuid('notification_event_id')
      .notNull()
      .references(() => notificationEvents.id, { onDelete: 'cascade' }),
    employeeId: uuid('employee_id').references(() => employees.id, { onDelete: 'set null' }),
    channel: notificationChannelEnum('channel').notNull(),
    status: notificationDeliveryStatusEnum('status').notNull().default('queued'),
    providerMessageId: varchar('provider_message_id', { length: 255 }),
    // Every per-device ticket this delivery produced, as
    // [{ "ticketId": "...", "token": "..." }].
    //
    // WHY THIS EXISTS ALONGSIDE provider_message_id: one delivery fans out to
    // every active push token of the recipient, so a send yields N tickets, and
    // Expo's receipts pass (POST /push/getReceipts) reports per-TICKET results
    // that must be mapped back to the exact device token in order to revoke it
    // on `DeviceNotRegistered`. provider_message_id is a single varchar(255)
    // holding only the FIRST accepted ticket and carries no token association,
    // so it cannot drive that pass. It is left untouched (same meaning, same
    // readers) and this column is purely additive.
    providerTickets: jsonb('provider_tickets'),
    // Honest failure reason (e.g. "push provider not configured") — §50: a
    // failed delivery must be visible, never silently swallowed and never
    // mutate the underlying business event/order/etc.
    error: text('error'),
    queuedAt: timestamp('queued_at', { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    failedAt: timestamp('failed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantEventIdx: index('notification_deliveries_tenant_event_idx').on(
      table.tenantId,
      table.notificationEventId
    ),
    employeeIdx: index('notification_deliveries_employee_idx').on(table.employeeId),
    statusIdx: index('notification_deliveries_status_idx').on(table.status),
  })
);

export const notificationPreferences = pgTable(
  'notification_preferences',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    employeeId: uuid('employee_id')
      .notNull()
      .references(() => employees.id, { onDelete: 'cascade' }),
    // '*' matches every event type (a catch-all row) — a specific eventType
    // row (if present) takes precedence over '*' for that type.
    eventType: varchar('event_type', { length: 150 }).notNull().default('*'),
    channel: notificationChannelEnum('channel').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    minSeverity: notificationSeverityEnum('min_severity').notNull().default('info'),
    locationScope: jsonb('location_scope'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    employeeEventChannelIdx: uniqueIndex('notification_preferences_employee_event_channel_idx').on(
      table.tenantId,
      table.employeeId,
      table.eventType,
      table.channel
    ),
  })
);

export const pushTokens = pgTable(
  'push_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    employeeId: uuid('employee_id')
      .notNull()
      .references(() => employees.id, { onDelete: 'cascade' }),
    token: varchar('token', { length: 512 }).notNull(),
    platform: pushPlatformEnum('platform').notNull(),
    deviceId: varchar('device_id', { length: 255 }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantTokenIdx: uniqueIndex('push_tokens_tenant_token_idx').on(table.tenantId, table.token),
    employeeIdx: index('push_tokens_employee_idx').on(table.employeeId),
  })
);

/**
 * Outbound webhook endpoints — the destination for the `webhook` notification
 * channel.
 *
 * Sits beside push_tokens rather than mirroring it, because the two answer
 * different questions. push_tokens resolves "which devices does THIS EMPLOYEE
 * have"; this table resolves "where does THIS TENANT want its events sent".
 * A webhook addresses the restaurant's own software, so a webhook delivery
 * fires once per event with `notification_deliveries.employee_id` NULL, rather
 * than once per matched employee — which for an integration endpoint would be
 * duplicate delivery rather than fan-out.
 *
 * Consequence worth stating here, where it is discovered: `notification_
 * preferences` is keyed by (employee, channel) and therefore cannot express a
 * tenant-level channel at all. `enabled` below IS the webhook channel's
 * switch; code that filters by preference must skip webhook rather than look
 * for a row that can never exist.
 */
export const notificationWebhookEndpoints = pgTable(
  'notification_webhook_endpoints',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    // text, not a length-limited varchar: a webhook URL routinely carries a
    // path token, and a limit here would reject legitimate endpoints.
    url: text('url').notNull(),
    // Shared secret for the outbound signature, mirroring the inbound scheme in
    // subscription-webhook-signature.service.ts so this project has ONE webhook
    // convention: hex(HMAC-SHA256(secret, `${timestamp}.${body}`)) sent as
    // X-Webhook-Signature alongside X-Webhook-Timestamp.
    //
    // Never logged and never returned by an API response. `redaction.ts`
    // already treats `webhooksecret` as a redacted key.
    secret: text('secret').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    // Operator-facing label so two endpoints can be told apart.
    description: varchar('description', { length: 255 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    // Every read is "the enabled endpoint(s) for this tenant", resolved once
    // per dispatched event. Tenant first: it is the equality predicate, and
    // `enabled` only narrows it.
    tenantIdx: index('notification_webhook_endpoints_tenant_idx').on(table.tenantId, table.enabled),
  })
);

/**
 * Per-location mapping to a third-party delivery marketplace (Wolt, Glovo). See
 * src/modules/delivery -- the restaurant owner enters their own credentials through
 * admin-web's Settings page, so this table stores the credential itself, encrypted at
 * rest (DeliverySecretEncryptionService, AES-256-GCM) rather than a reference to an env
 * var -- unlike apps/site-gateway's fiscal_profiles (a platform-operator-provisioned
 * secret, appropriately an env-var reference), this is tenant-supplied and has nowhere
 * else to live.
 */
export const deliveryPlatformConfigs = pgTable(
  'delivery_platform_configs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'cascade' }),
    platform: varchar('platform', { length: 20 }).notNull(),
    enabled: boolean('enabled').notNull().default(false),
    externalVenueId: varchar('external_venue_id', { length: 100 }),
    // "<iv hex>:<authTag hex>:<ciphertext hex>" -- see DeliverySecretEncryptionService.
    // apiKeyEncrypted is stored for future outbound calls (order-status updates back to
    // the platform) which this codebase does not make yet; webhookSecretEncrypted is the
    // one actively used today, to verify an incoming webhook's signature.
    apiKeyEncrypted: text('api_key_encrypted'),
    webhookSecretEncrypted: text('webhook_secret_encrypted'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index('delivery_platform_configs_tenant_idx').on(table.tenantId),
    locationPlatformIdx: uniqueIndex('delivery_platform_configs_location_platform_idx').on(
      table.locationId,
      table.platform
    ),
    // Webhook routing resolves a config by (platform, external_venue_id) with limit(1), so the
    // pair must be globally unique or one tenant can claim another's venue id (migration 0050).
    platformVenueIdx: uniqueIndex('delivery_platform_configs_platform_venue_idx')
      .on(table.platform, table.externalVenueId)
      .where(sql`${table.externalVenueId} IS NOT NULL`),
  })
);

// platform_login_background and platform_turnstile_settings were dropped in migration 0038:
// the login background and Turnstile keys are environment configuration now
// (LOGIN_BACKGROUND_URL, TURNSTILE_SITE_KEY, TURNSTILE_SECRET -- see modules/platform).

export const notificationRuleRelations = relations(notificationRules, ({ one, many }) => ({
  tenant: one(tenants, { fields: [notificationRules.tenantId], references: [tenants.id] }),
  events: many(notificationEvents),
}));

export const notificationEventRelations = relations(notificationEvents, ({ one, many }) => ({
  tenant: one(tenants, { fields: [notificationEvents.tenantId], references: [tenants.id] }),
  rule: one(notificationRules, {
    fields: [notificationEvents.ruleId],
    references: [notificationRules.id],
  }),
  location: one(locations, { fields: [notificationEvents.locationId], references: [locations.id] }),
  deliveries: many(notificationDeliveries),
}));

export const notificationDeliveryRelations = relations(notificationDeliveries, ({ one }) => ({
  tenant: one(tenants, { fields: [notificationDeliveries.tenantId], references: [tenants.id] }),
  event: one(notificationEvents, {
    fields: [notificationDeliveries.notificationEventId],
    references: [notificationEvents.id],
  }),
  employee: one(employees, {
    fields: [notificationDeliveries.employeeId],
    references: [employees.id],
  }),
}));

export const notificationPreferenceRelations = relations(notificationPreferences, ({ one }) => ({
  tenant: one(tenants, { fields: [notificationPreferences.tenantId], references: [tenants.id] }),
  employee: one(employees, {
    fields: [notificationPreferences.employeeId],
    references: [employees.id],
  }),
}));

export const pushTokenRelations = relations(pushTokens, ({ one }) => ({
  tenant: one(tenants, { fields: [pushTokens.tenantId], references: [tenants.id] }),
  employee: one(employees, { fields: [pushTokens.employeeId], references: [employees.id] }),
}));

export type NotificationRule = typeof notificationRules.$inferSelect;
export type NewNotificationRule = typeof notificationRules.$inferInsert;
export type NotificationEvent = typeof notificationEvents.$inferSelect;
export type NewNotificationEvent = typeof notificationEvents.$inferInsert;
export type NotificationDelivery = typeof notificationDeliveries.$inferSelect;
export type NewNotificationDelivery = typeof notificationDeliveries.$inferInsert;
export type NotificationPreference = typeof notificationPreferences.$inferSelect;
export type NewNotificationPreference = typeof notificationPreferences.$inferInsert;
export type PushToken = typeof pushTokens.$inferSelect;
export type NewPushToken = typeof pushTokens.$inferInsert;

// ----------------------------------------------------------------------------
// Client crash reporting (docs/crash-reporting.md). One row per incident,
// upserted by the (unauthenticated, disabled-by-default) ingest route on the
// dedupe key below.
//
// Dedupe key is (app, appVersion, fingerprint) — NOT (app, fingerprint).
// Without appVersion, a crash fixed in one release and reintroduced in a
// later one would look like one continuous incident instead of a fresh
// regression. See PLAN.md B0/R2 and the migration comment in
// 0018_crash_reports.sql.
//
// Two samples, not one mutable slot: `first*` is written on insert and never
// updated; `last*` is refreshed on every accepted report for the same key
// (guarded so an older report can never clobber a newer one — see the
// ingest route, a later task). errorName/errorMessage live on both samples
// because the fingerprint normalizes digit runs, so one incident can
// legitimately carry different messages across occurrences.
//
// `first_seen_at`/`last_seen_at` mirror the client's (untrusted) occurredAt
// clock and are informational only. `first_reported_at`/`last_reported_at`
// are the server's receipt clock and are authoritative for ordering
// (crash_reports_list_idx: last_reported_at DESC, id DESC) and retention
// (crash_reports_last_reported_at_idx) — a queued crash from yesterday can
// be *received* after today's live one, so receipt order and occurrence
// order are not the same thing.
//
// report_count counts *stored* reports, not raw occurrences: the client
// already collapses repeated queued crashes with the same composite key
// before sending.
//
// No tenantId column: the payload deliberately carries none. Do not add one
// "for consistency" — it would always be null.
export const crashReportAppEnum = pgEnum('crash_report_app', [
  'pos-web',
  'kds-web',
  'admin-web',
  // The database enum still has the retired central web app's label (Postgres cannot drop an
  // enum value without rewriting crash_reports, whose rows are kept for Centralni admin's
  // phase-3 viewer). Leaving it out here means ingest no longer accepts it.
  'owner-mobile',
]);

export const crashReports = pgTable(
  'crash_reports',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    app: crashReportAppEnum('app').notNull(),
    appVersion: varchar('app_version', { length: 50 }).notNull(),
    fingerprint: varchar('fingerprint', { length: 8 }).notNull(),
    reportCount: integer('report_count').notNull().default(1),

    // First-received sample — immutable after insert.
    firstErrorName: varchar('first_error_name', { length: 200 }).notNull(),
    firstErrorMessage: text('first_error_message').notNull(),
    firstStack: text('first_stack'),
    firstComponentStack: text('first_component_stack'),
    firstRoute: varchar('first_route', { length: 500 }).notNull(),
    firstUserAgent: varchar('first_user_agent', { length: 256 }),
    firstViewport: jsonb('first_viewport'),
    firstOnline: boolean('first_online'),
    firstOccurredAt: timestamp('first_occurred_at', { withTimezone: true }).notNull(),

    // Latest-received sample — refreshed on conflict.
    lastErrorName: varchar('last_error_name', { length: 200 }).notNull(),
    lastErrorMessage: text('last_error_message').notNull(),
    lastStack: text('last_stack'),
    lastComponentStack: text('last_component_stack'),
    lastRoute: varchar('last_route', { length: 500 }).notNull(),
    lastUserAgent: varchar('last_user_agent', { length: 256 }),
    lastViewport: jsonb('last_viewport'),
    lastOnline: boolean('last_online'),
    lastOccurredAt: timestamp('last_occurred_at', { withTimezone: true }).notNull(),

    // Client clock (untrusted, informational only).
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
    // Server receipt clock (authoritative for ordering and retention).
    firstReportedAt: timestamp('first_reported_at', { withTimezone: true }).notNull().defaultNow(),
    lastReportedAt: timestamp('last_reported_at', { withTimezone: true }).notNull().defaultNow(),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    // The B0 dedupe key — the ingest route's ON CONFLICT target.
    dedupeIdx: uniqueIndex('crash_reports_dedupe_idx').on(
      table.app,
      table.appVersion,
      table.fingerprint
    ),
    // Default read-route ordering: receipt clock, `id` as a deterministic
    // tie-breaker for stable keyset pagination against concurrent inserts.
    listIdx: index('crash_reports_list_idx').on(table.lastReportedAt.desc(), table.id.desc()),
    // Separate leading-column index for the retention job's batched
    // `WHERE last_reported_at < :cutoff` pruning scan.
    lastReportedAtIdx: index('crash_reports_last_reported_at_idx').on(table.lastReportedAt),
  })
);

export type CrashReport = typeof crashReports.$inferSelect;
export type NewCrashReport = typeof crashReports.$inferInsert;

export const schema = {
  tenants,
  legalEntities,
  locations,
  areas,
  tables,
  auditLogs,
  roles,
  permissions,
  employees,
  employeeRoles,
  rolePermissions,
  taxProfiles,
  categories,
  products,
  productVariants,
  modifierGroups,
  modifiers,
  productModifierGroups,
  priceLists,
  priceListItems,
  orders,
  orderItems,
  orderItemModifiers,
  orderStatusHistory,
  paymentMethods,
  payments,
  paymentAllocations,
  cashSessions,
  cashMovements,
  discounts,
  tenantStatusEnum,
  legalEntityTypeEnum,
  locationTypeEnum,
  areaTypeEnum,
  tableStatusEnum,
  actorTypeEnum,
  taxRateTypeEnum,
  productStatusEnum,
  priceListScopeEnum,
  orderStatusEnum,
  orderTypeEnum,
  orderItemStatusEnum,
  paymentMethodTypeEnum,
  paymentStatusEnum,
  cashSessionStatusEnum,
  cashMovementTypeEnum,
  auditLogRelations,
  roleRelations,
  permissionRelations,
  employeeRelations,
  employeeRoleRelations,
  rolePermissionRelations,
  tenantRelations,
  legalEntityRelations,
  locationRelations,
  areaRelations,
  tableRelations,
  taxProfileRelations,
  categoryRelations,
  productRelations,
  productVariantRelations,
  modifierGroupRelations,
  modifierRelations,
  productModifierGroupRelations,
  priceListRelations,
  priceListItemRelations,
  orderRelations,
  orderItemRelations,
  orderItemModifierRelations,
  orderStatusHistoryRelations,
  paymentMethodRelations,
  paymentRelations,
  paymentAllocationRelations,
  cashSessionRelations,
  cashMovementRelations,
  discountRelations,
  kitchenStations,
  kitchenStationRelations,
  productionTicketStatusEnum,
  productionTicketItemStatusEnum,
  productionTickets,
  productionTicketItems,
  productionTicketRelations,
  productionTicketItemRelations,
  unitsOfMeasure,
  warehouses,
  suppliers,
  inventoryProducts,
  inventoryLevels,
  inventoryMovements,
  purchaseOrders,
  purchaseOrderLines,
  stockReceipts,
  stockReceiptLines,
  stockCounts,
  stockCountLines,
  productIngredients,
  unitTypeEnum,
  warehouseTypeEnum,
  inventoryMovementTypeEnum,
  purchaseOrderStatusEnum,
  stockReceiptStatusEnum,
  stockCountStatusEnum,
  unitOfMeasureRelations,
  warehouseRelations,
  supplierRelations,
  inventoryProductRelations,
  inventoryLevelRelations,
  inventoryMovementRelations,
  purchaseOrderRelations,
  purchaseOrderLineRelations,
  stockReceiptRelations,
  stockReceiptLineRelations,
  stockCountRelations,
  stockCountLineRelations,
  productIngredientRelations,
  idempotencyKeys,
  syncInboxEvents,
  devices,
  devicePairingCodes,
  deviceTypeEnum,
  deviceStatusEnum,
  deviceUpdateChannelEnum,
  deviceUpdateChannelVersions,
  deviceRelations,
  devicePairingCodeRelations,
  tenantModuleSettings,
  locationModuleSettings,
  moduleSettingActorTypeEnum,
  tenantModuleSettingRelations,
  locationModuleSettingRelations,
  notificationSeverityEnum,
  notificationEventStatusEnum,
  notificationChannelEnum,
  notificationDeliveryStatusEnum,
  pushPlatformEnum,
  notificationRules,
  notificationEvents,
  notificationDeliveries,
  notificationPreferences,
  pushTokens,
  notificationWebhookEndpoints,
  notificationRuleRelations,
  notificationEventRelations,
  notificationDeliveryRelations,
  notificationPreferenceRelations,
  pushTokenRelations,
  crashReportAppEnum,
  crashReports,
  shiftRosterStatusEnum,
  shiftStatusEnum,
  shiftRosterEntries,
  shifts,
  shiftRosterEntryRelations,
  shiftRelations,
};

export type Schema = typeof schema;

// Guest requests from the QR menu (migration 0031). `type`/`status` are text + CHECK in SQL,
// narrowed here with $type so the service cannot write a value the CHECK would reject.
export const guestRequests = pgTable(
  'guest_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'cascade' }),
    tableId: uuid('table_id')
      .notNull()
      .references(() => tables.id, { onDelete: 'cascade' }),
    type: text('type').$type<'call_waiter' | 'request_bill'>().notNull(),
    status: text('status').$type<'open' | 'acknowledged' | 'closed'>().notNull().default('open'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
    acknowledgedBy: uuid('acknowledged_by').references(() => employees.id, {
      onDelete: 'set null',
    }),
    // Migration 0065 (call-waiter v2, dark behind CALL_WAITER_V2_ENABLED).
    closedAt: timestamp('closed_at', { withTimezone: true }),
    closedReason: text('closed_reason').$type<'done' | 'bill_paid' | 'expired'>(),
    escalatedAt: timestamp('escalated_at', { withTimezone: true }),
  },
  (table) => ({
    openUniqueIdx: uniqueIndex('guest_requests_open_unique_idx')
      .on(table.tenantId, table.tableId, table.type)
      .where(sql`${table.status} = 'open'`),
    locationStatusIdx: index('guest_requests_location_status_idx').on(
      table.tenantId,
      table.locationId,
      table.status,
      table.createdAt
    ),
    tableCreatedIdx: index('guest_requests_table_created_idx').on(
      table.tenantId,
      table.tableId,
      table.createdAt
    ),
  })
);

// Migration 0037. How far this installation has read its parent's change feed
// (one row per product). Advanced only after the row it points at was handled.
export const parentFeedCursor = pgTable('parent_feed_cursor', {
  product: text('product').primaryKey(),
  since: bigint('since', { mode: 'number' }).notNull(),
  // The row that keeps failing permanently, and how many times in a row (5 = skipped).
  stuckSeq: bigint('stuck_seq', { mode: 'number' }),
  stuckAttempts: integer('stuck_attempts').notNull().default(0),
  lastError: text('last_error'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// Migration 0037. Feed rows given up on after repeated permanent failure; kept for follow-up.
export const parentFeedSkipped = pgTable('parent_feed_skipped', {
  seq: bigint('seq', { mode: 'number' }).primaryKey(),
  clientId: uuid('client_id'),
  subscriptionId: uuid('subscription_id'),
  kind: text('kind'),
  code: text('code'),
  message: text('message'),
  skippedAt: timestamp('skipped_at', { withTimezone: true }).notNull().defaultNow(),
});

// Migration 0037. Last licence verdict the parent gave for a restaurant. A row
// is written at provisioning (status NULL = never checked, which readers must
// treat as locked) and refreshed by checks; an unreachable parent never edits it.
export const tenantLicenceState = pgTable('tenant_licence_state', {
  tenantId: uuid('tenant_id')
    .primaryKey()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  subscriptionId: uuid('subscription_id').notNull(),
  status: text('status'),
  subscriptionStatus: text('subscription_status'),
  modules: jsonb('modules').notNull().default([]),
  limits: jsonb('limits').notNull().default({}),
  currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),
  graceUntil: timestamp('grace_until', { withTimezone: true }),
  checkedAt: timestamp('checked_at', { withTimezone: true }),
  // 0069: server time the cloud first saw this licence locked; NULL while not locked.
  blockedSince: timestamp('blocked_since', { withTimezone: true }),
});

// First-run wizard progress (migration 0039). "Pending" is the absence of a row; the primary key
// is the claim that makes every step idempotent. See the migration for the full rationale.
export const onboardingSteps = pgTable(
  'onboarding_steps',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    stepKey: varchar('step_key', { length: 40 }).notNull(),
    status: varchar('status', { length: 10 }).notNull(),
    resultRef: varchar('result_ref', { length: 100 }),
    completedAt: timestamp('completed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: 'onboarding_steps_pk', columns: [table.tenantId, table.stepKey] }),
    check('onboarding_steps_status_check', sql`${table.status} IN ('done', 'skipped')`),
  ]
);

// Cloud read model of the fiscal documents a Site Gateway issued (migration 0051). The gateway
// owns the document; this is only what an owner report needs. No invoice image/QR/signature.
export const fiscalDocuments = pgTable(
  'fiscal_documents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id),
    // The gateway's fiscal_documents.id (= the PFR RequestId). With tenantId it is the idempotency key.
    gatewayDocumentId: varchar('gateway_document_id', { length: 64 }).notNull(),
    // No FK: an offline order may sync after its fiscal document.
    orderId: uuid('order_id'),
    // The gateway's own key for the order: 'advance:<id>' for an Advance (which shares the real
    // order_id with the order's Normal Sale but must not collide with it), else the order id.
    orderKey: varchar('order_key', { length: 100 }),
    // Who issued a Refund/Copy (the gateway's signed employee assertion); null for a sale.
    // No FK: informational, and the employee may be deactivated or removed later.
    employeeId: uuid('employee_id'),
    // Who approved a Refund with a supervisor PIN (the gateway's verified approval token); null when
    // none was needed. No FK, for the same reason as employeeId.
    approvedByEmployeeId: uuid('approved_by_employee_id'),
    invoiceType: varchar('invoice_type', { length: 16 }).notNull(),
    transactionType: varchar('transaction_type', { length: 8 }).notNull(),
    status: varchar('status', { length: 20 }).notNull(),
    totalAmountMinor: integer('total_amount_minor').notNull(),
    invoiceNumber: varchar('invoice_number', { length: 100 }),
    referentDocumentNumber: varchar('referent_document_number', { length: 100 }),
    sdcDateTime: timestamp('sdc_date_time', { withTimezone: true }),
    verificationUrl: text('verification_url'),
    taxItems: jsonb('tax_items'),
    payments: jsonb('payments'),
    cashier: varchar('cashier', { length: 100 }),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    lastError: text('last_error'),
  },
  (table) => [
    uniqueIndex('fiscal_documents_tenant_gateway_doc_idx').on(
      table.tenantId,
      table.gatewayDocumentId
    ),
    index('fiscal_documents_tenant_location_issued_idx').on(
      table.tenantId,
      table.locationId,
      sql`${table.issuedAt} DESC`
    ),
    index('fiscal_documents_tenant_invoice_number_idx')
      .on(table.tenantId, table.invoiceNumber)
      .where(sql`${table.invoiceNumber} IS NOT NULL`),
    index('fiscal_documents_tenant_order_idx')
      .on(table.tenantId, table.orderId)
      .where(sql`${table.orderId} IS NOT NULL`),
    check(
      'fiscal_documents_invoice_type_chk',
      sql`${table.invoiceType} IN ('Normal', 'Copy', 'Advance', 'Training', 'Proforma')`
    ),
    check(
      'fiscal_documents_transaction_type_chk',
      sql`${table.transactionType} IN ('Sale', 'Refund')`
    ),
    check('fiscal_documents_status_chk', sql`${table.status} IN ('succeeded', 'failed_terminal')`),
    check('fiscal_documents_total_chk', sql`${table.totalAmountMinor} >= 0`),
    check(
      'fiscal_documents_succeeded_number_chk',
      sql`${table.status} <> 'succeeded' OR ${table.invoiceNumber} IS NOT NULL`
    ),
  ]
);

// Per-location fiscal settings the cloud owns and a site gateway pulls (migration 0056). Today:
// the storno amount above which the gateway demands a supervisor PIN. `version` counts every
// admin write; the gateway acknowledges the version it stored (`appliedVersion`), so the admin
// UI can say whether the till already enforces the number it shows. No row means threshold 0.
export const fiscalLocationSettings = pgTable(
  'fiscal_location_settings',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'cascade' }),
    stornoApprovalThresholdMinor: integer('storno_approval_threshold_minor').notNull().default(0),
    version: integer('version').notNull().default(0),
    // No FK: informational, and the employee may be deactivated or removed later.
    updatedBy: uuid('updated_by'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    appliedVersion: integer('applied_version'),
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    // The threshold of applied_version, copied in the same UPDATE that records the acknowledgement
    // (migration 0060). Null until one is acknowledged.
    appliedThresholdMinor: integer('applied_threshold_minor'),
    // Set once by the first real fiscal receipt of the location and never cleared (migration 0069).
    fiscalTrainingClosedAt: timestamp('fiscal_training_closed_at', { withTimezone: true }),
    fiscalTrainingFirstDocumentId: varchar('fiscal_training_first_document_id', { length: 100 }),
  },
  (table) => [
    primaryKey({
      name: 'fiscal_location_settings_pk',
      columns: [table.tenantId, table.locationId],
    }),
    check(
      'fiscal_location_settings_threshold_chk',
      sql`${table.stornoApprovalThresholdMinor} BETWEEN 0 AND 2147483647`
    ),
    check('fiscal_location_settings_version_chk', sql`${table.version} >= 0`),
    check(
      'fiscal_location_settings_applied_chk',
      sql`${table.appliedVersion} IS NULL OR (${table.appliedVersion} >= 1 AND ${table.appliedVersion} <= ${table.version})`
    ),
    check(
      'fiscal_location_settings_applied_threshold_chk',
      sql`${table.appliedThresholdMinor} IS NULL OR ${table.appliedThresholdMinor} BETWEEN 0 AND 2147483647`
    ),
  ]
);
