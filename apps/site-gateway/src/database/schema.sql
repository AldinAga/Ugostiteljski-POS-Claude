-- Site Gateway Database Schema
-- Version: 4 (adds outbox delivery backoff/attempt tracking, inbox revision + retry tracking
-- for real transactional-outbox / inbox sync — see migrate.ts for the v3->v4 ALTER TABLE steps
-- that add columns to the pre-existing outbox/inbox tables; CREATE TABLE IF NOT EXISTS below
-- only benefits fresh databases.)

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
  last_error TEXT,
  next_attempt_at TEXT,
  last_attempt_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_outbox_processed ON outbox(processed_at);
CREATE INDEX IF NOT EXISTS idx_outbox_created ON outbox(created_at);
CREATE INDEX IF NOT EXISTS idx_outbox_aggregate ON outbox(aggregate_type, aggregate_id);
CREATE INDEX IF NOT EXISTS idx_outbox_next_attempt ON outbox(next_attempt_at);

-- Inbox table for deduplication. `id` is the stable, cloud-issued event_id and is the
-- PRIMARY KEY, so `INSERT OR IGNORE` at enqueue time is the real dedup boundary (not an
-- in-memory Set, which would not survive a Gateway restart).
CREATE TABLE IF NOT EXISTS inbox (
  id TEXT PRIMARY KEY,
  message_type TEXT NOT NULL,
  source TEXT NOT NULL,
  payload TEXT NOT NULL,
  revision INTEGER,
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  processed_at TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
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

-- Printers registered at this site.
-- This round implements real support only for connection_type = 'network' (raw ESC/POS over TCP,
-- port 9100 is the near-universal thermal-printer standard). connection_type = 'usb' is a documented
-- future extension point (requires native USB driver bindings) and is rejected by the queue worker
-- with a clear failed_terminal error until implemented.
CREATE TABLE IF NOT EXISTS printers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  location_id TEXT NOT NULL DEFAULT '',
  connection_type TEXT NOT NULL DEFAULT 'network', -- 'network' (implemented) | 'usb' (future)
  connection_target TEXT NOT NULL, -- network: "host:port", e.g. "192.168.1.50:9100"
  paper_width INTEGER NOT NULL DEFAULT 80, -- 58 or 80 (mm)
  is_default INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_printers_location ON printers(location_id);
CREATE INDEX IF NOT EXISTS idx_printers_active ON printers(active);

-- Print job queue (local-first; persisted in SQLite so jobs survive Site Gateway restarts).
-- Field list follows Phase 2 spec §54 (PrintJob model), plus `payload` (the pre-rendered
-- ESC/POS byte stream, base64-encoded) and `next_attempt_at` (internal backoff scheduling).
CREATE TABLE IF NOT EXISTS print_jobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT '',
  location_id TEXT NOT NULL DEFAULT '',
  document_type TEXT NOT NULL, -- e.g. 'internal_receipt'
  document_id TEXT NOT NULL,
  printer_id TEXT NOT NULL,
  payload TEXT NOT NULL, -- pre-rendered content, base64-encoded ESC/POS byte stream
  payload_hash TEXT NOT NULL, -- sha256(payload) for integrity/audit
  status TEXT NOT NULL DEFAULT 'queued', -- queued|printing|printed|failed_retryable|failed_terminal
  attempt_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  started_at TEXT,
  printed_at TEXT,
  next_attempt_at TEXT,
  last_error TEXT,
  is_reprint INTEGER NOT NULL DEFAULT 0,
  requested_by TEXT
  -- printer_id intentionally has no FK constraint: a print job must remain
  -- a valid historical record even after its printer is deregistered, and
  -- PrintQueueService.tick() reconciles a missing printer at delivery time
  -- (status -> failed_retryable, last_error = 'PRINTER_NOT_FOUND').
);

CREATE INDEX IF NOT EXISTS idx_print_jobs_status ON print_jobs(status);
CREATE INDEX IF NOT EXISTS idx_print_jobs_document ON print_jobs(document_type, document_id);
CREATE INDEX IF NOT EXISTS idx_print_jobs_created ON print_jobs(created_at);
CREATE INDEX IF NOT EXISTS idx_print_jobs_next_attempt ON print_jobs(next_attempt_at);

-- Duplicate-print protection (Phase 2 spec §55): only one "original" (non-reprint) job may
-- exist per (tenant, location, document). Retries reuse the same logical job row instead of
-- inserting a new one. Reprint is an explicit, separately-audited user action (is_reprint = 1
-- rows are excluded from this constraint on purpose).
CREATE UNIQUE INDEX IF NOT EXISTS idx_print_jobs_original_unique
  ON print_jobs(tenant_id, location_id, document_type, document_id)
  WHERE is_reprint = 0;