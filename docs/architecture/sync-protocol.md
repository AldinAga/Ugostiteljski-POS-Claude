# Sync Protocol

**Faza:** 0 — Technical Bootstrap & Architecture
**Status:** Dokumentovano, baseline

---

## 1. Opšti principi

- **Gateway → Cloud**: lokalni outbox → Cloud inbox (deduplication) → ACK
- **Cloud → Gateway**: cloud durable config/event → revision → Gateway inbox → validate → atomic local apply → ACK
- **Idempotentnost** je obavezna za svaki consumer.
- **Ne koristi se `last write wins`** za finansijske transakcije.
- **Finansijska istorija se append-uje, ne prepisuje**.
- **Out-of-order revision se ne primenjuje**.
- **Timestamp nije dovoljan** za revision; koristi se monoton inkrement.

---

## 2. Gateway → Cloud Sync (sekcija 24 Phase 0)

### 2.1 Pattern

```text
local command
↓
SQLite transaction
├── business state
└── local outbox event
↓
sync worker (Gateway)
↓
Cloud API (TLS, per-device credential)
↓
cloud inbox / deduplication
↓
cloud commit (PostgreSQL)
↓
ACK
↓
Gateway markira outbox red kao poslat (last_local_sequence_acked)
```

### 2.2 Local Outbox šema (SQLite)

```sql
CREATE TABLE sync_outbox (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id        TEXT NOT NULL UNIQUE,        -- UUIDv7, stabilan za deduplication
  event_type      TEXT NOT NULL,
  schema_version  INTEGER NOT NULL DEFAULT 1,
  tenant_id       TEXT NOT NULL,
  location_id     TEXT NOT NULL,
  aggregate_id    TEXT NOT NULL,
  occurred_at     TEXT NOT NULL,               -- UTC ISO8601
  correlation_id  TEXT,
  causation_id    TEXT,
  payload         TEXT NOT NULL,               -- JSON
  created_at      TEXT NOT NULL,               -- UTC ISO8601
  sent_at         TEXT,                        -- UTC ISO8601, NULL = neposlato
  acked_at        TEXT,                        -- UTC ISO8601, NULL = ne ACK-ovan
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT
);

CREATE INDEX idx_sync_outbox_pending ON sync_outbox(sent_at) WHERE sent_at IS NULL;
CREATE INDEX idx_sync_outbox_sequence ON sync_outbox(id);
```

### 2.3 Sync Worker (Gateway) — algoritam

```text
LOOP:
  SELECT * FROM sync_outbox WHERE sent_at IS NULL ORDER BY id ASC LIMIT batch_size
  FOR EACH event:
    TRY:
      POST /api/v1/sync/inbox (Cloud API)
        Headers: Authorization: Bearer <device_credential>, Idempotency-Key: <event_id>
        Body: event envelope
      ON 2xx:
        UPDATE sync_outbox SET sent_at = now(), acked_at = now() WHERE id = event.id
        UPDATE sync_state SET last_local_sequence_acked = event.id
      ON 409 Conflict (duplicate):
        UPDATE sync_outbox SET sent_at = now(), acked_at = now() WHERE id = event.id
      ON 4xx/5xx retryable:
        UPDATE sync_outbox SET attempts = attempts + 1, last_error = error
        IF attempts >= max_attempts: ALERT + DEAD LETTER
      ON 4xx non-retryable:
        LOG ERROR + ALERT (ne retry)
    CATCH network_error:
      BACKOFF (exponential, jitter)
      CONTINUE
  SLEEP poll_interval
```

### 2.4 Cloud Inbox / Deduplication (PostgreSQL)

```sql
CREATE TABLE sync_inbox (
  id              BIGSERIAL PRIMARY KEY,
  event_id        TEXT NOT NULL UNIQUE,        -- deduplication key
  event_type      TEXT NOT NULL,
  schema_version  INTEGER NOT NULL,
  tenant_id       TEXT NOT NULL,
  location_id     TEXT NOT NULL,
  aggregate_id    TEXT NOT NULL,
  occurred_at     TIMESTAMPTZ NOT NULL,
  correlation_id  TEXT,
  causation_id    TEXT,
  payload         JSONB NOT NULL,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at    TIMESTAMPTZ,                 -- NULL = neobrađeno
  processor       TEXT,                        -- koji worker je obraadio
  error           TEXT
);

CREATE INDEX idx_sync_inbox_unprocessed ON sync_inbox(processed_at) WHERE processed_at IS NULL;
```

### 2.5 Cloud Inbox Processor

```text
LOOP:
  SELECT * FROM sync_inbox WHERE processed_at IS NULL ORDER BY id ASC LIMIT batch_size
  FOR EACH event:
    TRY:
      BEGIN TRANSACTION
        -- poslovna logika po event_type
        APPLY_EVENT(event)
        -- markiraj obrađeno
        UPDATE sync_inbox SET processed_at = now(), processor = 'worker-x' WHERE id = event.id
      COMMIT
    CATCH error:
      UPDATE sync_inbox SET error = error, attempts = attempts + 1 WHERE id = event.id
      IF retryable: BACKOFF + CONTINUE
      ELSE: ALERT + DEAD LETTER
  SLEEP poll_interval
```

### 2.6 ACK i retry logika

- Gateway šalje sa `Idempotency-Key: event_id`.
- Cloud inbox koristi `event_id` kao UNIQUE ključ za deduplication.
- Ako Gateway ne primi ACK (timeout, crash), sync worker ponovo šalje isti event.
- Cloud inbox vidi `event_id` već obrađeno → vraća 200 OK (idempotentno).
- Gateway markira `acked_at` i `last_local_sequence_acked`.

---

## 3. Cloud → Gateway Sync (sekcija 25 Phase 0)

### 3.1 Pattern

```text
cloud durable config/event
↓
revision (monoton inkrement, ne timestamp)
↓
Gateway inbox
↓
validate (signature, tenant, revision, valid_until)
↓
atomic local apply (SQLite transakcija)
↓
ACK
```

### 3.2 Revision Management (sekcija 26 Phase 0)

Ne koristiti samo timestamp. Čuvati:

```text
last_cloud_revision     -- najnovija revizija primljena od cloud-a
last_local_sequence_acked -- posldnji lokalni outbox sekvencijalni ACK-ovan
```

- Cloud inkrementira `revision` za svaku promenu koja ide ka Gateway-u (entitlement, module policy, device revoke, config, catalog, prices, recipes).
- Gateway prima revizije u redosledu.
- **Out-of-order revision se ne primenjuje**: ako stigne revizija N+2 a N+1 nije primljen → odloži ili zatraži ponovni slanje.
- Kada Gateway primeni reviziju, ažurira `last_cloud_revision = N`.

### 3.3 Cloud Outbox (za Gateway inbox)

```sql
CREATE TABLE cloud_sync_outbox (
  id              BIGSERIAL PRIMARY KEY,
  revision        BIGINT NOT NULL UNIQUE,      -- monoton inkrement
  event_type      TEXT NOT NULL,               -- entitlement_updated, module_policy, device_revoked, config_update, catalog_update
  tenant_id       TEXT NOT NULL,
  location_id     TEXT NOT NULL,               -- NULL = global za tenant
  payload         JSONB NOT NULL,              -- signed entitlement, policy, config delta
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at         TIMESTAMPTZ
);
```

### 3.4 Gateway Inbox (SQLite)

```sql
CREATE TABLE gateway_inbox (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  revision        BIGINT NOT NULL UNIQUE,
  event_type      TEXT NOT NULL,
  tenant_id       TEXT NOT NULL,
  location_id     TEXT,
  payload         TEXT NOT NULL,               -- JSON
  received_at     TEXT NOT NULL,               -- UTC ISO8601
  applied_at      TEXT,                        -- UTC ISO8601, NULL = neprimenjeno
  error           TEXT
);

CREATE INDEX idx_gateway_inbox_pending ON gateway_inbox(applied_at) WHERE applied_at IS NULL;
```

### 3.5 Gateway Inbox Processor

```text
ON receive (HTTP POST /sync/inbox from Cloud):
  VALIDATE:
    - signature (za entitlement)
    - tenant_id matches
    - revision > last_cloud_revision (out-of-order check)
    - valid_until (za entitlement)
    - schema_version supported

  IF validation fails:
    RETURN 4xx (ne ACK, cloud retry)

  BEGIN TRANSACTION (SQLite)
    INSERT INTO gateway_inbox (revision, event_type, tenant_id, location_id, payload, received_at)
    APPLY_PAYLOAD(event_type, payload)  -- atomic local apply
    UPDATE sync_state SET last_cloud_revision = revision
  COMMIT

  RETURN 200 ACK
```

### 3.6 Specifični payload tipovi

| event_type            | payload                                                          | Napomena                                          |
| --------------------- | ---------------------------------------------------------------- | ------------------------------------------------- |
| `entitlement_updated` | Signed entitlement snapshot (vidi `entitlement-architecture.md`) | Kriptografski potpisan, revision unutar payload-a |
| `module_policy`       | `{ module_key, enabled, config }`                                | ModuleAccessResolver policy                       |
| `device_revoked`      | `{ device_id, reason }`                                          | Gateway markira device kao revoked                |
| `config_update`       | `{ config_key, value, revision }`                                | Feature flags, safe config                        |
| `catalog_update`      | `{ products: [...], prices: [...], recipes: [...] }`             | Delta ili full snapshot (po revision)             |
| `price_list_update`   | `{ price_list_id, items: [...] }`                                |                                                   |

---

## 4. Reconnect / Recovery (sekcija 28 Phase 0)

### 4.1 Gateway → Cloud recovery

```text
disconnect
↓
reconnect
↓
GET /api/v1/sync/state?last_acked=<last_local_sequence_acked>
↓
Cloud vraća { next_sequence, has_gaps }
↓
Gateway re-sync od next_sequence
```

### 4.2 Cloud → Gateway recovery

```text
Gateway start / reconnect
↓
GET /api/v1/sync/revisions?since=<last_cloud_revision>
↓
Cloud vraća listu revizija > since (paginated)
↓
Gateway primenjuje u redosledu
```

---

## 5. Conflict Resolution (sekcija 27 Phase 0)

- **Ownership pravila** (ne generički merge):
  - `Order operational state` → Gateway owns
  - `Subscription entitlement` → Central Platform owns
  - `Catalog / Prices / Recipes` → Cloud owns
  - `Device identity` → Cloud owns (registry), Gateway caches
- Dve strane ne smeju menjati isto authoritative polje.
- Idempotentnost rešava duplikate, ne konflikte ownership-a.

---

## 6. Idempotency Keys (sekcija 45 Phase 0)

Obavezno za critical komande:

- payment finalize
- order send
- fiscal request
- refund
- goods receipt
- critical entitlement activation

Server čuva rezultat dovoljno dugo da retry ne napravi duplikat.

---

## 7. Metričina / Observability

- `sync_outbox_depth` — broj neposlanih događaja na Gateway-u
- `sync_inbox_depth` — broj neobrađenih događaja u Cloud-u
- `sync_lag_seconds` — vreme od `occurred_at` do `acked_at`
- `gateway_inbox_pending` — broj neprimenjenih revizija na Gateway-u
- `last_sync_timestamp` — za dashboard "last synced at"

---

## 8. Reference

- `UGOSTITELJSKI_POS_PHASE_0` — sekcije 21, 22, 24, 25, 26, 27, 45, 54–56
- `UGOSTITELJSKI_POS_MASTER_SPEC` — sekcija 18.1
- ADR-0009 (Outbox/Inbox), ADR-0020 (Offline Architecture)
- Povezani dokumenti: `system-context.md`, `local-cloud-ownership.md`, `entitlement-architecture.md`
