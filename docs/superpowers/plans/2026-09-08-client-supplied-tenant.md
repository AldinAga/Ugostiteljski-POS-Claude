# Client-supplied tenant: remove the affordance across the stack

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans.

**Goal:** No route in `cloud-api` accepts the tenant from the client, and
`admin-web` stops sending it. A request that still carries `?tenantId=` is
**rejected with 400**, not silently ignored.

**Architecture:** R3 made every service REQUIRE a `tenantId`, which closed the
shape where a caller could OMIT the tenant. It cannot see a caller that supplies
the WRONG one. Six handlers pass the client's value into a correctly-scoped
service, and `admin-web/hooks/useApi.ts` is where that value comes from. This
plan removes both ends in one commit, because removing either alone leaves the
other broken.

**Tech Stack:** NestJS 10, Jest, React Query (admin-web), TypeScript.

**Spec:** this file. The audit that found it:
`docs/superpowers/plans/2026-09-07-post-task-5-roadmap.md`.

## Global Constraints

- **Never fake success.** If a suite cannot run, say so. Never report a
  mutation as survived without showing the run that survived it.
- **Tenant-scope every query. Client-supplied ids are not authorization.**
- **Money is integer minor units.**
- **Serbian for user-facing strings, English for code comments.**
- **Before running cloud-api's tests or `tsc`**, build `packages/module-registry`,
  `packages/contracts` and `packages/entitlement-contracts`.
- **Never run `drizzle-kit generate`** — a PreToolUse hook refuses it.
- **Do not push, do not merge, do not create a remote.** Default branch `master`.
- **There is no `jq` on this machine.** Use Node for any JSON work.
- **TS1016** — a required parameter cannot follow an optional one. When adding
  `@Req()` to a handler that already has an optional `@Query()`, put `@Req()`
  FIRST. This reordering is safe **in Nest controllers and nowhere else**: Nest
  injects handler parameters by decorator, never positionally, and nothing calls
  a handler directly. Never reorder a service method's parameters to dodge
  TS1016 — use an options object there.

---

## Task 1: Audit all three controllers, not only the six flagged handlers

**Files (read):** `apps/cloud-api/src/modules/tenant/location.controller.ts`,
`apps/cloud-api/src/modules/tenant/legal-entity.controller.ts`,
`apps/cloud-api/src/modules/catalog/catalog.controller.ts`.

The hook `.claude/hooks/check-tenant-scoping.mjs` flagged six handlers. **It
cannot see a third shape**: a handler that takes NO tenant and NO scoping id at
all, e.g. `findById(@Param('id') id: string)` calling `service.findById(id)`.
There is no client-supplied id to notice and no scoping id to miss, so the hook
is silent while the row is fetched by id across every tenant.

- [ ] **Step 1:** List EVERY handler in the three controllers with: its
      parameters, what it passes to the service, and whether the service method
      it calls requires a tenant. Write this to
      `docs/superpowers/plans/client-tenant-handler-audit.md`.
- [ ] **Step 2:** Mark each handler as one of: **client-tenant** (takes it from
      query/param), **unscoped** (passes no tenant at all), or **correct**.
- [ ] **Step 3:** Commit the audit. No code changes yet.

**Do not skip to fixing.** The six are known; the point of this task is the ones
that are not.

---

## Task 2: The rejection helper

**Files:** create `apps/cloud-api/src/common/tenant/reject-client-tenant.ts`;
test alongside it.

One helper, not six inline checks — six copies drift, and the seventh handler
gets none.

- [ ] **Step 1: Write the failing test first.** It must assert: a request whose
      query carries `tenantId` throws `BadRequestException`; a request without
      it returns `request.tenantId`; a request where `TenancyGuard` never
      established `tenantId` throws (do NOT return `undefined` — a helper that
      can return undefined re-creates the optional-tenant defect this plan
      exists to remove). The message is Serbian.
- [ ] **Step 2:** Run it, confirm it fails for the right reason.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run, confirm pass. Commit.

The helper takes the request and returns the authenticated tenant id. Suggested
shape, adjust if the codebase has a better convention — three controllers
already carry a private `tenantOf(request)`, and **if this helper subsumes
those, say so rather than adding a fourth spelling**.

---

## Task 3: cloud-api — the six client-tenant handlers

**Files:** the three controllers; `apps/cloud-api/src/modules/catalog/catalog.e2e-spec.ts`
(~17 call sites); any other spec the change breaks.

- [ ] **Step 1:** For each handler: delete the `@Query('tenantId')` /
      `@Param('tenantId')` parameter, take `@Req() request` (FIRST in the list,
      per TS1016 above), and pass the helper's result to the service.
- [ ] **Step 2:** For routes whose PATH contains `:tenantId`
      (`legal-entities/default/:tenantId`), the path segment itself is the
      client-supplied tenant. **Decide and state which**: change the route to
      drop the segment, or keep it and compare against the authenticated tenant,
      throwing `ForbiddenException` on mismatch — which is what
      `SubscriptionController.getCurrent` already does. Do not leave it reading
      the segment.
- [ ] **Step 3:** Update every broken spec. A spec that passed a `tenantId`
      query now asserts the 400.
- [ ] **Step 4:** Run `pnpm --filter @ugostiteljski-pos/cloud-api test` and
      `test:e2e`. Both green.
- [ ] **Step 5: Mutation-check.** For each handler, delete the tenant predicate
      the change introduced, run the spec, confirm it FAILS, restore, confirm
      `git status` clean. **Mutate and run as SEPARATE commands** — a chained
      restore can fire before the run and report a survivor that never faced the
      mutation. If a mutation survives because another layer also blocks it,
      that is defence in depth: say so explicitly, do not quietly drop it.
- [ ] **Step 6:** Commit.

---

## Task 4: cloud-api — the unscoped handlers Task 1 found

**Files:** as identified in Task 1.

- [ ] **Step 1:** Scope each one. Same mutation discipline as Task 3 Step 5.
- [ ] **Step 2:** Where a service method still accepts an optional tenant,
      make it required — the R3 rule.
- [ ] **Step 3:** Tests, then commit.

---

## Task 5: admin-web stops sending the tenant

**Files:** `apps/admin-web/hooks/useApi.ts`,
`apps/admin-web/hooks/__tests__/useApi.identity.test.tsx`, and any other test
asserting a URL with `tenantId=`.

- [ ] **Step 1:** Remove `?tenantId=` from the calls to the routes changed in
      Tasks 3 and 4. **Only those routes.** `inventory/*` also sends it; those
      controllers read `request.tenantId` already, so changing them is a
      separate decision — leave them and list them at the end.
- [ ] **Step 2:** Update the tests to assert the new URLs.
- [ ] **Step 3:** Run admin-web's suite and its typecheck. Green.
- [ ] **Step 4:** Commit.

---

## Task 6: Prove it with the hook, then report

- [ ] **Step 1:** Run the audit hook over every controller and service:
      feed each file as a `{"tool_name":"Write","tool_input":{"file_path":...}}`
      payload to `.claude/hooks/check-tenant-scoping.mjs`. Expected: **zero
      findings**. If any remain, they are either unfixed or a false positive
      that must be argued, not silenced.
- [ ] **Step 2:** Run the hook's own control suite —
      `node .claude/hooks/run-cases.mjs .claude/hooks/check-tenant-scoping.mjs .claude/hooks/check-tenant-scoping.cases.json`.
      **Three cases are LIVE controls asserting that `location.controller`,
      `legal-entity.controller` and `catalog.controller` DO warn.** After this
      plan they must not. Convert each to a fixture reproducing the shape as it
      reads today, so the rule keeps a positive control once the live specimen
      is gone. A rule with no specimen left cannot be shown to fire, and zero
      findings then reads identically to a broken regex.
- [ ] **Step 3:** Full verification: package builds, `tsc`, cloud-api `test`,
      `test:e2e`, `test:postgres`, admin-web tests. Report each result, honestly,
      including anything that fails for unrelated reasons.
- [ ] **Step 4:** Commit.

---

## Out of scope

`inventory/*` routes that send a redundant `?tenantId=` the server ignores;
creating a remote; pushing; the KDS `claimAndRaiseCriticalCrossings` subquery.
