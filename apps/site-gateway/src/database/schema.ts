// Drizzle ORM schema (optional - for type-safe queries)
// Currently using raw SQL schema.sql for simplicity

import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core';

export const outbox = sqliteTable('outbox', {
  id: text('id').primaryKey(),
  aggregateType: text('aggregate_type').notNull(),
  aggregateId: text('aggregate_id').notNull(),
  eventType: text('event_type').notNull(),
  payload: text('payload').notNull(),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  processedAt: text('processed_at'),
  retryCount: integer('retry_count').notNull().default(0),
  lastError: text('last_error')
});

export const inbox = sqliteTable('inbox', {
  id: text('id').primaryKey(),
  messageType: text('message_type').notNull(),
  source: text('source').notNull(),
  payload: text('payload').notNull(),
  receivedAt: text('received_at').notNull().$defaultFn(() => new Date().toISOString()),
  processedAt: text('processed_at')
});

export const device = sqliteTable('device', {
  id: text('id').primaryKey(),
  siteId: text('site_id').notNull(),
  name: text('name'),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString())
});

export const localConfig = sqliteTable('local_config', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: text('updated_at').notNull().$defaultFn(() => new Date().toISOString())
});

export const schemaVersion = sqliteTable('schema_version', {
  version: integer('version').primaryKey(),
  appliedAt: text('applied_at').notNull().$defaultFn(() => new Date().toISOString())
});

export const entitlementCache = sqliteTable('entitlement_cache', {
  tenantId: text('tenant_id').notNull(),
  snapshotHash: text('snapshot_hash').notNull(),
  payload: text('payload').notNull(),
  signature: text('signature').notNull(),
  issuerKeyId: text('issuer_key_id').notNull(),
  issuedAt: text('issued_at').notNull(),
  expiresAt: text('expires_at').notNull(),
  revokedAt: text('revoked_at'),
  fetchedAt: text('fetched_at').notNull().$defaultFn(() => new Date().toISOString()),
  lastRefreshError: text('last_refresh_error'),
  // Composite PK (tenant_id, snapshot_hash) is enforced in schema.sql
});
