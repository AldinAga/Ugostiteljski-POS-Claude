-- Site Gateway Database Schema
-- Version: 2 (adds entitlement_cache, device pairing fields, proper indexes)

-- Outbox table for reliable message delivery
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  processed_at TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS idx_outbox_processed ON outbox(processed_at);
CREATE INDEX IF NOT EXISTS idx_outbox_created ON outbox(created_at);
CREATE INDEX IF NOT EXISTS idx_outbox_aggregate ON outbox(aggregate_type, aggregate_id);

-- Inbox table for deduplication
CREATE TABLE IF NOT EXISTS inbox (
  id TEXT PRIMARY KEY,
  message_type TEXT NOT NULL,
  source TEXT NOT NULL,
  payload TEXT NOT NULL,
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  processed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_inbox_processed ON inbox(processed_at);
CREATE INDEX IF NOT EXISTS idx_inbox_received ON inbox(received_at);

-- Device identity (POS/KDS terminals paired to this gateway)
CREATE TABLE IF NOT EXISTS device (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  name TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_device_site ON device(site_id);

-- Local config storage
CREATE TABLE IF NOT EXISTS local_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Schema version tracking
CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Entitlement snapshot cache (signed by cloud, fetched and verified locally)
-- This is the authoritative local source of truth for hard-lock decisions.
CREATE TABLE IF NOT EXISTS entitlement_cache (
  tenant_id TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  payload TEXT NOT NULL,
  signature TEXT NOT NULL,
  issuer_key_id TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_refresh_error TEXT,
  PRIMARY KEY (tenant_id, snapshot_hash)
);

CREATE INDEX IF NOT EXISTS idx_entitlement_active ON entitlement_cache(tenant_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_entitlement_fetched ON entitlement_cache(fetched_at);