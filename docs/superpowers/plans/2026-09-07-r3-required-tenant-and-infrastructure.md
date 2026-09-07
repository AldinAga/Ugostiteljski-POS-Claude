# R3 — Remove the Optional-Tenant Affordance, and Unblock the Two Things That Are Blocked

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task.
> Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make an unscoped call impossible to write, everywhere it is an
authorization value; delete the one dead money mutator; and stand up the two
pieces of infrastructure whose absence is currently the reason two whole
categories of guarantee are unproven.

**Architecture:** No new abstractions. `tenantId?: string` becomes
`tenantId: string` wherever it authorizes, so an omitted argument is a compile
error rather than a silent full-table read. Where a caller genuinely cannot
supply a tenant, the method is SPLIT rather than left optional. The PGlite tier
gains a real PostgreSQL 16 sibling, and the repository gains a remote so `ci.yml`
runs for the first time.

**Tech Stack:** unchanged — NestJS 10, Drizzle 0.33, Jest, PGlite 0.5.8, plus
PostgreSQL 16 installed natively on the development machine.

**Spec:** `docs/superpowers/plans/2026-09-07-post-task-5-roadmap.md` (R3 and R4),
observation `0011` (the affordance), `0014` (test placement), and the six
parallel isolation audits run on 2026-09-07, whose concrete findings are
reproduced per task below.

## Global Constraints

- **Never fake success.** A tier that cannot run must skip loudly.
- **Tenant-scope every query.** Client-supplied ids are not authorization.
- **Money is integer minor units.** Never floats.
- **Serbian for user-facing strings, English for code comments.**
- **Before running cloud-api's tests or `tsc`**, build `packages/module-registry`,
  `packages/contracts` and `packages/entitlement-contracts`.
- **Do not push or merge without being asked.** Default branch is `master`.
  Task I2 below is the ask; the push itself still gets confirmed before it runs,
  because it publishes the code.
- **Every scoping change is mutation-checked**: delete the predicate, run the
  spec, confirm it fails, restore, confirm `git status` is clean. Mutate and run
  as SEPARATE commands — a chained restore can fire before the run and report a
  survivor that never faced the mutation (observation `0010`).
- **A `tsc` error from a required parameter is a question, not a chore.** Each
  one asks "can this caller supply a tenant?". Passing `undefined` or a cast to
  silence it re-creates the defect. If a caller genuinely cannot, that is a
  finding — see D1.

---

## The rule this plan applies, stated once

An **authorization-carrying parameter is never optional** — **inside
`apps/cloud-api`.**

Optionality is what let three endpoints ship with no tenant scoping at all: the
parameter was introduced optional so existing callers kept compiling, and those
callers were never updated. Nothing failed. The convenience is one-time; the
exposure is permanent.

**The scope qualifier is not decoration.** `tenantId?: string` appears in 41
files across the monorepo, and only twelve of them are the cloud API's services.
An implementer applying this rule by grep would sweep into apps where it does
not hold. Three exceptions, all verified by reading the code:

1. **A genuine filter on a cross-tenant surface.** The three `central-admin/*`
   services serve the `central_admin_users` principal behind `CentralAuthGuard`;
   absent means all tenants by design. Already annotated in `e4fa6dc` — do not
   change them.
2. **A caller that structurally cannot know the tenant yet.** Device-credential
   lookups, and only those (D1). Verified: exactly two such callers exist —
   `sync-device-auth.guard.ts:78` and `device.service.ts:181` (`heartbeat`).
   The remedy is a split method, not an optional parameter, because an optional
   parameter cannot tell the two cases apart and neither can a reader.
3. **A system-principal sweep across the whole platform.**
   `SubscriptionService.checkExpiry()`
   (`subscription.service.ts:127-184`) is a cron that deliberately starts with
   NO tenant, scans expiring subscriptions across every tenant, and takes the
   tenant from each row it has already CLAIMED via a conditional UPDATE before
   doing anything tenant-specific. There is no caller who could supply a tenant,
   because the whole point is that there isn't one yet. Annotate it the way the
   central-admin services were annotated; do not convert it.
   (Anonymous crash retention looks similar but is not an instance of this rule
   at all — `crash_reports` has no `tenant_id` column by design.)
4. **`apps/site-gateway` is single-tenant BY DEPLOYMENT.** It runs on the
   restaurant's own premises with a configured `TENANT_ID`, and
   `module-access-resolver.ts:85-87` legitimately falls back to it. Its request
   tenancy is already sound and is not the cloud API's model:
   `device-auth.ts:275` sets `request.tenantId` from the authenticated device,
   and `:309-316` rejects a disagreeing body tenant as an attack signal rather
   than overriding it silently. **This plan does not touch site-gateway.** Say
   so out loud, because "make every optional tenantId required" read literally
   would break a correct design in another app.

---

## The signature problem, which changes HOW every task is done

**`tenantId?: string` is the LAST parameter of most of these methods, and it
follows other optional ones. Making it required is a TypeScript syntax error —
TS1016, "a required parameter cannot follow an optional parameter".** Confirmed
on `cancelOrder(orderId, employeeId?, reason?, expectedRevision?, tenantId?)`
(`order.service.ts:932-938`), `setTip(orderId, tipMinor, expectedRevision?,
tenantId?)` (`:957`), and `listCashMovements(cashSessionId, page?, pageSize?,
tenantId?)` (`payment.service.ts:616-620`). It applies to most of `addItem`,
`sendItemsToKitchen`, `changeStatus`, `voidItem`, `updateItemQuantity`,
`closeOrder`, `ensureCashSession` and `countCashMovements` too.

So "change `?` to nothing" is not a possible instruction for those methods, and
an implementer who discovers this mid-task will reach for the wrong fix.

**Do NOT reorder the parameters.** Moving `tenantId` earlier — say
`cancelOrder(orderId, tenantId, employeeId?, ...)` — compiles, and then every
existing call `cancelOrder(id, employeeId)` silently binds the employee id to
the tenant. Both are `string`. TypeScript cannot see it, no test would
necessarily catch it, and the failure is a cross-tenant write that type-checks.
That is a worse defect than the one being fixed.

**The remedy is an options object** for every method with more than one optional
parameter:

```ts
// before
async setTip(orderId: string, tipMinor: number, expectedRevision?: number, tenantId?: string)

// after — tenantId required, and no positional hazard
async setTip(
  orderId: string,
  tipMinor: number,
  opts: { tenantId: string; expectedRevision?: number }
)
```

Every call site becomes a compile error naming the exact argument, which is the
point: an options object cannot be filled in the wrong order.

Methods with `tenantId` as the ONLY optional parameter (`findById(id,
tenantId?)`, `findByTenant`, `getRoles`, `revoke`) keep their positional shape
and just lose the `?`.

**Budget accordingly.** This roughly doubles the churn of O1, P1 and K1 versus
the naive estimate, and it is the reason those three tasks are not one commit
each but one commit per method group.

---

## Ordering, and why

1. **A-tasks (auth, 12 params)** first. Smallest, fully surveyed, and the audit
   found only two test lines blocking. It establishes the migration shape on the
   least dangerous surface.
2. **O-tasks (orders, 14)** next, because `ensureOrder` is the tenant boundary
   for seven mutating endpoints and no test in the repository can detect its
   removal. Highest untested blast radius in the codebase.
3. **P-tasks (payments, remaining 8)** — same shape, plus the one place a
   predicate must move INTO a claiming UPDATE.
4. **K-tasks (kds, 8)** — the controller is already fixed; this closes the
   service side and the claiming UPDATE.
5. **C-tasks (catalog, 5)** — one hinge method guards three mutations.
6. **AN1 (analytics)** — the three filter contracts, plus two-tenant coverage
   for the raw-SQL cash and KDS reports whose predicates vanish by string
   interpolation rather than failing.
7. **D-tasks (devices, 3)** — last of the sweep because it needs a split, not a
   rename, and the split is easier to get right after five services of practice.
8. **N-task** — `setPaid` deletion. Independent; do it whenever, but not before
   O1, since O1's compile errors are how its call sites are found.
9. **I-tasks (infrastructure)** last, because they are the only tasks whose
   outcome depends on something outside this repository.

---

## Task A1: `auth` — 12 required parameters

**Files:** `src/modules/auth/employee.service.ts`,
`src/modules/auth/role.service.ts`, their controllers, their two unit specs,
`test/postgres/tenant-isolation.postgres.spec.ts`.

**Audit findings to honour:**

- Nothing on the login path is affected. `verifyPassword`, `verifyPin`,
  `findByEmail`, `findByCode` ALREADY take a required `tenantId` as their first
  parameter, sourced from `LoginDto.tenantId` / `VerifyPinDto.tenantId`, both
  `@IsUUID()` and non-optional. Do not touch them.
- `AuthController` is `@SkipTenancy()` at CLASS level (`auth.controller.ts:27`).
  `me` and `issueWsTicket` still get `request.tenantId` from `JwtAuthGuard`, so
  they are safe — but narrow the decorator to the three handlers that genuinely
  precede tenancy (`login`, `register`, `logout`) rather than leaving it
  class-wide, where any future route silently inherits it.
- `RoleService` has NO real-database coverage at all. Four of its methods are
  privilege-granting: `update` writes the `permissions` jsonb that `RbacService`
  reads, `assignPermission`/`revokePermission` mutate `role_permissions`.

- [ ] **Step 1: Add the missing coverage FIRST**, in
      `tenant-isolation.postgres.spec.ts`: a `describe('roles')` block covering
      `findById`, `update`, `delete`, `assignPermission`, `revokePermission` in
      the shape the rest of that file uses — ask tenant A for tenant B's row, by
      B's own id, and assert the ROW afterwards for the mutators. Mutation-check
      each before proceeding.
- [ ] **Step 2:** Change all 12 `tenantId?: string` to `tenantId: string`.
- [ ] **Step 3:** Run `npx tsc --noEmit`. Expected blockers: exactly two test
      lines (`employee.service.spec.ts:68`, `role.service.spec.ts:55`), both
      "throws NotFound when the row does not exist" cases that can pass any
      tenant string. Fix those two; investigate anything else that appears.
- [ ] **Step 4:** Full suites, then commit.

---

## Task O1: `orders` — 14 required parameters, and the ten forwarding traps

**Files:** `src/modules/orders/order.service.ts`, `order.controller.ts`,
`src/modules/sync/sync.service.ts`, `order.service.spec.ts`,
`order-send-to-kitchen-concurrency.e2e-spec.ts`,
`test/postgres/tenant-isolation.postgres.spec.ts`.

**Audit findings to honour:**

- Every production caller already passes a tenant: `OrderController` (behind the
  full guard chain) and `SyncService` (behind `SyncDeviceAuthGuard`, which sets
  `request.tenantId` from the device row and 403s a disagreeing body tenant).
- **`ensureOrder`'s predicate is the tenant boundary for `addItem`,
  `sendItemsToKitchen`, `changeStatus`, `voidItem`, `updateItemQuantity`,
  `setTip` and `setPaid`, and NO test in the repository detects its removal.**
  The Postgres tier covers `findById` and `list` and stops.
- **`getOrderDetail` is called internally ten times with the tenant omitted.**
  Each is preceded by a tenant-checked `ensureOrder` in the same transaction, so
  no leak today — but making the parameter required turns all ten into compile
  errors whose obvious "fix" is `undefined`. **Forward the enclosing method's
  `tenantId` instead.** This is the single most likely way to get this task
  wrong.
- `addItem`'s idempotency probe selects `order_items` by primary key alone, with
  no `orderId` and no tenant, unlike every sibling access. Not a read leak — the
  row is discarded — but on the device sync path a colliding `input.id` makes
  the add a SILENT NO-OP: the Gateway sees 200, marks the outbox row delivered,
  and the item is gone.
- `create`'s idempotency probe selects `orders` by `data.id` alone, on the same
  device-authenticated path, and returns the existing row.

- [ ] **Step 1: Cover the mutators in the Postgres tier first.** Add cases for
      `addItem`, `changeStatus`, `voidItem`, `updateItemQuantity` and `setTip`
      asking as tenant A against tenant B's order. Mutation-check `ensureOrder`'s
      predicate and confirm they fail.
- [ ] **Step 2:** Scope the two idempotency probes — `and(eq(id), eq(orderId))`
      for the item probe, `and(eq(id), eq(tenantId))` for the order probe — each
      with its own test.
- [ ] **Step 3:** Make the 14 parameters required, forwarding the tenant at all
      ten internal `getOrderDetail` call sites.
- [ ] **Step 4:** `countOrders` has no production caller. Wire it into
      `GET /orders` as the pagination total, or delete it. Do not leave it as a
      pre-built unscoped surface.
- [ ] **Step 5:** Full suites, commit.

---

## Task P1: `payments` — the remaining 8, and one predicate that must move

**Files:** `src/modules/payments/payment.service.ts`, `payment.controller.ts`,
`payment.dto.ts`, `payment.service.spec.ts`, the Postgres tier.

**Audit findings to honour:**

- **`ensureCashSession`'s single conditional is the whole cash-side boundary**
  for close, reconcile, movement-create, movement-list and movement-count, and
  no test detects its removal.
- **`closeCashSession`'s claiming UPDATE carries no tenant column.** The tenant
  lives only in the preceding `ensureCashSession` read. When the parameter
  becomes required the predicate must go INTO that `and(...)` — putting it only
  in the read re-creates the read-then-write shape the method's own header
  comment says is not what makes it safe.
- `reconcileCashSession`'s UPDATE is `where(eq(id))` with no tenant AND no
  status guard, while its `status !== 'closed'` check sits in the preceding
  read. Same rule, not applied.
- `ensureOrder` (payments' own copy) fetches by primary key and then
  `applyPaidToOrder` mutates `orders` and frees `tables`. `applyDiscount` has
  the same gap and takes no `@Req()` at all.
- `ListCashSessionsDto.tenantId?` is a dead client-supplied selector the
  controller no longer reads. Delete it, or it invites the fixed bug back.
- Four read routes carry no `@RequirePermission`: `GET /payments`,
  `GET /payments/cash-sessions`, `GET /payments/cash-sessions/:id/movements`,
  `GET /payments/methods`. Tenant-safe, intra-tenant only — report, do not
  silently add decorators that change who can see the till.

- [ ] Cover `ensureCashSession` in the Postgres tier first, then make the eight
      required, then move the two claiming predicates, then commit.

---

## Task K1: `kds` — 8 required parameters and one two-hop claiming UPDATE

**Files:** `src/modules/kds/kds.service.ts`, `kds.service.spec.ts`, the Postgres
tier.

**Audit findings to honour:**

- The controller is already fixed (`3bcea29`); this is the service side.
- **`claimAndRaiseCriticalCrossings`'s claiming UPDATE has no tenant predicate**,
  and one cannot simply be added: `production_ticket_items` has no `tenant_id`
  column. It needs
  `productionTicketId IN (SELECT id FROM production_tickets WHERE tenant_id = $1)`.
- `updateStation`'s UPDATE is keyed on the station id alone; the tenant check is
  in the preceding read. Move it into the UPDATE.
- `bumpItem` and `recallItem` check the tenant with a JS comparison
  (`if (tenantId && order.tenantId !== tenantId)`), not a WHERE clause. With the
  parameter required the comparison is always evaluated, which is correct — but
  the four subsequent mutations are still keyed by id alone. Note it; do not
  rewrite the whole flow in this task.
- `kds.service.spec.ts:717-725` exists to assert the omitted-tenant behaviour.
  Its premise disappears. **Delete that test rather than adapting it.**
- The WebSocket gateway is correctly scoped — tenant comes only from a verified
  token, and fan-out filters on it. Do not touch it. Its real gaps (no module
  entitlement, no subscription lock, no rate limit on the WS path) are out of
  scope here; record them.

- [ ] Cover, convert, move the two claiming predicates, delete the obsolete
      test, commit.

---

## Task C1: `catalog` — 5 required parameters and one unreachable method

**Files:** `src/modules/catalog/catalog.service.ts`, `catalog.controller.ts`,
`catalog.service.spec.ts`, `catalog.e2e-spec.ts`, the Postgres tier.

**Audit findings to honour:**

- **`ensureProduct` is the hinge**: one conditional guards `updateProduct`,
  `addVariant` and `assignModifierGroup`, across child tables
  (`product_variants`, `product_modifier_groups`) that have no `tenant_id` of
  their own.
- `getProductByTenant` and `ensureProduct` INVERT the predicate rather than
  dropping it — `tenantId ? and(id, tenant) : eq(id)` — so no tenant means a
  global lookup by id.
- **`getProduct(id)` has no tenant parameter at all**, is exported, is fully
  unscoped, and is reachable from no route. Delete it, or scope it — do not
  leave it one autocomplete away from `getProductByTenant`.
- `price_list_items` accepts `productId`/`variantId` with no check that they
  belong to the price list's tenant. Adjacent to this task; fix it here.
- **`catalog.e2e-spec.ts` registers no guards at all**, so `request.tenantId` is
  undefined on every request and five-plus routes currently exercise the
  unscoped branch. It needs the same `JwtAuthGuard` stand-in the two KDS e2e
  harnesses got in `3bcea29`.

- [ ] Cover, convert, decide `getProduct`, patch the e2e harness, commit.

---

## Task D1: `devices` — a split, not a rename

**Files:** `src/modules/devices/device.service.ts`, `device.controller.ts`,
`src/modules/sync/sync-device-auth.guard.ts`, `device.service.spec.ts`.

**This is the one place a required parameter is impossible**, and getting it
wrong would break device pairing and sync:

- `SyncDeviceAuthGuard` calls `findById(id)` with no tenant **because it is
  looking the tenant up** — that call is what establishes `request.tenantId` for
  the entire `/sync/events` path.
- `heartbeat` calls it with no tenant because a device authenticates with a
  credential, not a session.

- [ ] **Step 1:** Split into `findById(id, tenantId: string)` — scoped, for
      `revoke` and `findByIdPublic` — and `findByIdForCredentialAuth(id)` — the
      explicitly unscoped one, whose name states why and whose doc comment says
      it must never be reached from an HTTP handler.
- [ ] **Step 2:** Point the guard and `heartbeat` at the unscoped one; everything
      else at the scoped one.
- [ ] **Step 3:** `GET /devices/:id` carries no `@RequirePermission`, so the
      tenant argument is its ONLY access control. Cover `findByIdPublic` and
      `revoke` in the Postgres tier — the existing coverage is on `findById`
      only, so neither call site is protected today.
- [ ] **Step 4: the controller too.** `GET /devices`
      (`device.controller.ts:97-100`) reads the tenant from the QUERY STRING and
      guards it with `throw new Error('tenantId query parameter is required')`.
      Two defects in three lines: the tenant is client-supplied and safe only
      because `TenancyGuard` rejects a mismatch — safety by a guard elsewhere,
      one `@SkipTenancy()` from a cross-tenant device listing — and a bare
      `Error` surfaces as a 500, reporting a client mistake as a server fault.
      Read `request.tenantId`; throw `BadRequestException`. Same change already
      made in `e4fa6dc` for audit and in `0194504` for tables.
- [ ] Commit.

---

## Task AN1: `analytics` — the three filter contracts

**Files:** `src/modules/analytics/analytics.service.ts`,
`analytics.controller.ts`, `analytics.service.spec.ts`, the Postgres tier.

**This task exists because the first draft of this plan omitted analytics
entirely** — `e4fa6dc` fixed the two filter-option methods and the plan then
treated the module as done. It is not. `AnalyticsRangeFilters`,
`CashAnalyticsFilters` and `KdsAnalyticsFilters` (`analytics.service.ts:13-33`)
still declare `tenantId?`, and the raw-SQL reports drop the predicate
CONDITIONALLY BY INTERPOLATION — when the tenant is absent the clause vanishes
from the SQL text rather than failing:

- `cashSessionVariance` — `:361`, cash takings and variance, with a
  `LEFT JOIN LATERAL` over `cash_movements` (no `tenant_id` of its own) riding
  on the predicate that just disappeared;
- `cashVarianceTrend` — `:415`;
- `kdsTicketPerformance` — `:466`, placed on the line beside the genuinely
  optional `stationId` filter, which is exactly the adjacency that invites
  deleting one while tidying the other;
- `kdsSlaBreachRate` — `:497-498` AND `:539`, two independent conditionals that
  must BOTH hold, with station ids flowing from the first query into a CTE
  `VALUES` list and back out through an unscoped `kitchen_stations` join.

`marginByItem` is the reference implementation already in the tree: a required
`MarginByItemFilters`, unconditional predicates on both sides of its join, and a
controller that checks rather than casts.

- [ ] **Step 1:** Cover `cashSessionVariance` and `kdsSlaBreachRate` in the
      Postgres tier with TWO seeded tenants. The existing
      `analytics-cash-kds.postgres.spec.ts` seeds ONE, so every tenant predicate
      in it is inert and deleting them changes nothing — that suite proves the
      SQL runs, not that it is scoped.
- [ ] **Step 2:** Make the three interfaces require `tenantId`. Production needs
      no changes — all twelve construction sites already pass one — so the cost
      is ~26 call sites in `analytics.service.spec.ts`, all mechanical.
- [ ] **Step 3:** Promote the controller's `tenantOf(request)` check into
      `buildFilters` and `buildExportFilters` so the guarantee lives where the
      object is built.
- [ ] Mutation-check each predicate, commit.

---

## Task N1: Delete `setPaid`

**Decision taken:** delete it.

`OrderService.setPaid` credits `paidMinor`, flips the order to `closed`, writes
status history and frees the table — and nothing in `src/` calls it. The offline
payment path goes to `PaymentService.capturePayment`. Its only references are
three unit tests that omit the tenant.

A dead money mutator with an optional tenant is precisely the shape that shipped
unscoped three times. If it is ever needed it comes back from history, with a
required tenant from its first line.

- [ ] Delete the method and its three tests, confirm `tsc` and every suite is
      green, commit with the reasoning.

---

## Task I1: PostgreSQL 16, locally

**Decision taken:** install it.

**What it unblocks:** R1 Task 3 — the single-winner concurrency specs for
`PaymentService.closeCashSession`, `DeviceService.redeemPairingCode` and
`KdsService.getBoard` — which `requireRealConcurrency()` currently refuses
because PGlite does not contend, it diverges in silence. It also retires the
"PGlite is 18, CI is 16" caveat by making the local major version match CI.

- [ ] **Step 1:** `winget install PostgreSQL.PostgreSQL.16`. Create a database
      and record the `DATABASE_URL` in `.env.example` (never a real password in
      the repo).
- [ ] **Step 2:** Run the whole Postgres tier against it. **Every one of the 69
      tests must pass unchanged.** A divergence between PGlite and real
      PostgreSQL 16 is a finding about the tier and must be reported, not
      papered over.

      An adversarial review looked for a 16-vs-18 incompatibility in this
          repository's own SQL and found none. The candidates it checked and
          cleared: the JSONB expression index `(payload->>'revision')::int`
          (`0015_entitlement_snapshot_revision_unique.sql:18-19`), and `AT TIME
          ZONE` / `LEFT JOIN LATERAL` / `percentile_cont` / `FILTER` in the
          analytics tier — none uses 18-only syntax, and the timezone fixture uses
          the full fixed-offset name `Etc/GMT+12` rather than an abbreviation, so
          PostgreSQL 18's abbreviation-resolution change does not reach it. That is
          a reason to EXPECT a clean run, not a substitute for doing it.

- [ ] **Step 3:** Write the three concurrency specs, each calling
      `requireRealConcurrency()` in `beforeAll`, each proving a single winner
      under genuine parallel calls.
- [ ] **Step 4:** Update `CLAUDE.md`'s "What this machine can and cannot do" —
      it currently says concurrency is impossible here. Say what changed.

---

## Task I2: A git remote, and the first CI run

**Decision taken:** set it up.

`ci.yml` has never executed. Every claim this repository makes about CI is
unproven, and that has been stated honestly in commit messages all session. This
ends that.

- [ ] **Step 1: The user's action, not mine.** Create the remote repository
      (private) and provide the URL, or authorise `gh` so I can create it. I
      cannot create an account or a repository on your behalf.
- [ ] **Step 2:** `git remote add origin <url>`. **Confirm before pushing** —
      pushing publishes the entire history to an external service, and that is
      not reversible by deleting the repository afterwards.
- [ ] **Step 3:** Watch the first run. Expect real failures: the workflow has
      never executed, so its steps are as unverified as everything they were
      supposed to verify. Fix them one at a time, and do not disable a job to go
      green.
- [ ] **Step 4:** Once CI is genuinely running, the concurrency specs have a
      second home and branch protection becomes possible. Note both; do not do
      them in this task.

---

## What this plan does not do

- **It does not touch the frontends.** Deliberate: the priority chosen was
  finishing R3.
- **It does not start C2 (shifts).** It waits, and it still needs brainstorming
  before any code — the entity decision is made, the schema is not designed.
- **It does not add permission decorators to the four read routes that lack
  them.** Those are intra-tenant visibility decisions, not isolation defects,
  and changing who can see the till is a product call.
- **It does not rewrite the KDS WebSocket entitlement gaps.** Recorded, out of
  scope.

---

## Self-review

**Spec coverage.** R3 in the roadmap becomes A1/O1/P1/K1/C1/D1, one commit per
service as that plan required, with the central-admin exception already applied
in `e4fa6dc`. `setPaid` is N1. The two infrastructure items were listed in the
roadmap as "the user's call" and have now been called.

**Placeholder scan.** Every task names the specific methods, the specific
audit finding, and the specific trap. The two that carry no literal code —
P1 and K1 — name the exact predicate that must move and where it must move to.

**Type consistency.** The change is uniformly `tenantId?: string` →
`tenantId: string`, except D1, which is a split with two named methods. No
signature changes shape beyond that.

**The risk this plan is most likely to fail on**: silencing a `tsc` error with
`undefined` instead of forwarding a tenant — most acutely at `getOrderDetail`'s
ten internal call sites (O1 Step 3), a count verified by reading the file. That
is called out twice on purpose.

**What review changed, recorded so the next reader knows the plan was argued
rather than asserted.** Two adversarial passes ran before any code: one by the
author against the repository, one by an independent model.

- The rule needed a SCOPE. `tenantId?` appears in 41 files monorepo-wide and
  only twelve are cloud-api services; applied by grep it would have broken
  `apps/site-gateway`, which is correctly single-tenant by deployment.
- Exception 3 was missing: `SubscriptionService.checkExpiry()`, a cron with no
  tenant by design.
- **The conversion was syntactically impossible for most methods** — TS1016 —
  and the obvious workaround, reordering parameters, would silently bind an
  employee id to a tenant. That produced the options-object section, which
  changes how three of the tasks are done.
- **Analytics was omitted entirely** by the first draft, which mistook two
  already-fixed filter methods for the whole module. AN1 exists because of that.
- The PostgreSQL 16-vs-18 assumption was checked against this repo's actual SQL
  rather than asserted.

Four of those five would have surfaced as rework mid-implementation. The fifth —
the parameter reorder — would have surfaced as a cross-tenant write that
type-checks.
