---
name: create-migration
description: Author a new hand-written SQL migration for cloud-api in this repo's house style, and append its meta/_journal.json entry. Use whenever the database schema changes. Never run drizzle-kit generate — a hook blocks it.
disable-model-invocation: true
---

# create-migration

`apps/cloud-api/src/database/migrations/` is maintained **by hand** from `0014`
on. `meta/` only holds drizzle snapshots up to `0013`.

## Do not run `drizzle-kit generate`

It would diff the current schema against those stale snapshots and emit one
enormous, wrong migration. A `PreToolUse` hook
(`.claude/hooks/block-drizzle-generate.mjs`) refuses the command — in both its
direct form and the `db:generate` npm-script alias. If you hit that block, you
are in the right place: write the SQL yourself.

`drizzle-kit migrate`, `push` and `studio` are unaffected.

## Steps

### 1. Pick the number and tag

Take the highest existing `NNNN_` prefix and add one. The tag is the file name
without `.sql`, and it must describe the change:
`0017_kds_sla_alert_marker.sql` is the house style —
`0018_lively_iron_lad.sql` is not (drizzle's generated names are the thing this
convention replaced).

### 2. Write the `.sql`

Required, all of them:

- a header comment explaining **why** the change exists — not what it does; the
  SQL already says what
- `IF NOT EXISTS` / `IF EXISTS` guards on every object
- `--> statement-breakpoint` between statements
- integer minor units for money (`*Minor` columns), never floats
- a `tenant_id` column and its index on any new tenant-owned table

Read `0017_kds_sla_alert_marker.sql` before writing; match it.

**Do not widen an enum `CHECK` a second time with DROP + ADD CONSTRAINT.** That pattern is
idempotent for itself but not for its predecessor: once rows hold the newer value, re-applying
the earlier, narrower `CHECK` (the Postgres tier applies every hand-written migration a second
time) validates existing rows and fails. This already happened between `0047` and `0048`. Prefer
recording the new state in nullable columns (`ADD COLUMN IF NOT EXISTS` with an inline `CHECK`),
or add the constraint `NOT VALID` in the first widening. Before calling such a migration done,
run the whole Postgres tier, not only the touched spec: the failure appears only when other
specs have written rows first.

### 3. Append the journal entry — this is the step that gets forgotten

`meta/_journal.json`, at the end of `entries`:

```json
{ "idx": <previous + 1>, "version": "7", "when": <greater than the previous when>, "tag": "<file name without .sql>", "breakpoints": true }
```

**`when` is not decoration — it is the ordering key and the skip threshold.**
drizzle (`pg-core/dialect.cjs`) reads `select ... order by created_at desc limit 1`
**once**, before the loop, and applies a migration only when that maximum is
below the migration's `when`. A `when` lower than one already recorded in the
database means the migration is **never applied** — no error, no warning, no row.

This has already happened here: three entries carried a `when` below their
predecessor (two had the wrong year), which would have permanently skipped
`0009`, `0010` and `0013` on any database migrated incrementally past them.
Fixed in `39437fb`.

So: `idx` must continue densely from the previous entry, and `when` must be
strictly greater than the previous entry's.

### 4. Let the hook confirm it

`.claude/hooks/check-migration-journal.mjs` runs after any write under the
migrations directory and checks four invariants: every `.sql` has a journal
entry, every entry has a `.sql`, `idx` is dense and ascending, and `when`
strictly increases. It stays silent when the pair is consistent — if it says
nothing, it agreed with you.

### 5. Say what you did and did not verify

There is no Postgres on this machine, and `ci.yml` has never run in this
repository (no git remote). A new migration is therefore **written, not
verified** — by anything. State that plainly rather than implying it passed.
