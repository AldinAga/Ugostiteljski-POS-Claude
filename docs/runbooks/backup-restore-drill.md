# Backup Restore Drill Runbook

**Status:** The manual procedure below is now also automated as
`.github/workflows/restore-drill.yml` (weekly, Monday 04:00 UTC — one hour
after `.github/workflows/backup-postgres.yml`'s daily 03:15 UTC run), which
implements exactly the steps in §4. Both workflows have been written and
structurally reviewed but not yet executed against a real managed Postgres
instance (no live database/object storage available in the environment this
was authored in — see `docs/runbooks/production-deployment.md` for the
project's honesty-first convention), and both report `NOT_CONFIGURED` in
their job summary rather than silently no-op'ing until the required
repository secrets exist (see the workflow files' own header comments for
the exact list). Do not treat "this document exists" or "this workflow
exists" as equivalent to "this has been run" — run it for real, with real
secrets, before relying on it. The manual procedure in §4 remains useful for
local debugging when a scheduled run fails and you need to reproduce it by
hand.

**Closes:** `docs/architecture/deployment-topology.md` §7.1 "Periodični
restore test" and §8 "Backup restore drill pre Phase 8".

---

## 1. Why this exists

A backup script that "ran without error" proves almost nothing. The
failure modes that actually lose data in practice are quiet ones: a schema
change that `pg_dump` silently mishandles, an expired/rotated encryption
key that makes last month's backups undecryptable, a bucket lifecycle rule
that is more aggressive than intended and deletes backups sooner than
`BACKUP_RETENTION_DAYS` implies, or a `pg_restore` flag mismatch that only
surfaces when you actually try to load the dump into a real server. The
only way to catch these is to periodically **actually restore a backup
into a real Postgres instance and check the data**, not just check the
exit code of the backup job.

This is a live multi-tenant POS system. A restaurant's `orders`,
`order_items`, and `payments` rows are not recreatable after the fact — if
a backup turns out to be unusable during a real incident, that is
permanently lost revenue data for a real business, not an inconvenience.
That is the standard this drill is held to.

---

## 2. Cadence: weekly

**Recommendation: run this drill weekly, fully automated (cron/CI
scheduled job), with a human glancing at the result.**

Rationale:

- **Low tolerance for a stale "backups are fine" assumption.** If a backup
  becomes silently unrestorable (bad encryption key, corrupted upload,
  schema drift `pg_restore` can't handle), the drill is what discovers it.
  With a weekly cadence, the maximum time between "backup broke" and
  "someone finds out" is 7 days. With monthly, it's up to 30 days — and in
  an actively developed system (this one has migrations landing
  frequently, per `apps/cloud-api/src/database/migrations`), that is a
  much larger window for an undetected break to compound (e.g. several
  more migrations landing on top of the broken state before anyone
  notices).
- **The drill is cheap to automate.** Once `restore-postgres.sh` +
  throwaway-instance-of-Postgres exist, running the drill weekly costs a
  few minutes of CI compute, not analyst time — there is no real reason to
  economize by running it less often. This is different from something
  like a full DR failover test, which is expensive/disruptive enough that
  monthly or quarterly is the right tradeoff; a restore-into-a-scratch-
  container drill is not in that category.
- **Monthly is the wrong default for this business context.** A live POS
  system handling real restaurant transactions has an effectively-zero
  acceptable RPO gap for _discovering_ a broken backup chain (as opposed
  to zero RPO for the backups themselves, which is a separate, harder
  problem PITR addresses per §7.1). Weekly is the cheapest cadence that
  keeps that discovery window inside "the same week," which is the
  granularity restaurant billing/reconciliation already operates at.

If compute cost or noise becomes a real problem later, the fallback is
**not** "run it less often" — it's "keep it weekly but only alert on
failure," which this procedure already assumes (see §5).

---

## 3. Prerequisites

- A recent backup exists in object storage (produced by
  `infrastructure/backup/backup-postgres.sh`, see
  `docs/architecture/deployment-topology.md` §7.1).
- Access to spin up a throwaway Postgres instance. Two supported options:
  - **Docker** (`docker run --rm -d --name pos-restore-drill -e
POSTGRES_PASSWORD=drill -e POSTGRES_DB=pos_restore_drill -p
55432:5432 postgres:16-alpine`) — fastest for local/CI use. Matches
    the `postgres:16-alpine` version CI already uses for the `migrations`
    job in `.github/workflows/ci.yml`, so schema compatibility is
    apples-to-apples.
  - **A disposable managed-Postgres instance** — for a closer-to-production
    drill (e.g. once a quarter instead of every week), spin up a real
    scratch instance on whatever managed Postgres provider is chosen by
    ADR-0014, run the same steps, then tear it down. More realistic, more
    expensive/slower — not the default weekly path.
- `infrastructure/backup/restore-postgres.sh` and its dependencies
  (`pg_restore`, `aws` CLI, `gpg` if backups are encrypted — see that
  script's header for the full list).
- The decryption credential for the backup (`GPG_PASSPHRASE_FILE`, or the
  matching private key in the drill runner's gpg keyring if backups use
  asymmetric encryption).

---

## 4. Procedure

### 4.1 Spin up a throwaway Postgres instance

```bash
docker run --rm -d \
  --name pos-restore-drill \
  -e POSTGRES_PASSWORD=drill \
  -e POSTGRES_DB=pos_restore_drill \
  -p 55432:5432 \
  postgres:16-alpine

# Wait for it to accept connections
until docker exec pos-restore-drill pg_isready -U postgres; do sleep 1; done
```

### 4.2 Restore the latest backup into it

```bash
TARGET_DATABASE_URL=postgresql://postgres:drill@localhost:55432/pos_restore_drill \
OBJECT_STORAGE_ENDPOINT=... \
OBJECT_STORAGE_REGION=... \
OBJECT_STORAGE_BUCKET=... \
OBJECT_STORAGE_ACCESS_KEY_ID=... \
OBJECT_STORAGE_SECRET_ACCESS_KEY=... \
GPG_PASSPHRASE_FILE=/run/secrets/backup-passphrase \
./infrastructure/backup/restore-postgres.sh \
  --backup=latest \
  --confirm-target=pos_restore_drill
```

If this step fails (download, decrypt, or `pg_restore` error), **the drill
has already found its bug** — stop here, this is exactly the failure mode
the drill exists to catch. File it as an incident against the backup
pipeline, not against the drill.

### 4.3 Run sanity queries

Connect to the restored database and run these. Adjust table names if the
schema in `apps/cloud-api/src/database/schema/index.ts` has changed since
this was written.

```bash
psql postgresql://postgres:drill@localhost:55432/pos_restore_drill <<'SQL'
-- 1. Row counts on the tables that matter most for "did we lose data" —
--    compare these numbers against what the source database reports for
--    the same tables at roughly the same point in time (the backup job
--    log should record row counts too; if it doesn't yet, add that).
SELECT 'tenants' AS table_name, count(*) FROM tenants
UNION ALL SELECT 'locations', count(*) FROM locations
UNION ALL SELECT 'orders', count(*) FROM orders
UNION ALL SELECT 'order_items', count(*) FROM order_items
UNION ALL SELECT 'payments', count(*) FROM payments
UNION ALL SELECT 'employees', count(*) FROM employees
UNION ALL SELECT 'products', count(*) FROM products;

-- 2. Migration history landed correctly — the restored DB's migration
--    state must match what drizzle-kit expects, otherwise the restored
--    database is not actually usable by cloud-api as-is.
SELECT * FROM drizzle.__drizzle_migrations ORDER BY created_at DESC LIMIT 5;

-- 3. A specific known-good row lookup — pick a tenant you know should
--    exist (e.g. a seed/demo tenant, or the most recently created real
--    one) and confirm its full row round-trips intact, not just "a row
--    with this id exists."
SELECT id, name, status, created_at FROM tenants ORDER BY created_at DESC LIMIT 1;

-- 4. Referential integrity spot-check — an order's items and payments
--    should still resolve to their parent order. A broken restore can
--    produce a database that has "all the rows" but with foreign keys
--    silently unenforced/misordered if pg_restore hit an error it didn't
--    fail loudly on.
SELECT o.id, o.status, count(oi.id) AS item_count, count(p.id) AS payment_count
FROM orders o
LEFT JOIN order_items oi ON oi.order_id = o.id
LEFT JOIN payments p ON p.order_id = o.id
GROUP BY o.id, o.status
ORDER BY o.created_at DESC
LIMIT 5;
SQL
```

Pass criteria:

- All row counts are non-zero (for tables expected to have data) and are
  in the same ballpark as the source database (exact match isn't always
  possible if the drill runs slightly after the last write to the source,
  but a large unexplained gap — e.g. `orders` off by more than a day's
  normal volume — is a fail).
- The migrations table is populated and its latest entry matches the
  latest migration file present in
  `apps/cloud-api/src/database/migrations`.
- The known-good row lookup returns real, non-null, non-corrupted data
  (spot-check that `name`/`status` are sane values, not `NULL` or mangled
  encoding).
- The referential integrity spot-check returns orders with plausible item/
  payment counts (not universally zero, which would indicate the restore
  dropped child rows or FK relationships silently).

### 4.4 Tear down

```bash
docker rm -f pos-restore-drill
```

Do this every time, drill outcome notwithstanding — a leftover
`pos-restore-drill` container sitting around with a copy of real
production data (even scratch/CI data, but especially if this is ever
pointed at a real production backup for a closer-to-real drill) is itself
a small data-exposure risk that costs nothing to avoid.

---

## 5. Recording the result

Each drill run should record, at minimum:

- Timestamp of the drill.
- Which backup was restored (object key / timestamp).
- Pass/fail per sanity check in §4.3.
- If failed: what broke, and whether the underlying backup pipeline bug
  has been filed/fixed.

A simple append-only log (even a text file or an issue-tracker label) is
enough at this stage — the important thing is that a failed drill is
never silently ignored. Wire this into whatever CI/cron system runs the
weekly job so a failure is a visible, alerting signal (failed CI job,
paging alert, etc.), not just a log line nobody reads.

---

## 6. Known gaps (be honest about scope)

- This drill validates the Postgres backup only. It does not validate
  object storage backups (tenant logos etc.) — per
  `infrastructure/backup/backup-postgres.sh`'s header comment, object
  storage backup relies on the provider's own bucket versioning/
  replication, which is a separate thing to test (verify a deleted/
  overwritten object is actually recoverable via the provider's console/
  API) and is not automated by anything in this repo yet.
- This drill does not test point-in-time recovery (restoring to an
  arbitrary timestamp between backups) — that depends on whichever
  managed Postgres provider is chosen (ADR-0014) and its native PITR
  feature; this repo cannot own or test that generically. Once a provider
  is locked in, add a PITR-specific drill here.
- The throwaway-Postgres-via-Docker path is a strong proxy for "does the
  dump restore cleanly" but not a full proxy for "does this work against
  the real managed Postgres provider's specific version/extensions/
  permission model." Schedule an occasional (quarterly is reasonable)
  drill against a real disposable managed-Postgres instance per §3, not
  just Docker, once a provider is chosen.
