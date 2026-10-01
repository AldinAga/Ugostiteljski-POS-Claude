// Drizzle ORM schema (optional - for type-safe queries)
// Currently using raw SQL schema.sql for simplicity

import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core';

export const outbox = sqliteTable('outbox', {
  id: text('id').primaryKey(),
  aggregateType: text('aggregate_type').notNull(),
  aggregateId: text('aggregate_id').notNull(),
  eventType: text('event_type').notNull(),
  payload: text('payload').notNull(),
  createdAt: text('created_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  processedAt: text('processed_at'),
  retryCount: integer('retry_count').notNull().default(0),
  lastError: text('last_error'),
  nextAttemptAt: text('next_attempt_at'),
  lastAttemptAt: text('last_attempt_at'),
  rejectionCount: integer('rejection_count').notNull().default(0),
  deadLetteredAt: text('dead_lettered_at'),
});

export const inbox = sqliteTable('inbox', {
  id: text('id').primaryKey(),
  messageType: text('message_type').notNull(),
  source: text('source').notNull(),
  payload: text('payload').notNull(),
  revision: integer('revision'),
  receivedAt: text('received_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  processedAt: text('processed_at'),
  retryCount: integer('retry_count').notNull().default(0),
  lastError: text('last_error'),
});

export const device = sqliteTable('device', {
  id: text('id').primaryKey(),
  siteId: text('site_id').notNull(),
  name: text('name'),
  createdAt: text('created_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export const localConfig = sqliteTable('local_config', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: text('updated_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export const schemaVersion = sqliteTable('schema_version', {
  version: integer('version').primaryKey(),
  appliedAt: text('applied_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export const printers = sqliteTable('printers', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  locationId: text('location_id').notNull().default(''),
  connectionType: text('connection_type').notNull().default('network'), // 'network' | 'usb' (future)
  connectionTarget: text('connection_target').notNull(),
  paperWidth: integer('paper_width').notNull().default(80),
  isDefault: integer('is_default').notNull().default(0),
  active: integer('active').notNull().default(1),
  createdAt: text('created_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

export const printJobs = sqliteTable('print_jobs', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id').notNull().default(''),
  locationId: text('location_id').notNull().default(''),
  documentType: text('document_type').notNull(),
  documentId: text('document_id').notNull(),
  printerId: text('printer_id').notNull(),
  payload: text('payload').notNull(),
  payloadHash: text('payload_hash').notNull(),
  status: text('status').notNull().default('queued'),
  attemptCount: integer('attempt_count').notNull().default(0),
  createdAt: text('created_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  startedAt: text('started_at'),
  printedAt: text('printed_at'),
  nextAttemptAt: text('next_attempt_at'),
  lastError: text('last_error'),
  isReprint: integer('is_reprint').notNull().default(0),
  requestedBy: text('requested_by'),
  // Partial unique index (tenant_id, location_id, document_type, document_id) WHERE is_reprint = 0
  // is enforced in schema.sql for duplicate-print protection.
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
  fetchedAt: text('fetched_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  lastRefreshError: text('last_refresh_error'),
  // Composite PK (tenant_id, snapshot_hash) is enforced in schema.sql
});
