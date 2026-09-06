# R1 — a test tier that actually touches Postgres

Risk **R1** in `PHASE_COMPLETENESS_AUDIT.md` reads "No integration/e2e tests /
Zero integration or e2e tests anywhere", with the mitigation "Add
testcontainers-based e2e suite (priority)".

Both halves of that are wrong, and in opposite directions. Establishing what is
actually true changes the work.

## What is actually there

**21 `*.e2e-spec.ts` files exist**, covering orders, KDS, payments, inventory,
catalog, devices, sync, telemetry, notifications, RBAC, module gating,
throttling, idempotency and central admin. So "zero e2e tests anywhere" is false
as written.

**None of them touches a database.** Every one overrides `DRIZZLE_DB` and
`DATABASE_CONNECTION` with an in-memory fake (`order.e2e-spec.ts:373-375` is the
pattern). `test/setup-e2e.ts` says so outright: _"Baza je in-memory (override),
pa DATABASE_URL je samo formalni placeholder."_ They exercise HTTP routing,
guards, DTO validation and service logic — real value, and not what R1 is about.
No SQL is planned or executed, so no predicate, transaction, constraint, index
or cascade is proven by any of them.

So the audit is wrong in letter and right in substance: the things R1 names —
tenant isolation, RLS, transactions — are untested end to end.

**Two facts make this worse than a simple gap.**

1. **CI produces a false signal.** The `integration` job starts
   `postgres:16-alpine` and `redis:7-alpine` as service containers, sets
   `DATABASE_URL` and `REDIS_URL`, and runs `pnpm test:e2e` — a suite that
   overrides the database away. A green "Integration / e2e tests" check, with
   real Postgres visibly running beside it, currently proves nothing about the
   database. That is more dangerous than no test at all: it is the kind of
   signal people stop questioning.

2. **`setup-e2e.ts` overwrites the CI connection string.** It assigns
   `DATABASE_URL = postgresql://postgres:postgres@localhost:5432/test`
   unconditionally, at import time. CI sets that variable to the
   `ugostiteljski_pos` database. Today it does not matter, because the value is
   unused — but it means removing the in-memory override would connect the suite
   to a database that does not exist, and the failure would look like a bad
   override rather than a stale placeholder.

**One tier already does the real thing.** `test/postgres/` connects to
`DATABASE_URL` with no override (`test/postgres/db.ts`), requires an externally
migrated Postgres, skips cleanly when the variable is unset, and CI already runs
it after `db:migrate`. It holds exactly one spec file today
(`analytics-cash-kds.postgres.spec.ts`).

## Ruling 1 — extend the existing Postgres tier; do NOT add testcontainers

The audit's recommended mitigation would add a Docker-in-Docker dependency to
obtain something CI already provides as service containers, and it would need a
second harness beside the one that already works.

`test/postgres/` is the pattern: a plain `DATABASE_URL` connection, a config
that skips when it is absent, and a CI step that migrates first. Every task
below adds spec files to that tier.

_Cost if wrong:_ if the project later needs a database in a context with no
service containers (a developer machine with Docker, say), testcontainers can be
added as an alternative way to SET `DATABASE_URL`. It would not change a single
spec, because the specs only ever read that variable. That is the argument for
this shape: the harness does not care where the database came from.

## Ruling 2 — nothing in this plan can be verified before a remote exists

There is no Docker, Postgres or Redis on the development machine, and
`.github/workflows/` has never executed in this repository — there is no git
remote. Every task here is CI-only by construction.

This is not a caveat to note and move past; it decides sequencing. Writing six
spec files that have never run once is how a suite acquires bugs that look like
product bugs. So the tier is grown in the smallest possible increments, and
**Task 1 is the one that makes the first CI run trustworthy** rather than the
one that adds the most coverage.

_Cost if wrong:_ none. If a remote appears early, the increments merge faster.

## Task 1 — make the integration job unable to lie

**Files:** `apps/cloud-api/test/setup-e2e.ts`,
`apps/cloud-api/test/jest-postgres.config.js`, `.github/workflows/ci.yml`.

Before adding coverage, remove the false signal — otherwise every task after
this one lands in a pipeline whose green check already means less than it
appears to.

- `setup-e2e.ts` stops assigning `DATABASE_URL` when the environment already
  provides one, and its comment stops describing the value as a placeholder.
- The Postgres tier gains a guard that fails, rather than skips, when
  `DATABASE_URL` is set but no spec in the tier actually executed a query. A
  tier that silently runs zero specs is the same failure mode as the current
  job, one level down.
- The CI job is split in name: the in-memory suite is not called "Integration /
  e2e tests". It is what it is — an HTTP-and-guards suite with no database — and
  the database tier gets its own required check. A job's name is read far more
  often than its steps.

**Tests:** the tier's own guard, exercised by running it with `DATABASE_URL`
unset (must skip) and set-but-empty-tier (must fail).

## Task 2 — tenant isolation against real SQL

**Files:** `apps/cloud-api/test/postgres/tenant-isolation.postgres.spec.ts`.

The convention CLAUDE.md calls load-bearing — _"Tenant-scope every query…
Location ids arrive from the client and are not authorization"_ — is currently
proven only by hand-rolled fake harnesses, which, as that same file warns,
silently do not evaluate predicates they were never taught.

Seed two tenants with colliding ids where the schema allows it, then for each
tenant-owned read path assert that tenant A's request cannot return tenant B's
row. Order-first seeding, as the notification specs already do, so a
predicate-less query returns the WRONG row and the test fails rather than
passing by luck.

Priority order, by what leaks worst: orders and order items, payments and cash
sessions, notification deliveries and webhook endpoints, inventory levels,
employees, devices.

**Tests:** this task is the tests. Each one must be mutation-checked — delete
the `tenantId` predicate from the service, confirm the spec fails — and the
mutation recorded in the task report, since a scoping test that passes without
the predicate is worse than none.

## Task 3 — transactions and the claim-don't-check-then-write rule

**Files:** `apps/cloud-api/test/postgres/concurrency.postgres.spec.ts`.

CLAUDE.md names three places where a conditional UPDATE is the concurrency
guard: `DeviceService.redeemPairingCode`, `KdsService.getBoard`,
`PaymentService.closeCashSession`. A fake harness cannot prove any of them —
there is no isolation level, no row lock, no second connection.

Run genuinely concurrent calls on separate pool connections and assert
single-winner: one caller succeeds, the rest observe the guard. `closeCashSession`
is the one that matters most, because a double close corrupts money.

**Tests:** as above. The mutation here is to replace the conditional UPDATE with
a read-then-write, which must produce two winners.

## Task 4 — migrations against a fresh database

**Files:** `apps/cloud-api/test/postgres/migrations.postgres.spec.ts`.

CI runs `db:migrate` today but asserts nothing about the outcome beyond exit
code. The `when`-ordering defect fixed in `39437fb` — three journal entries
whose timestamps went backwards, silently skipping migrations `0009`, `0010`
and `0013` on any incrementally-migrated database — would not have been caught
by that step, because a skipped migration is not an error.

Apply every migration to an empty database, then assert: the journal's tag set
matches the `.sql` files on disk, `drizzle.__drizzle_migrations` has one row per
entry, and the resulting table and enum set matches what `schema/index.ts`
declares. Then apply them a second time and assert idempotency, which is what
the `IF NOT EXISTS` house style exists to provide.

**Tests:** this task is the tests. It is also the only place the two webhook
migrations (`0020`, `0021`) will ever have been executed.

## Task 5 — the webhook and notification pipeline end to end

**Files:** `apps/cloud-api/test/postgres/notifications.postgres.spec.ts`.

Dispatch writes `notification_deliveries` rows whose lifecycle rules are stated
as invariants — never left `queued`, never carrying both `sentAt` and
`failedAt`. Those invariants are asserted today against in-memory doubles on
both sides of the queue.

Assert them against real rows: a webhook delivery lands with `employee_id`
NULL, the endpoint lookup is tenant-scoped in SQL rather than in a fake, and no
terminal row can hold both timestamps.

## What this plan does not do

- **No testcontainers.** See Ruling 1.
- **No RLS policies.** The audit mentions RLS; this codebase enforces tenancy in
  service predicates and `TenancyGuard`, not in Postgres policies. Testing RLS
  would mean first deciding to adopt it — a separate change with its own
  migration and threat model.
- **No browser e2e.** `pos-web` already has a Playwright suite with its own CI
  job.
- **No load testing.** `infrastructure/load-testing/` exists and is step 8 of
  the audit's own list, unrelated to correctness.
