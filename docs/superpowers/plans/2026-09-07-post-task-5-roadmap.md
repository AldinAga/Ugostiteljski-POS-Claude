# What to do after Task 5 — Ordering Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task.
> Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Finish the local database tier's remaining work, then close the
tenant-scoping defect class that writing that tier exposed — before it produces
a third instance.

**Architecture:** No new infrastructure. The PGlite tier built in
`2026-09-07-pglite-local-database-tier.md` is the instrument; everything below
either uses it or removes the affordance that let the defects it found exist.

**Tech Stack:** unchanged — Jest, Drizzle ORM 0.33, PGlite 0.5.8, NestJS 10.

**Spec:** `docs/superpowers/plans/2026-09-07-pglite-local-database-tier.md`
(Tasks 5 and 6 carry over unchanged) and observation `0011` in the task-observer
log, whose two review heuristics produced the audit below.

## Global Constraints

- **Never fake success.** A tier that cannot run must skip loudly.
- **Tenant-scope every query.** Client-supplied ids are not authorization.
- **Money is integer minor units.** Never floats.
- **Serbian for user-facing strings, English for code comments.**
- **Before running cloud-api's tests or `tsc`**, build `packages/module-registry`,
  `packages/contracts` and `packages/entitlement-contracts`.
- **Do not push or merge without being asked.** Default branch is `master`.
- **Every scoping change is mutation-checked**: delete the predicate, run the
  spec, confirm it fails, restore, confirm `git status` is clean. Mutate and run
  as separate commands — a chained restore can fire before the run and report a
  survivor that never faced the mutation (observation `0010`).

---

## The audit this plan is built on

Task 4 found two unscoped endpoints by writing tests for a handful of read
paths. That raises the obvious question — how many more are there — and
observation `0011` prescribes two greps to answer it. Both were run.

**Heuristic 1: which tables have no `tenant_id` column?** Scoping cannot be a
column predicate there, so nothing looks absent when it is missing.

- 41 tables carry `tenant_id`. 23 do not.
- Of those 23, most are child rows reached only through a scoped parent
  (`order_items`, `payment_allocations`, `cash_movements`,
  `purchase_order_lines`, `stock_*_lines`, `production_ticket_items`,
  `order_status_history`, `order_item_modifiers`, `product_variants`,
  `modifiers`, `product_modifier_groups`, `price_list_items`,
  `employee_roles`), or global reference data (`plans`, `permissions`,
  `role_permissions`, `entitlement_public_keys`), or deliberately cross-tenant
  (`tenants`, `central_admin_users`), or anonymous ingest (`crash_reports`).
- **Two hang off a location and are read directly: `areas` and `tables`.**
  `areas` was the leak fixed in Task 4. `tables` is the same shape, unfixed.

**Heuristic 2: which handlers read a client-supplied scoping id and never the
authenticated principal?**

Four hits. Three are `analytics.controller.ts`, which is a false positive — the
tenant reaches the service through `buildFilters(query, request)`, so the grep
does not see it on the handler line. The fourth is real:
`tenant/table.controller.ts :: findAll(@Query('areaId') areaId?)`.

**Heuristic 3, added by what the first two showed: which tenant-owned service
mentions `tenantId` nowhere at all?** Exactly one:
`tenant/table.service.ts`. Every other service in that list is legitimately
tenant-free — central-admin operates across tenants by design, plans and
permissions are global, and crypto/storage/metrics are infrastructure.

Three independent greps converge on the same file. That is the strongest signal
this audit produced, and it is why R2 leads.

---

## Ordering, and why this order

1. **Task 6** — carries over from the PGlite plan; it is the last piece of the
   tier and it is small.
2. **R2 — `tables` scoping.** A known, located, cross-tenant WRITE on the POS
   hot path. It leads everything after Task 6 because it is a live defect, not
   a hardening measure.
3. **R3 — remove the affordance.** 62 `tenantId?` parameters across 12 services
   are what let R2 and both Task 4 leaks exist. Fixing instances without fixing
   the shape guarantees a fourth.
4. **R4 — automate the audit.** The greps above found every defect in this
   plan. They should run on every controller change, not when someone
   remembers.
5. **C2 — shifts.** Feature work, and the only item here that is not
   remediation. It waits because a cross-tenant write outranks a new entity.

Still blocked, unchanged: **R1 Task 3 (concurrency)**. See "What this plan does
not do".

---

## Task 6: Notification delivery invariants (carried over)

**Files:** Create `apps/cloud-api/test/postgres/notification-invariants.postgres.spec.ts`

Assert against real rows what is currently asserted against doubles on both
sides of the queue:

- a webhook delivery lands with `employee_id` NULL, and exactly one row per
  event rather than one per matched employee — the duplicate-delivery failure
  that `0021`'s design comment exists to prevent;
- the endpoint lookup is tenant-scoped in SQL (this is the webhook half of Task
  4, deliberately deferred to here);
- no terminal delivery row carries both `sent_at` and `failed_at`, and none is
  left `queued` — the reconciliation rule from CLAUDE.md, asserted against rows
  for the first time.

The endpoint-scoping assertion must be mutation-checked like every other in
Task 4. The `employee_id IS NULL` one needs a non-vacuity guard: assert the
event produced a delivery at all before asserting anything about its shape,
or an event that dispatched nothing passes it (observation `0008`).

- [ ] Write it, mutation-check the scoping predicate, commit.

---

## Task R2: `tables` is scoped by nothing

**Files:**

- Modify: `apps/cloud-api/src/modules/tenant/table.service.ts`
- Modify: `apps/cloud-api/src/modules/tenant/table.controller.ts`
- Test: `apps/cloud-api/test/postgres/tenant-isolation.postgres.spec.ts` (extend)

`TableService` has no `tenantId` in any method: `create`, `findById`,
`findByArea`, `findByStatus`, `updateStatus`, `update`, `delete`. Like `areas`,
`tables` has no `tenant_id` column — it reaches the tenant through
`areas → locations`, two hops, which is why nothing looked missing.

`updateStatus` is the one that makes this urgent. Table occupancy is written
from the POS on every seat and clear, so this is not only a cross-tenant read
but a cross-tenant WRITE on a hot path: one tenant can flip another tenant's
tables between free and occupied.

Apply the same remedy as `areas`, for the same stated reasons:

- `tenantId` **required** on every method, so a caller that omits it fails to
  compile;
- scoping as a subquery, not a join, so response shapes are unchanged — here
  the subquery is two hops (`tables.areaId IN (select areas.id ... join
locations on tenant)`);
- `create` must scope its `areaId` existence check, since that lookup IS the
  authorization check — unscoped it confirms only that the area exists.

- [ ] **Step 1: Extend the fixture.** `seedTenant()` in the isolation spec
      already creates an area per tenant; add one table to it and return its id.
- [ ] **Step 2: Write the failing assertions** — one per method, in the shape
      Task 4 established: ask tenant A for tenant B's row, by B's own id.
      `updateStatus` and `delete` assert the ROW afterwards, not the return
      value, since both return nothing either way.
- [ ] **Step 3: Run** — expected: compile errors on the new arguments, exactly
      as the `areas` fix behaved. That is the failing state.
- [ ] **Step 4: Implement**, controller included.
- [ ] **Step 5: Mutation-check each path**, one command per mutation.
- [ ] **Step 6: Commit.**

---

## Task R3: Make the unscoped call impossible to write

**Files:** the 12 services carrying `tenantId?: string` — `analytics`, `audit`,
`auth/employee`, `auth/role`, `catalog`, `central-admin/central-audit`,
`central-admin/central-device`, `central-admin/central-location`, `devices`,
`kds`, `orders`, `payments` — plus their callers.

62 occurrences. Optional is what let all three defects in this plan exist: the
parameter was introduced optional so existing callers kept compiling, and the
callers were then never updated. Nothing failed.

**This task is not a sweeping rename.** Do it service by service, each its own
commit, each verified:

- [ ] For each service, make `tenantId` required on every method that reads or
      writes a tenant-owned row.
- [ ] `tsc` then names every caller that omits it. Each one is either a real
      caller to fix, or a test to update — **read which before changing it.**
      A caller that cannot supply a tenant is a finding, not a compile error to
      silence.
- [ ] Add the read path to `tenant-isolation.postgres.spec.ts` and
      mutation-check it before moving to the next service.
- [ ] Commit per service, naming in the message any caller that turned out to
      be a real gap.

**Deliberate exception:** the `central-admin/*` services operate across tenants
by design. They appear in the list because they take `tenantId?` as a FILTER,
not as authorization. Do not make those required — instead, add a comment
saying which it is, because that ambiguity is what makes the grep noisy for the
next person.

---

## Task R4: Run the audit automatically

**Files:** Create `.claude/hooks/check-tenant-scoping.mjs` and its
`.cases.json`; register in `.claude/settings.json`.

Heuristics 2 and 3 above found every defect in this plan, in seconds. They
should not depend on someone thinking to run them.

PostToolUse on Write/Edit under `src/modules/**/*.controller.ts`: warn when a
handler references a client-supplied scoping id (`locationId`, `areaId`,
`tableId`, `warehouseId`, `stationId`) and does not reference `request.tenantId`
anywhere in its body.

Two things this hook must get right, both learned the hard way here:

- **It must be a Node script, not a `jq` pipeline.** There is no `jq` on this
  machine; the standard hook examples would be silently inert (observation
  `0005`).
- **It must have negative controls in a `.cases.json`, run by
  `run-cases.mjs`.** The drizzle-generate hook matched its own documentation
  and blocked a commit about itself (observation `0004`). This one will see
  `analytics.controller.ts` — a known false positive — and must have a case
  proving how it treats it.

Warn, do not block: the analytics false positive is legitimate code, and a hook
that blocks legitimate code gets disabled.

- [x] Write the hook, write the cases including the analytics false positive,
      run the cases, register, commit.

---

## Task C2: Shifts as their own entity with a roster

The decision is made — a shift is a separate entity with a schedule, not a
column on cash sessions. The plan is not written.

**This task starts with `superpowers:brainstorming`, then
`superpowers:writing-plans`, not with code.** It needs a schema design
(shift, roster, the relationship to `cash_sessions` and `employees`), a
migration in the hand-written house style, and a decision about what happens to
an open shift when a cash session closes. Guessing any of those in an
implementation session is how a migration gets written twice.

- [x] Brainstorm, then write `docs/superpowers/plans/YYYY-MM-DD-c2-shifts.md`.
      Done as `docs/superpowers/plans/2026-09-14-c2-shifts.md`. Implementation
      (the migration, service, controller and Postgres-tier spec that plan's
      own four tasks describe) is separate and not started.

---

## What this plan does not do

- **It does not unblock concurrency (R1 Task 3).** `closeCashSession`,
  `redeemPairingCode` and `KdsService.getBoard` still need a database that
  contends, and PGlite diverges silently instead — which is why
  `requireRealConcurrency()` refuses them. **There is a way to unblock it
  locally:** installing PostgreSQL 16 natively on Windows would both permit
  those specs and make local runs match CI's major version, retiring the
  "PGlite is 18, CI is 16" caveat. That is a decision for the user, not
  something to assume.
- **It does not make CI run.** No git remote exists, so `ci.yml` has still
  never executed. Nothing in this plan depends on it, and nothing in it should
  be reported as CI-verified.
- **It does not touch the frontends.** The design pass is complete and
  unrelated.

---

## Self-review

**Spec coverage.** The PGlite plan's Task 6 carries over verbatim. Its Tasks
1–5 are done or in progress. R1 Task 3 remains explicitly deferred with the
guard that enforces the deferral, plus a named way out. C1 is finished by Task 5. C2 is unchanged and correctly routed to brainstorming rather than
implementation.

**Placeholder scan.** R2 names every affected method and the exact two-hop
subquery shape. R3 names all 12 services and the exception. R4 names the
matcher, the two failure modes it must avoid, and the specific false positive
it must have a case for. Task 6 names each invariant and which observation's
trap applies. C2 deliberately carries no implementation steps — writing them
before the schema decision is what this plan is trying to avoid.

**Type consistency.** R2 mirrors the signatures the `areas` fix already
established (`method(id, ..., tenantId: string)`), so the two files read the
same. R3 changes `tenantId?: string` to `tenantId: string` and changes nothing
else about any signature.
