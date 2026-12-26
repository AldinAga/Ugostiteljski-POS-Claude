# Local (Gateway) Recovery Procedure

**Status:** Draft, describes a procedure that has been written and reviewed
but not yet rehearsed against a real failed Gateway disk (no physical
restaurant hardware available in the environment this was authored in — see
`docs/runbooks/production-deployment.md` for the project's honesty-first
convention). Do not treat "this document exists" as equivalent to "this has
been rehearsed" — walk it for real (e.g. on a spare machine with a pulled
drive) before relying on it during an actual incident.

**Closes:** `docs/architecture/deployment-topology.md` §7.2 "Lokal
(Gateway)" — specifically "Nakon reinstalacije, sistem povlači cloud
konfiguraciju" and "Nereplikovane lokalne transakcije imaju recovery
proceduru".

---

## 1. What can actually go wrong

A Site Gateway (`apps/site-gateway`) runs at the restaurant location, not in
the cloud (`docs/architecture/deployment-topology.md` §3). It keeps its own
SQLite database (`site-gateway.db`, WAL mode) as the source of truth for
everything that happens while the location may be offline from the cloud —
orders, print jobs, fiscal documents, entitlement cache. If the disk that
database lives on fails (corruption, hardware failure, accidental deletion),
recovery has two very different parts, and **conflating them is the single
biggest way to over-promise recovery to a restaurant owner**:

1. **The application itself** — reinstallable. A fresh Gateway install has
   no local state, re-pairs with the cloud (device credential re-issued via
   the pairing flow, see `apps/site-gateway/src/components/device-pairing.ts`),
   and re-fetches its entitlement snapshot from cloud-api
   (`EntitlementCacheService.refresh()`). This part is **fully automatic** —
   no manual data recovery needed, because none of it is data, it's
   configuration the cloud already has a copy of.

2. **The local data** — NOT automatically recoverable in the general case.
   This is the part that actually matters and where this document has to be
   precise instead of reassuring.

---

## 2. The honest recoverability breakdown

| What                                                                                                                                   | Where it lives                                                                                                                              | Recoverable how                                                                                                                | Automatic?                                                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Device identity / pairing config                                                                                                       | `device-identity.ts`, re-issued by cloud-api at re-pairing                                                                                  | Re-run the pairing flow against cloud-api                                                                                      | Yes — requires a human to physically re-pair the device (scan/enter a new pairing code), but no data is lost by doing so |
| Entitlement / subscription snapshot                                                                                                    | `entitlement-cache.ts`, cached locally but sourced from cloud-api                                                                           | Re-fetched automatically on next successful `entitlementCache.refresh()` after reconnect/re-pair                               | Yes                                                                                                                      |
| **Already-synced business data** (orders/payments/etc. that made it into `cloud-api`'s Postgres via the outbox before the disk failed) | Cloud (Postgres), authoritative copy                                                                                                        | Nothing to recover locally — cloud-api is already the source of truth for this data going forward                              | Yes, because it was never only local                                                                                     |
| **The last local snapshot** (`components/snapshot-worker.ts` output)                                                                   | `SNAPSHOT_DIR` — ideally a _different_ disk/volume than the live DB (operator's deployment choice, not enforced by the worker)              | Restore the newest `.db` file under `SNAPSHOT_DIR` as the new `site-gateway.db`, if that directory itself survived the failure | Only if `SNAPSHOT_DIR` was configured on separate physical storage from the failed disk — see §4 below                   |
| **Outbox rows not yet delivered to the cloud** (`outbox` table, `processed_at IS NULL`) at the moment of failure                       | Local SQLite only, by design (that is the entire point of the outbox pattern — it exists to survive a WAN outage, not a local disk failure) | **NOT automatically recoverable if both the live DB and the most recent local snapshot are lost/unreadable.** See §3.          | **No**                                                                                                                   |
| Anything written _after_ the last successful snapshot but _before_ the failure                                                         | Local SQLite only                                                                                                                           | Same as above — genuinely gone if the disk is gone and there's no newer snapshot                                               | **No**                                                                                                                   |

**The one sentence that matters:** the periodic snapshot (§4) bounds _how
much_ unsynced local data can be lost to "whatever was written since the
last snapshot," it does not make local data loss impossible. If a Gateway's
disk fails between snapshots, and there is no other copy, the transactions
in the outbox that had not yet reached the cloud at that moment are lost —
full stop. This runbook does not claim otherwise, and no operator-facing
material should either.

---

## 3. What "recovery procedure for un-synced local transactions" actually means here

Given §2, "recovery" for the unsynced-outbox risk is really **damage
control and process**, not a magic restore button:

1. **Bound the blast radius with the snapshot worker (§4).** The single
   highest-leverage mitigation already in this codebase: keep
   `SNAPSHOT_DIR` on physically separate storage from the live
   `site-gateway.db` (a second internal drive, a network share, a USB
   drive swapped periodically — whatever the location's hardware
   realistically supports). If the live disk fails but the snapshot volume
   survives, the recoverable gap shrinks from "everything since the
   Gateway was last provisioned" to "everything since the last successful
   snapshot" (default: up to `SNAPSHOT_INTERVAL_MS` = 6h old, see
   `apps/site-gateway/.env.example`).

2. **Shrink the sync lag operationally.** The outbox worker
   (`outbox-worker.ts`) drains continuously whenever the WAN is up
   (default `SYNC_POLL_INTERVAL_MS` = 1s). The realistic window of
   at-risk unsynced data during normal operation is therefore small — the
   real exposure window is a **simultaneous** WAN outage _and_ disk
   failure (the location is offline from the cloud, so the outbox is
   backing up locally, and the disk holding that backlog dies before
   connectivity returns). If a location is known to have unreliable WAN,
   that is the actual risk multiplier to flag to the business, not the
   Gateway software itself.

3. **On a suspected disk failure, in order:**
   1. **Do not write to the failing disk further if at all avoidable** —
      stop the Gateway process (or pull power if the disk is audibly
      failing) to avoid making a partially-readable disk worse.
   2. **Attempt read-only recovery of the live `site-gateway.db` first,
      before touching the snapshot.** Standard filesystem/disk recovery
      tools (`ddrescue`, vendor recovery utilities, etc.) may still be
      able to pull a readable copy off a degrading-but-not-dead drive —
      this is outside this repo's scope, but is strictly the best
      outcome (0 data loss) if it works, so try it before assuming the
      snapshot is the only source.
   3. **If the live DB is unrecoverable, restore from the newest snapshot
      under `SNAPSHOT_DIR`** (see §5) as the new `site-gateway.db`, then
      re-provision/re-pair the Gateway install pointing at that file.
   4. **Reconcile against the cloud.** Once the recovered (or fresh)
      Gateway is back online and syncing, compare against cloud-api's
      Postgres for the affected location/time window (orders, payments,
      fiscal documents around the failure time) to identify the specific
      gap — i.e., which local writes never made it out. This is a manual
      reconciliation step today; there is no automated "diff the outbox
      against the cloud" tool in this repo yet (see §6).
   5. **For fiscal documents specifically**, treat any gap with extra
      care — check `apps/site-gateway/src/components/fiscal/` state and
      the fiscal provider's own records (if the provider keeps
      server-side records of submitted documents) before assuming a
      locally-unsynced fiscal document was never actually fiscalized;
      the provider side may be the actual source of truth for documents
      that reached it but whose local ack never made it back due to the
      same disk failure.
   6. **Escalate to the business** as soon as the size of the gap is
      known — this is the honest step operator-facing material for this
      product should not skip. "We recovered everything up to
      [timestamp]; transactions between [timestamp] and the failure are
      not recoverable and need manual reconciliation against printed
      receipts/register tape for that window" is the correct sentence to
      be able to say, not a vague "don't worry, it's backed up."

---

## 4. Configuring the snapshot worker for maximum protection

See `apps/site-gateway/src/components/snapshot-worker.ts` and
`apps/site-gateway/.env.example`:

- `SNAPSHOT_DIR` — **set this explicitly to a path on different physical
  storage than `DATA_DIR`** wherever the restaurant's hardware allows it
  (a second internal disk, a network share reachable from the Gateway
  machine, a periodically-rotated external drive). Left unset, it defaults
  to `<DATA_DIR>/snapshots` — on the **same** disk as the live database,
  which protects against application-level corruption (a bad write, a
  bug) but does **not** protect against the disk itself failing. This
  default-same-disk behavior is a deliberate "works out of the box"
  choice, not a recommendation — operators should override it.
- `SNAPSHOT_INTERVAL_MS` (default 6h) — lower this for locations with
  higher transaction volume or known-unreliable WAN, at the cost of more
  frequent disk I/O for the backup itself (each snapshot uses
  better-sqlite3's `db.backup()`, SQLite's Online Backup API — safe to run
  against a live WAL-mode database, see the worker's own header comment
  for why this and not a raw file copy).
- `SNAPSHOT_RETENTION_COUNT` (default 14) — how many recent snapshots are
  kept; oldest pruned first. This bounds disk usage, not the recovery
  window — the recovery window is bounded by `SNAPSHOT_INTERVAL_MS` (how
  fresh the _newest_ snapshot is), not by how many old ones are retained.

## 5. Restoring from a snapshot

**Preferred: the restore script.** With the Gateway stopped, on an installed machine open a command prompt in the Gateway folder (the one holding `.env`, `data` and `logs`) and run `.\current\node\node.exe .\current\dist\database\restore-cli.js <snapshot.db>`; nothing else (no pnpm, no tsx) is installed there. From a source checkout use `pnpm db:restore -- <snapshot.db>` in `apps/site-gateway`. Both take an optional `--target <path to site-gateway.db>`; without it the database is `<DATA_DIR>/site-gateway.db`, with DATA_DIR read from the environment, then from the `.env` in the folder you started in. If neither names one, the script refuses (exit 2) instead of guessing a folder the service never reads. It checks the snapshot (`PRAGMA integrity_check`, schema version not newer than the build, core tables present), refuses to run while another process has the database open, and keeps the replaced database as `site-gateway.db.<UTC timestamp>.bak` (with its `-wal`/`-shm`). It never deletes the old database. Each new snapshot is integrity-checked when taken and deleted if it fails; `GET /health` reports `backup.lastBackupAt` / `lastBackupOk` / `lastBackupError`, and `POST /api/backup/run` (admin token) takes one now. The manual steps below remain valid if the script cannot run.

1. Identify the newest file under `SNAPSHOT_DIR` (filenames are
   chronologically sortable — `site-gateway-snapshot-<ISO-timestamp>.db`,
   see `SnapshotWorker.snapshotFileName()`).
2. Stop the Gateway process if it is running.
3. Copy that snapshot file to the configured `database.filename` path
   (`<DATA_DIR>/site-gateway.db`) — the snapshot is a complete,
   self-contained, immediately-openable SQLite database (that is the point
   of using `db.backup()` instead of copying the WAL/SHM files
   separately), so no `-wal`/`-shm` files need to accompany it.
4. Start the Gateway process. `runMigrations()`
   (`apps/site-gateway/src/database/migrate.ts`) runs its normal
   idempotent migration check on startup, same as any other boot — a
   snapshot taken by an older build of the Gateway will be brought up to
   the current schema automatically, the same as a normal restart.
5. Confirm the outbox worker resumes draining
   (`GET /metrics` → `outbox_pending_count`,
   `outbox_oldest_pending_age_seconds`) and that entitlement/hard-lock
   state re-syncs cleanly.
6. Proceed to the cloud reconciliation step in §3.4.

---

## 6. Known gaps (be honest about scope)

- There is no automated tool in this repo yet that diffs the local
  outbox/business tables against cloud-api's Postgres to compute the exact
  set of rows lost in a disk failure — §3 step 4 is a manual process today.
  Building that would be the natural next hardening step if local disk
  failures turn out to be a recurring real-world incident.
- This procedure has not been rehearsed against a real failed drive (see
  the Status note at the top). The steps in §5 have been validated by
  reading `snapshot-worker.ts`/`snapshot-worker.test.ts` and by reasoning
  about `db.backup()`'s documented semantics, not by pulling a physical
  disk. Treat it as a strong first draft, not a certified drill result,
  until it has actually been run once.
- `SNAPSHOT_DIR` defaulting to the same disk as the live database (§4) is
  a real gap for any location that doesn't override it — it is flagged
  here and in `.env.example`, but nothing in the code currently warns an
  operator at startup if `SNAPSHOT_DIR` resolves to the same physical
  volume as `DATA_DIR`. A future improvement would be a boot-time log
  warning (best-effort — reliably detecting "same physical disk" across
  platforms is nontrivial) when the two paths share a filesystem/device
  ID, to nudge operators toward the safer configuration.
