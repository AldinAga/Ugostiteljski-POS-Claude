-- Site Gateway Database Schema
-- Version: 5 (adds fiscal_profiles / fiscal_documents / fiscal_attempts for local-first
-- fiscalization — see migrate.ts for the v3->v4 ALTER TABLE steps that add columns to the
-- pre-existing outbox/inbox tables; CREATE TABLE IF NOT EXISTS below only benefits fresh
-- databases.)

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
  last_attempt_at TEXT,
  -- v14: responses the cloud refused on the event's merits (4xx other than the retryable
  -- ones), counted apart from retry_count so a long WAN outage never uses up this budget.
  rejection_count INTEGER NOT NULL DEFAULT 0,
  -- v14: set once rejection_count reaches the budget (or the stored payload is unreadable).
  -- A dead-lettered row is never sent again until an operator requeues it; it is still
  -- undelivered (processed_at stays NULL) and never deleted.
  dead_lettered_at TEXT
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

-- Device identity (POS/KDS terminals paired to this gateway).
--
-- This table is the Gateway's INBOUND authentication authority (schema v11). Every device row
-- carries the SHA-256 digest of the plaintext credential handed to the terminal exactly once at
-- pairing-code redemption -- the same scheme cloud-api uses for `devices.credential_hash`
-- (see apps/cloud-api/src/modules/sync/sync-device-auth.guard.ts). The plaintext is never
-- stored and never logged.
--
-- `tenant_id` is the ONLY source of tenant identity for a request. Route handlers read it from
-- the authenticated device row, never from the request body (see core/device-auth.ts) --
-- docs/architecture/deployment-topology.md §5.1 "LAN nije trusted".
CREATE TABLE IF NOT EXISTS device (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  name TEXT,
  -- SHA-256 hex digest of the plaintext credential. NULL only for rows paired before v11;
  -- those cannot authenticate at all and must be re-paired (see migrate.ts v10 -> v11).
  credential_hash TEXT,
  tenant_id TEXT,
  location_id TEXT,
  status TEXT NOT NULL DEFAULT 'active', -- 'active' | 'revoked'
  revoked_at TEXT,
  -- v18: what a terminal is and where it came from. 'pos' | 'kds' (NULL for rows paired before v18).
  device_type TEXT,
  -- 'local' = minted by this gateway's own pairing code; 'cloud' = claimed at the cloud (its id IS
  -- the cloud's device id). Old rows are 'local': that is what they were.
  origin TEXT NOT NULL DEFAULT 'local',
  -- The id the CLOUD knows this terminal by. The cloud proxy forwards this, never the local id;
  -- NULL means the cloud does not know the terminal, and the proxy refuses it.
  cloud_device_id TEXT,
  last_seen_at TEXT,
  app_version TEXT,
  -- v19: SHA-256 of the cloud locator token handed to the terminal at redeem. When the gateway's
  -- address changes, the terminal's new origin has no stored credential; it proves it is this
  -- terminal with the token (POST /api/pairing/adopt) and gets a fresh credential. NULL for
  -- offline-paired (6-digit) terminals, which never received a token and cannot adopt.
  locator_hash TEXT,
  -- v19: the station the cloud code named, so an adopted kitchen screen opens on it again.
  kitchen_station_id TEXT,
  -- v22: the employee (from the verified employee assertion) who approved this terminal on a till
  -- while the cloud was unreachable. The heartbeat carries it to the cloud's audit log, so an
  -- offline approval names its approver like any other. NULL for cloud-approved terminals (the
  -- cloud audited those itself) and for rows minted before v22.
  approved_by_employee_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_device_site ON device(site_id);
CREATE INDEX IF NOT EXISTS idx_device_status ON device(status);
CREATE INDEX IF NOT EXISTS idx_device_locator_hash ON device(locator_hash);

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

-- This gateway as an on-prem installation of Centralni admin (licensing/licence-store.ts).
-- One row. The envelope and key set are self-authenticating (verified offline with
-- @platform/licensing on every evaluation), so they are not secret; the installation's private
-- key is NOT here but in DATA_DIR/installation-key.json (0600), which keeps it out of snapshots.
-- memory is the SDK's VerifierMemory (highest revision, max issued_at, last server time).
-- key_chain holds the signed key sets accepted after the pinned root; it is replayed from the
-- root at every start, so a key_set edited in the database is not trusted as is.
CREATE TABLE IF NOT EXISTS installation_licence (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  installation_id TEXT,
  envelope TEXT,
  key_set TEXT,
  key_chain TEXT,
  memory TEXT,
  revoked_at TEXT,
  activation_error TEXT,
  last_refresh_at TEXT,
  last_refresh_error TEXT,
  last_contact_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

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

-- Fiscalization (Phase 5). Local-first: the PFR/ESIR security element lives at the
-- restaurant's location, so fiscal issuance happens here in the Gateway, not in cloud-api
-- (see docs/architecture/local-cloud-ownership.md). Results are reported to cloud-api via
-- the existing outbox sync mechanism as `fiscal.document.created` events.

-- One row per configured fiscal provider/device at this location. `provider` selects the
-- FiscalizationProvider implementation ('mock' for dev/test, 'http' for a real PFR/ESIR
-- agent). api_key is stored as given by the provider/tax admin for that device.
CREATE TABLE IF NOT EXISTS fiscal_profiles (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT '',
  location_id TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT 'mock', -- 'mock' | 'http'
  base_url TEXT,
  -- Reference to the real secret (env var NAME), never the raw secret value itself --
  -- Phase 5 spec §49-51 "Bez raw secret vrednosti u business bazi". Resolved at call time
  -- via process.env[api_key_ref] by HttpFiscalizationProvider's caller.
  api_key_ref TEXT,
  pfr_type TEXT NOT NULL DEFAULT 'LPFR', -- 'LPFR' | 'VPFR'
  business_name TEXT,
  tin TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  -- 'required' | 'optional' | 'disabled' -- Phase 5 spec §6/16/86/113/147-148.
  -- FAIL-CLOSED DEFAULT (schema v11): an UNCONFIGURED location must block checkout on a
  -- terminal fiscal failure, not complete the sale with no fiscal receipt. The previous
  -- 'optional' default meant every location that never explicitly opted in silently sold
  -- without fiscalizing -- a legal, not a cosmetic, defect. Opting down to
  -- 'optional'/'disabled' is now an explicit, authenticated write.
  fiscal_compliance_mode TEXT NOT NULL DEFAULT 'required',
  -- v26: a storno (Refund) of MORE than this many minor units needs a supervisor's approval token.
  -- Default 0 = every storno needs one, until the owner raises it. Per location (one profile each).
  storno_approval_threshold_minor INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_fiscal_profiles_location ON fiscal_profiles(location_id);

-- One fiscal invoice per (order, transaction_type). `id` doubles as the 32-hex-char PFR
-- RequestId (see FiscalizationService) so a retry after a timeout always reuses the same
-- RequestId instead of ever risking a second real fiscal invoice for the same sale.
CREATE TABLE IF NOT EXISTS fiscal_documents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT '',
  location_id TEXT NOT NULL DEFAULT '',
  order_id TEXT NOT NULL,
  invoice_type TEXT NOT NULL, -- Normal | Copy | Advance | Training | Proforma
  transaction_type TEXT NOT NULL, -- Sale | Refund
  total_amount_minor INTEGER NOT NULL,
  invoice_number TEXT, -- canonical PFR invoice number once issued
  verification_url TEXT,
  qr_code_base64 TEXT,
  signature TEXT,
  tax_items TEXT, -- JSON: [{label, categoryName, rate, amount}]
  invoice_image_base64 TEXT, -- the only content legally printable as the receipt
  sdc_date_time TEXT,
  referent_document_number TEXT, -- set for Copy/Refund, points at the original invoice_number
  status TEXT NOT NULL DEFAULT 'pending', -- pending | succeeded | failed_retryable | failed_terminal
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at TEXT,
  -- JSON snapshot of the caller's IssueInput (items / payments / cashier / referentDocumentDT).
  -- Persisted, not just held in memory, so a retry picked up by tick() AFTER a process restart
  -- can rebuild a faithful PFR request instead of fabricating one. Submitting a fabricated
  -- item breakdown or payment type to the tax authority is not an acceptable fallback.
  request_payload TEXT,
  -- v23: who performed a storno/copy at the till (verified employee assertion; the raw assertion
  -- is kept so the cloud can verify it again, like voids). NULL for sales and older rows.
  employee_id TEXT,
  employee_assertion TEXT,
  -- v26: who approved a storno with a supervisor PIN (verified approval token; the raw token is kept
  -- so the cloud can verify it again). NULL when no approval was needed and for older rows.
  approved_by_employee_id TEXT,
  approval_assertion TEXT,
  -- v25: JSON [{paymentType, amountMinor}], the tender the document was issued with (a storno and
  -- a copy inherit the original's). NULL = unknown (rows older than v25 are NOT backfilled from
  -- request_payload: the till treats NULL as "do not assume cash").
  payments TEXT,
  -- v28 (B3 skeleton): which per-guest receipt of a split bill this is, 1-based; 0 = the ordinary
  -- single receipt of the order, which is every row that exists today. Nothing writes a non-zero
  -- value yet: issuing split receipts waits for the accountant (draft B3, question 6).
  split_index INTEGER NOT NULL DEFAULT 0,
  -- v35: 'fiscal' (a real receipt) | 'training' (marked test document, never sent to a real PFR).
  -- Existing rows are 'fiscal'. A non-fiscal close has no document at all, so it is not here.
  receipt_kind TEXT NOT NULL DEFAULT 'fiscal',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_fiscal_documents_status ON fiscal_documents(status);
CREATE INDEX IF NOT EXISTS idx_fiscal_documents_order ON fiscal_documents(order_id);
-- v24: the till's recent-documents read (newest first per tenant + location) stays an index range scan.
CREATE INDEX IF NOT EXISTS idx_fiscal_documents_scope_created ON fiscal_documents(tenant_id, location_id, created_at);
CREATE INDEX IF NOT EXISTS idx_fiscal_documents_next_attempt ON fiscal_documents(next_attempt_at);

-- Idempotent original issuance per (order, transaction_type): a retried request for the
-- same sale must reuse the existing document instead of issuing a second fiscal invoice.
-- Copy is an explicit, separately-audited re-issue (mirrors print_jobs.is_reprint) and is
-- exempt from this constraint.
-- v36: per receipt_kind, so a training document and the real receipt of one bill can both exist.
CREATE UNIQUE INDEX IF NOT EXISTS idx_fiscal_documents_original_unique
  ON fiscal_documents(tenant_id, location_id, order_id, transaction_type, split_index, receipt_kind)
  WHERE invoice_type != 'Copy'
    AND NOT (transaction_type = 'Refund' AND status = 'failed_terminal');

-- Full audit trail of every attempt made against the PFR API for a fiscal document,
-- including failed ones -- required because fiscal issuance is a legal act and every
-- attempt (not just the winning one) must remain inspectable.
CREATE TABLE IF NOT EXISTS fiscal_attempts (
  id TEXT PRIMARY KEY,
  fiscal_document_id TEXT NOT NULL,
  attempt_count INTEGER NOT NULL,
  request_payload TEXT NOT NULL, -- JSON sent to the provider (the invoiceRequest body)
  http_status INTEGER,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
  -- fiscal_document_id intentionally has no FK: an attempt row must remain a valid audit
  -- record even if its parent document is later purged by a data-retention job.
);

CREATE INDEX IF NOT EXISTS idx_fiscal_attempts_document ON fiscal_attempts(fiscal_document_id);

-- A person put a given-up (failed_terminal) receipt back in the send queue: who did it, who
-- approved it, and what it had failed with. Written in the same transaction as the status change,
-- so there is no resend without its record. Local on purpose: the cloud's event list is fixed and
-- does not know this event yet. No FK, like fiscal_attempts: it must outlive a purged document.
CREATE TABLE IF NOT EXISTS fiscal_resends (
  id TEXT PRIMARY KEY,
  fiscal_document_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  resent_by_employee_id TEXT NOT NULL,
  approved_by_employee_id TEXT NOT NULL,
  approval_assertion TEXT NOT NULL,
  previous_attempt_count INTEGER NOT NULL,
  previous_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_fiscal_resends_document ON fiscal_resends(fiscal_document_id);

-- v34: who changed a location's fiscal profile, when, and what it was before and after. The log line
-- the route writes is not a record (logs rotate); this is, written in the same transaction as the
-- change. `source` is 'till' (a manager's signed assertion, employee_id set) or 'cloud' (the owner's
-- storno threshold pulled from Centralni admin, employee_id NULL). before_json / after_json hold only
-- provider, base_url, api_key_ref (a variable NAME, never a key), mode, active and the threshold.
-- No FK, like fiscal_attempts: the record must outlive the profile.
CREATE TABLE IF NOT EXISTS fiscal_profile_changes (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  source TEXT NOT NULL, -- till | cloud
  employee_id TEXT,
  device_id TEXT,
  before_json TEXT, -- NULL when the profile was created
  after_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_fiscal_profile_changes_profile ON fiscal_profile_changes(profile_id);

-- v35: training (test) mode per location. Only the owner turns it on; it can be on only while the
-- location has issued no real fiscal receipt. closed_at is written, once and never cleared, when
-- the first real receipt is seen: from then on training is off for good (409 TRAINING_CLOSED).
CREATE TABLE IF NOT EXISTS fiscal_training_state (
  tenant_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  closed_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (tenant_id, location_id)
);

-- v35: every switch of training mode (who, from which till, before and after). Local only: the
-- cloud sync event list is fixed.
CREATE TABLE IF NOT EXISTS fiscal_training_changes (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  employee_id TEXT,
  device_id TEXT,
  before_enabled INTEGER NOT NULL,
  after_enabled INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- v35: every printed pro-forma (non-fiscal bill preview): who printed it and for how much. A
-- pro-forma followed by a storno of items is a known pattern of abuse, so it is on record.
CREATE TABLE IF NOT EXISTS fiscal_proforma_prints (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  employee_id TEXT,
  device_id TEXT,
  total_minor INTEGER NOT NULL,
  paid_minor INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Local-first order CREATE (Phase 2 offline-POS slice 1 of N; see
-- docs/superpowers/specs/2026-08-18-offline-order-creation.md). Only order creation is
-- local-first as of this slice -- add-item / send-to-kitchen / payment / cash-shifts remain
-- cloud-direct (deliberately deferred, see the design doc).
--
-- `id` is the client-generated UUID (produced by pos-web) -- the durable order identity,
-- reused verbatim as the real cloud-api `orders.id` once this row's outbox event syncs (see
-- cloud-api's SyncService.applyOrderCreatedOffline), so no separate id-mapping table is
-- needed. `local_sequence` is a location+business-day-scoped, gateway-local display number for
-- staff to reference before sync -- it is NOT a real fiscal/order_number (that is issued by
-- cloud-api's OrderService.nextOrderNumber only once synced); the two numbering schemes are
-- deliberately never conflated. Sync status is not stored as a column here (it would need an
-- extra write path from the domain-agnostic OutboxWorker back into this table) -- instead it is
-- derived on read by joining `outbox` on (aggregate_type='order', aggregate_id=id).
CREATE TABLE IF NOT EXISTS local_orders (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  table_id TEXT,
  area_id TEXT,
  employee_id TEXT,
  type TEXT NOT NULL DEFAULT 'dine_in',
  guest_count INTEGER NOT NULL DEFAULT 1,
  currency TEXT NOT NULL DEFAULT 'RSD',
  note TEXT,
  business_date TEXT NOT NULL,
  local_sequence INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  closed_at TEXT, -- set when captured payments reach the item total (v13); closed = no more items/payments
  -- v15: set when the order was opened in the cloud (QR guest) and mirrored here by the till.
  -- Such an order and its adopted items/payments already exist in the cloud, so no outbox event
  -- is ever written for them.
  adopted_at TEXT,
  -- v15: the cloud reported this bill closed/cancelled while it was still open here; it is never
  -- offered for its table again (kept for audit).
  stale_at TEXT,
  -- v35: how the bill was closed through the receipt choice: 'fiscal' | 'training' | 'non_fiscal'.
  -- NULL = still open, or closed before the choice existed. A 'non_fiscal' bill never gets a fiscal
  -- document afterwards (POST /fiscal/invoices refuses it), and the reverse is refused too.
  receipt_kind TEXT
);

CREATE INDEX IF NOT EXISTS idx_local_orders_table ON local_orders(tenant_id, table_id);

CREATE INDEX IF NOT EXISTS idx_local_orders_location_date ON local_orders(location_id, business_date);
CREATE INDEX IF NOT EXISTS idx_local_orders_created ON local_orders(created_at);

-- Local-first order item ADD + SEND-TO-KITCHEN (Phase 2 offline-POS slice 2 of N; see
-- docs/superpowers/specs/2026-08-18-offline-order-creation.md). Mirrors just enough of
-- cloud-api's `order_items` shape to display a local cart and drive the send-to-kitchen
-- pending/sent gate the same way pos-web's cart.ts already does for cloud-direct orders.
--
-- `id` is again a client-generated UUID (produced by pos-web), reused verbatim as the real
-- cloud-api `order_items.id` once synced (see cloud-api's SyncService.applyOrderItemAddedOffline
-- and OrderService.addItem's optional `id`) -- same "no id-mapping table" reasoning as
-- local_orders.id. No FK enforcement (SQLite FKs are opt-in via PRAGMA and better-sqlite3's
-- test doubles don't all enable it) but `local_order_id` is always populated from an existing
-- local_orders row by LocalOrderService.
CREATE TABLE IF NOT EXISTS local_order_items (
  id TEXT PRIMARY KEY,
  local_order_id TEXT NOT NULL REFERENCES local_orders(id),
  product_id TEXT,
  product_name TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  unit_price_minor INTEGER NOT NULL,
  line_total_minor INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | sent | voided (voided rows stay for audit, never in a total)
  kitchen_station TEXT,
  employee_id TEXT,
  modifiers_json TEXT NOT NULL DEFAULT '[]', -- [{modifierId,name,priceDeltaMinor,quantity}] (v12)
  note TEXT,                                 -- kitchen note from the till (v12)
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_local_order_items_order ON local_order_items(local_order_id);
CREATE INDEX IF NOT EXISTS idx_local_order_items_status ON local_order_items(status);

-- Local-first payment CAPTURE (Phase 2 offline-POS slice 3 of N; see
-- docs/superpowers/specs/2026-08-18-offline-order-creation.md "Offline payment capture").
-- Cash and card (v13): a standalone card terminal authorises against its own acquirer
-- independently of this gateway's WAN link, so the gateway only records the outcome the
-- cashier confirms. An order may carry several payments (split bill); `status` 'voided' rows
-- stay for audit but no longer count. Mirrors local_order_items exactly: one client-
-- generated id, reused verbatim as the real cloud-api `payments.id` once synced (see
-- cloud-api's SyncService.applyOrderPaymentRecordedOffline and PaymentService.capturePayment's
-- optional `id`), one transaction writes this row plus an `order.payment_recorded.offline`
-- outbox row -- so a cashier can close a cash sale while WAN is down and the write survives a
-- Gateway restart.
CREATE TABLE IF NOT EXISTS local_payments (
  id TEXT PRIMARY KEY,
  local_order_id TEXT NOT NULL REFERENCES local_orders(id),
  tenant_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  method_type TEXT NOT NULL DEFAULT 'cash', -- cash | card
  amount_minor INTEGER NOT NULL,
  tip_minor INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'RSD',
  reference TEXT,
  employee_id TEXT,
  cash_session_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  status TEXT NOT NULL DEFAULT 'captured', -- captured | voided (v13)
  voided_at TEXT,
  void_reason TEXT,
  -- v15: 1 = captured in the cloud before the till adopted the order (QR guest paid part online).
  -- Mirrored so the fiscal receipt lists every tender and the remainder is right; never synced
  -- (the cloud has it) and never voidable here (it is not this gateway's money to give back).
  adopted INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_local_payments_order ON local_payments(local_order_id);
CREATE INDEX IF NOT EXISTS idx_local_payments_created ON local_payments(created_at);

-- v32: split by item. A payment may be allocated to order items (one payment, many items; one
-- item, many payments when guests share it). The allocations of a payment sum to its amount and
-- an item is never allocated past its line total -- both enforced in recordPayment's transaction.
-- Rows of a voided payment stay for audit and stop counting (joins filter on status = 'captured').
-- Travels to the cloud inside the order.payment_recorded.offline outbox event. New table, so no
-- ALTER step is needed.
CREATE TABLE IF NOT EXISTS local_payment_allocations (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL REFERENCES local_payments(id),
  local_order_id TEXT NOT NULL REFERENCES local_orders(id),
  order_item_id TEXT NOT NULL REFERENCES local_order_items(id),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (payment_id, order_item_id)
);

CREATE INDEX IF NOT EXISTS idx_local_payment_allocations_item ON local_payment_allocations(order_item_id);
CREATE INDEX IF NOT EXISTS idx_local_payment_allocations_order ON local_payment_allocations(local_order_id);
-- v20: a new till or kitchen screen asks this gateway to be approved (instead of typing a code).
-- The owner approves it in the cloud admin; the gateway relays the request up and the outcome
-- back. Only the SHA-256 of the secret the device polls with is stored -- the secret itself and
-- the one-time credential handed out on approval never touch disk (the credential is held in
-- memory only, see components/pairing-requests.ts). New table, so no ALTER step is needed.
CREATE TABLE IF NOT EXISTS pairing_request (
  id TEXT PRIMARY KEY,
  device_type TEXT NOT NULL CHECK (device_type IN ('pos', 'kds')),
  suggested_name TEXT NOT NULL,
  -- 6 digits shown on the device and in the cloud admin, unique among this gateway's pending rows.
  verification_code TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'collected')),
  -- The terminal id the cloud created on approval; set together with status 'approved'.
  terminal_device_id TEXT,
  client_ip TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT,
  -- When the relay worker delivered the request to the cloud; NULL = not yet relayed.
  relayed_at TEXT,
  -- v21: 1 while the cloud still holds as pending a request a till approved locally; the relay
  -- withdraws it there and clears this. On disk so a restart cannot forget it.
  withdraw_owed INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_pairing_request_status ON pairing_request(status, expires_at);

-- v22: a cloud approval this gateway could not apply (its copy of the request expired, a till had
-- approved it under another terminal id, the claim was unusable, the local store failed) or whose
-- credential a restart lost before the device collected it. The relay owes the cloud a
-- "could not apply" report for it, so the cloud revokes the terminal nobody will ever hold. On
-- disk, like withdraw_owed, so a restart keeps owing it; the relay does not idle while one is owed.
-- Keyed by the local request id alone (no FK): a decision may name a request this gateway has no
-- row for at all. New table, so no ALTER step is needed.
CREATE TABLE IF NOT EXISTS pairing_unapplied_owed (
  local_request_id TEXT PRIMARY KEY,
  -- 'not_applied': never stored, decision unacknowledged. 'lost': stored and acknowledged, then
  -- the in-memory credential was lost before collection.
  reason TEXT NOT NULL CHECK (reason IN ('not_applied', 'lost')),
  cloud_device_id TEXT,
  created_at TEXT NOT NULL
);

-- v27: what the cloud last said about this gateway, demo or live. A demo gateway is forced onto
-- the mock fiscal provider and never sent to a real one. The single row is written only from the
-- cloud's provider-mode answer; no row means "not confirmed", which also keeps the real provider
-- away. New table, so no ALTER step is needed.
CREATE TABLE IF NOT EXISTS fiscal_provider_mode (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  is_demo INTEGER NOT NULL CHECK (is_demo IN (0, 1)),
  confirmed_at TEXT NOT NULL
);

-- v29: the gateway's own kitchen state, so a kitchen screen keeps working with the cloud down
-- (docs/superpowers/specs/2026-12-22-gateway-local-kds-plan.md). One row per sent order item.
-- `item_id` is the local_order_items.id, which is also the cloud order_items.id and BoardItem.id.
-- `local_revision` is the ITEM revision: it grows by one on every status change and is what a
-- bump's idempotency key and its guarded UPDATE are based on. `pending_sync` stays 1 until the
-- cloud has acknowledged the change. Status only moves forward (queued < preparing < ready), the
-- CHECK keeps a bad write from storing a status the board cannot show. New tables, so there is no
-- ALTER step in migrate.ts.
CREATE TABLE IF NOT EXISTS local_kds_items (
  tenant_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  local_order_id TEXT NOT NULL,
  station_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'preparing', 'ready', 'cancelled')),
  local_revision INTEGER NOT NULL DEFAULT 1,
  cloud_revision INTEGER,
  pending_sync INTEGER NOT NULL DEFAULT 0 CHECK (pending_sync IN (0, 1)),
  sent_at TEXT NOT NULL, -- ISO UTC from the trusted clock
  started_at TEXT,
  ready_at TEXT,
  cancelled_at TEXT,
  cancelled_by TEXT CHECK (cancelled_by IS NULL OR cancelled_by IN ('local', 'cloud')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_local_kds_items_board ON local_kds_items(tenant_id, location_id, status);
CREATE INDEX IF NOT EXISTS idx_local_kds_items_order ON local_kds_items(tenant_id, local_order_id);

-- v29: one row per accepted local bump: the audit trail, the place the cloud's answer is written
-- to, and the second line of defence for idempotency. The unique index is the business key
-- tenant + device + item + target status + base revision, so the same tap can never produce two
-- events even if the guarded UPDATE in front of it were ever bypassed. `id` is the outbox row id,
-- which is the eventId the cloud dedupes on.
CREATE TABLE IF NOT EXISTS kds_bump_log (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL,
  base_revision INTEGER NOT NULL,
  new_revision INTEGER NOT NULL,
  dedupe_key TEXT NOT NULL,
  employee_id TEXT,
  occurred_at TEXT NOT NULL, -- ISO UTC from the trusted clock
  sync_result TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_kds_bump_log_key
  ON kds_bump_log(tenant_id, device_id, item_id, to_status, base_revision);
CREATE INDEX IF NOT EXISTS idx_kds_bump_log_item ON kds_bump_log(tenant_id, item_id);

-- v30: a copy of the CLOUD kitchen board, written whenever the cloud answers a board request, so a
-- kitchen screen still shows the orders the cloud had (QR guest orders, a till that works through
-- the cloud) after the connection drops. Separate from local_kds_items on purpose: those rows are
-- the gateway's own, carry bumps and outbox events, and must never be overwritten by a cloud copy.
-- The key is tenant + location + station_key, where station_key is the board's `stationId` query
-- exactly as the screen sent it ('' = no filter), so the local board of a screen shows what the
-- cloud board of the SAME screen showed. Rows are replaced as a whole on every good answer, so a
-- row that left the cloud board leaves the mirror. New tables, so there is no ALTER step.
CREATE TABLE IF NOT EXISTS kds_cloud_mirror_state (
  tenant_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  station_key TEXT NOT NULL,
  last_synced_at TEXT NOT NULL, -- ISO UTC of the last good cloud board answer for this key
  PRIMARY KEY (tenant_id, location_id, station_key)
);

CREATE TABLE IF NOT EXISTS kds_cloud_mirror_orders (
  tenant_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  station_key TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_json TEXT NOT NULL, -- allow-listed board fields only (number, type, table, note), no guest data
  PRIMARY KEY (tenant_id, location_id, station_key, order_id)
);

CREATE TABLE IF NOT EXISTS kds_cloud_mirror_items (
  tenant_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  station_key TEXT NOT NULL,
  item_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sent', 'preparing', 'ready')),
  item_json TEXT NOT NULL, -- allow-listed board fields only (name, quantity, note, modifiers)
  sent_at TEXT NOT NULL,
  ready_at TEXT,
  PRIMARY KEY (tenant_id, location_id, station_key, item_id)
);

CREATE INDEX IF NOT EXISTS idx_kds_cloud_mirror_items_item
  ON kds_cloud_mirror_items(tenant_id, location_id, item_id);
CREATE INDEX IF NOT EXISTS idx_kds_cloud_mirror_items_order
  ON kds_cloud_mirror_items(tenant_id, location_id, station_key, order_id);

-- v31: the last good cloud answer to GET /kds/stations, so a kitchen screen can still choose its
-- station when the cloud is unreachable. One row per tenant, location and the query's
-- includeInactive flag ('0' or '1'): the active-only list must never be served for a request that
-- asked for the inactive stations too. The body is the allow-listed station array as JSON, written
-- only from a 200 that parses as an array of stations. New table, so there is no ALTER step.
CREATE TABLE IF NOT EXISTS kds_cloud_mirror_stations (
  tenant_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  include_inactive TEXT NOT NULL CHECK (include_inactive IN ('0', '1')),
  stations_json TEXT NOT NULL,
  last_synced_at TEXT NOT NULL, -- ISO UTC of the last good cloud answer
  PRIMARY KEY (tenant_id, location_id, include_inactive)
);
