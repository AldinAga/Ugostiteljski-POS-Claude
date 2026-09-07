# Local Database Tier and Work Ordering Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the project's real SQL against a real PostgreSQL locally, so the
database-shaped work stops waiting on a git remote — and order the remaining
work by what that does and does not unblock.

**Architecture:** PGlite — PostgreSQL compiled to WebAssembly, running
in-process from an npm package — becomes a second implementation of the
existing `test/postgres/` tier's connection seam. The tier's specs do not
change shape: they still read a database handle and still skip when none is
available. CI keeps using its `postgres:16-alpine` service; the local tier is
an additional way to get a database, not a replacement.

**Tech Stack:** `@electric-sql/pglite` 0.5.8, Jest, Drizzle ORM 0.33.

**Spec:** `docs/superpowers/plans/2026-09-07-r1-real-database-test-tier.md`
(whose Ruling 2 this plan partially overturns, with evidence) and
`docs/superpowers/plans/2026-09-07-next-steps-roadmap.md` (whose Phase B
ordering this plan replaces).

## Global Constraints

- **Never fake success.** A tier that cannot run must skip loudly, never pass
  quietly.
- **Tenant-scope every query.** Client-supplied ids are not authorization.
- **Money is integer minor units.** Never floats.
- **Serbian for user-facing strings, English for code comments.**
- **Before running cloud-api's tests or `tsc`**, build `packages/module-registry`,
  `packages/contracts` and `packages/entitlement-contracts`.
- **Do not push or merge without being asked.** Default branch is `master`.

---

## What was measured, and what it changes

The R1 plan ruled that nothing database-shaped could be verified before a git
remote existed. That ruling was correct about CI and wrong about the
alternatives, because it never checked whether a database could be had without
Docker. It can.

Measured on this machine, not assumed:

- No Postgres, no Docker. `winget` and `choco` are present; the npm registry is
  reachable.
- `embedded-postgres` — real server binaries — has **no stable release**: every
  version is alpha or beta, and the newest is a PostgreSQL 18 beta. Rejected.
- `@electric-sql/pglite` 0.5.8 installs in seconds and reports
  `PostgreSQL 18.3 (PGlite 0.5.8) on wasm32-unknown-emscripten`.
- **All 22 of this project's migrations apply to it, in journal order, with no
  errors.** The resulting schema has 64 tables and 36 enums,
  `notification_channel` contains `webhook`, and
  `notification_webhook_endpoints` exists. That is the first time those
  migrations have been executed anywhere, and it retires the "written, not
  verified" caveat on `0020` and `0021`.
- Every SQL feature the analytics tier was built around works: `LATERAL`,
  `AT TIME ZONE`, `percentile_cont`, `FILTER`, `gen_random_uuid`, and
  transaction rollback.

### The limit, which is sharper than "single connection"

PGlite documents itself as single-connection. What that means in practice was
measured, because the failure mode is not a refusal:

- Opening a second `PGlite` instance on the same data directory **succeeds**.
- That second instance **can read** rows the first one wrote.
- But the first instance **cannot see** rows the second one writes.

The two are not one database with two connections. The second opens a snapshot,
and from there the writes diverge in silence. A single-winner concurrency test
written against this would have both callers "succeed" and would then pass or
fail for reasons that have nothing to do with the guard under test — the worst
possible outcome, because it looks like coverage.

**Ruling 1: PGlite runs every read-shaped and schema-shaped database test, and
is forbidden for concurrency tests.** R1 Task 3 (`closeCashSession`,
`redeemPairingCode`, `KdsService.getBoard` single-winner) stays blocked on real
CI. The guard that enforces this is Task 2 below — a comment would not survive.

_Cost if wrong:_ if PGlite later gains true multi-connection support, the
concurrency specs can move over by deleting one guard.

### The other limit: it is PostgreSQL 18, CI is 16

`docker-compose.yml`, `ci.yml` and the runbooks all pin `postgres:16-alpine`.
PGlite is 18.3. For this schema — tables, enums, constraints, the analytics
functions above — the two agree, and 22 migrations applying is evidence rather
than hope. But they are different major versions, so:

**Ruling 2: local PGlite runs are a fast check, and CI's PostgreSQL 16 remains
the authority.** Nothing in the tier may assert version-specific behaviour, and
a green local run is never reported as "CI would pass".

---

## Ordering, and why this order

1. **Task 1 — the connection seam.** Everything else needs it, and it is the
   one place the "which database am I talking to" decision lives.
2. **Task 2 — the concurrency guard.** Before any spec is written, not after,
   because its whole purpose is to stop a spec being written against a database
   that cannot support it.
3. **Task 3 — migrations (R1 Task 4).** The smallest real tier and the one with
   evidence already in hand. Doing it first proves the seam on work whose
   answer is known.
4. **Task 4 — tenant isolation (R1 Task 2).** The highest-value tier: it proves
   the predicates the hand-rolled fake harnesses cannot evaluate.
5. **Task 5 — the margin report (C1 Task 2).** Now cheap: its SQL can be run.
6. **Task 6 — notification invariants (R1 Task 5).**

Deferred, unchanged, and not by choice: **R1 Task 3 (concurrency)** waits for
CI. **C2 (shifts)** waits for its own plan and a schema decision already made
but not designed.

---

## Task 1: A database handle that PGlite can also satisfy

**Files:**

- Modify: `apps/cloud-api/test/postgres/db.ts`
- Modify: `apps/cloud-api/package.json` (devDependency, one script)
- Test: `apps/cloud-api/test/postgres/tier-liveness.postgres.spec.ts` (extend)

**Interfaces:**

- Consumes: nothing.
- Produces: `getPostgresTestDb(): NodePgDatabase<typeof schema>` — unchanged
  signature, now backed by either driver; `isPgliteTier(): boolean` — true when
  the local WASM driver is in use, which Task 2 reads.

- [ ] **Step 1: Add the dependency**

```bash
cd apps/cloud-api && npm install --save-dev @electric-sql/pglite@0.5.8
```

- [ ] **Step 2: Write the failing test**

Extend `tier-liveness.postgres.spec.ts` — it currently skips entirely without
`DATABASE_URL`, and must now run against PGlite instead:

```ts
it('runs against a real Postgres server, however it was obtained', async () => {
  const db = getPostgresTestDb();
  const result = await db.execute(sql`select version() as v`);
  expect(String((result.rows[0] as { v: string }).v)).toContain('PostgreSQL');
});
```

Change the file's `maybeDescribe` from `process.env.DATABASE_URL ? describe :
describe.skip` to plain `describe`: with PGlite the tier always has a database,
so skipping is no longer the honest default.

- [ ] **Step 3: Run it to verify it fails**

```bash
cd apps/cloud-api && npm run test:postgres
```

Expected: FAIL — `getPostgresTestDb` throws "DATABASE_URL nije podešen".

- [ ] **Step 4: Implement the seam**

In `test/postgres/db.ts`, keep the existing `pg`/`Pool` path for when
`DATABASE_URL` is set (CI), and add a PGlite path for when it is not. Drizzle
ships a PGlite driver (`drizzle-orm/pglite`), so both produce the same
`NodePgDatabase`-shaped handle the specs already use.

The module must state, in a comment, that PGlite is PostgreSQL 18 while CI is
16, and that CI is the authority.

Then apply the migrations to the fresh PGlite instance on first use — reading
`meta/_journal.json` and splitting each file on `--> statement-breakpoint`, the
way drizzle itself does. A local database that is empty is not a database the
specs can use.

Export `isPgliteTier()`.

- [ ] **Step 5: Run the tier**

```bash
cd apps/cloud-api && npm run test:postgres
```

Expected: all passing, with no `DATABASE_URL` set. This is the moment the tier
stops being CI-only.

- [ ] **Step 6: Commit**

```bash
git add apps/cloud-api/test/postgres/db.ts apps/cloud-api/test/postgres/tier-liveness.postgres.spec.ts apps/cloud-api/package.json
git commit -m "Run the Postgres tier locally on PGlite when DATABASE_URL is absent"
```

---

## Task 2: Make a concurrency test on PGlite impossible to write by accident

**Files:**

- Create: `apps/cloud-api/test/postgres/concurrency-guard.ts`
- Test: `apps/cloud-api/test/postgres/concurrency-guard.spec.ts`

**Interfaces:**

- Consumes: `isPgliteTier()` from Task 1.
- Produces: `requireRealConcurrency(): void` — throws on PGlite, returns on a
  real server. Every future concurrency spec calls it in `beforeAll`.

- [ ] **Step 1: Write the failing test**

```ts
import { isPgliteTier } from './db';
import { requireRealConcurrency } from './concurrency-guard';

describe('requireRealConcurrency', () => {
  it('refuses to let a concurrency spec run on PGlite', () => {
    if (!isPgliteTier()) {
      // On CI's real server the guard must be silent.
      expect(() => requireRealConcurrency()).not.toThrow();
      return;
    }
    expect(() => requireRealConcurrency()).toThrow(/single-connection/i);
  });
});
```

- [ ] **Step 2: Implement it**

```ts
import { isPgliteTier } from './db';

/**
 * Call this in the beforeAll of any spec that proves single-winner behaviour
 * under concurrency.
 *
 * PGlite cannot support such a test, and it does not fail in a way that says
 * so. Opening a second instance on the same data directory SUCCEEDS; the second
 * can read what the first wrote; and the first never sees what the second
 * writes. Two callers would therefore both "win", and the spec would pass or
 * fail for reasons unrelated to the guard it claims to test — coverage that is
 * worse than none, because it looks real.
 *
 * Measured, not inferred, before this guard was written.
 */
export function requireRealConcurrency(): void {
  if (isPgliteTier()) {
    throw new Error(
      'This spec proves single-winner behaviour under concurrency and cannot run on the ' +
        'single-connection PGlite tier — two instances diverge silently instead of contending. ' +
        'Run it against a real server: set DATABASE_URL, or let CI run it.'
    );
  }
}
```

- [ ] **Step 3: Run and commit**

```bash
cd apps/cloud-api && npm run test:postgres
git add apps/cloud-api/test/postgres/concurrency-guard.ts apps/cloud-api/test/postgres/concurrency-guard.spec.ts
git commit -m "Refuse concurrency specs on the single-connection local tier"
```

---

## Task 3: Migrations against a fresh database (R1 Task 4)

**Files:**

- Create: `apps/cloud-api/test/postgres/migrations.postgres.spec.ts`

**Interfaces:** consumes `getPostgresTestDb` from Task 1.

Assert, against the database Task 1 built by applying every migration:

- the `public` schema holds the tables `schema/index.ts` declares — compare the
  two sets and report both differences, rather than asserting a count;
- `notification_channel` contains exactly `in_app, push, email, webhook`;
- `notification_webhook_endpoints` exists with its `tenant_id` foreign key;
- applying the whole journal a second time raises nothing, which is what the
  `IF NOT EXISTS` house style exists to guarantee.

The set comparison is the one that earns its place: a count passes when one
table is added and another dropped.

- [ ] Write it, run `npm run test:postgres`, commit.

---

## Task 4: Tenant isolation in real SQL (R1 Task 2)

**Files:**

- Create: `apps/cloud-api/test/postgres/tenant-isolation.postgres.spec.ts`

Seed two tenants. For each tenant-owned read path, assert tenant A's request
cannot return tenant B's row — seeding the OTHER tenant's row first, so a
predicate-less query returns the wrong one and the test fails when the scoping
is deleted.

Priority order, by what leaks worst: orders and order items, payments and cash
sessions, notification deliveries and webhook endpoints, inventory levels,
employees, devices.

Every one must be mutation-checked — delete the `tenantId` predicate from the
service, confirm the spec fails, restore, confirm `git status` is clean — and
the mutation recorded in the commit. A scoping test that passes without the
predicate is worse than no test.

- [ ] Write it, mutation-check each, commit.

---

## Task 5: The margin report against real SQL (C1 Task 2)

Implement `AnalyticsService.marginByItem` per
`docs/superpowers/plans/2026-09-07-c1-standard-cost-cogs.md` Task 2, and cover
it in both tiers: the fake-store spec for the branch logic, and a PGlite spec
for the SQL itself — the joins and predicates a fake harness cannot evaluate.

- [ ] Implement, test in both tiers, commit.

---

## Task 6: Notification delivery invariants (R1 Task 5)

Assert against real rows what is currently asserted against doubles on both
sides of the queue: a webhook delivery lands with `employee_id` NULL, the
endpoint lookup is tenant-scoped in SQL, and no terminal row carries both
`sent_at` and `failed_at`.

- [ ] Write it, commit.

---

## What this plan does not do

- **It does not replace CI.** PGlite is 18.3 and CI is 16; a green local run is
  a fast check, never a claim about CI.
- **It does not touch the concurrency tier.** Ruling 1.
- **It does not add PGlite to CI.** CI already has a real server, which is
  strictly better there.
- **It does not remove the remote from the roadmap.** Concurrency, the browser
  suite, the release pipeline and branch protection all still need one.

---

## Self-review

**Spec coverage.** R1 Task 2 → Task 4. R1 Task 4 → Task 3. R1 Task 5 → Task 6.
R1 Task 3 → explicitly deferred, with a guard that enforces the deferral. C1
Task 2 → Task 5. The roadmap's Phase B ordering is replaced by the six tasks
here; its Phase C (C2, shifts) is untouched.

**Placeholder scan.** Tasks 1 and 2 carry literal code. Tasks 3–6 state exactly
what to assert and which failure each assertion exists to catch, but not the
full spec bodies — those depend on the seam Task 1 produces, and writing them
before it exists is how a plan encodes a signature that turns out wrong.

**Type consistency.** `getPostgresTestDb` keeps its existing name and return
type, so no current caller changes. `isPgliteTier` is produced by Task 1 and
consumed by Task 2 under that exact name.
