# Client-supplied tenant: revised after Sol's adversarial review

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans.

**Status:** REVISION 2. Sol reviewed the first plan adversarially and found 15
objections, verified independently before this rewrite. The first build attempt
was stopped after objection #1 landed — it invalidated the plan's central
premise. This version incorporates every objection Sol raised and I confirmed.

## What changed and why

**Objection #1 was the load-bearing one.** `TenancyGuard`
(`apps/cloud-api/src/common/guards/tenancy.guard.ts`) is registered as a global
`APP_GUARD` and runs on every route that does not carry `@SkipTenancy()`. It
already collects every client-supplied tenant selector — `x-tenant-id` header,
`query.tenantId`, `params.tenantId`, `body.tenantId` — and throws
`ForbiddenException` on the first one that does not equal `request.tenantId`.
This was verified by reading the guard and its registration directly, not taken
on Sol's word.

**This means the six "client-tenant" handlers the original plan led with are
NOT currently exploitable for cross-tenant access.** A mismatched value 403s
before the controller runs. A matching value is redundant, not dangerous. The
original plan's premise — "client-supplied tenant is a live leak, reject it
with 400" — was wrong for this class, and the planned 400-rejection helper
would have DUPLICATED a check the guard already performs, which was itself
objection #11.

**The real, unguarded severity is narrower and worse than six read leaks.**
`location.controller.ts` and `legal-entity.controller.ts`'s `findById`,
`update` and `delete` handlers take `@Param('id')` and NOTHING else — no
tenant selector at all. `TenancyGuard`'s selector list is empty for these
requests, so it has nothing to check and passes them straight through. The
service methods (`LocationService.findById(id)`, `.update(id, data)`,
`.delete(id)`) carry no tenant predicate either. **Any authenticated user of
any tenant can read, edit or delete any other tenant's location or legal
entity by id.** A legal entity carries the tax identity a fiscal receipt is
issued under. This is Tier 1 below, and it is the part that actually matters.

Sol also found, and I independently confirmed by reading the files:

- `pos-web` (`stores/catalog.ts`, `stores/cart.ts`) sends `?tenantId=` to
  `/locations`, `/catalog/categories`, `/catalog/products` — a caller the
  original plan's Task 5 (admin-web only) never touched.
- `OwnerService` calls `locationService.findById(id)` **four times** with no
  tenant argument, and every call site ALREADY has its own `tenantId` in scope
  (it does a read-then-JS-compare afterwards:
  `if (!location || location.tenantId !== tenantId) throw NotFoundException`).
  Once the service is scoped in SQL, these call sites simplify — pass the
  tenant through, drop the redundant JS check.
- `payment.controller.ts`'s `listMethods` passes `query.tenantId` straight to
  the service — the hook missed it because it binds via a DTO class
  (`@Query() query: ListPaymentMethodsDto`) rather than
  `@Query('tenantId')`, which is outside the hook's current pattern. Every
  OTHER handler in that file explicitly overrides a body `tenantId` with
  `request.tenantId`, with a comment explaining why — this one slipped through
  the same discipline that caught the rest.
- The `default/:tenantId` route duplicates a check the guard already performs.
  Resolution: drop the path segment. `GET legal-entities/default` reads
  `request.tenantId`; no bespoke Forbidden check needed, no duplication.
- `ValidationPipe` is global with `forbidNonWhitelisted: true`
  (`main.ts:176`). Once `tenantId` is removed from a body DTO, a client that
  still sends it gets a 400 **for free**, from the pipe — no bespoke rejection
  code needed for the body-DTO cases. For bare `@Query('tenantId')` params
  (no DTO class), there is no such free rejection; removing the parameter just
  means the extra query key is silently unused, which is fine because
  `TenancyGuard` already validated it upstream regardless of what the
  controller reads.
- Swagger metadata (`@ApiQuery({ name: 'tenantId', ... })`, DTO
  `@ApiProperty` tenant fields) must be removed in the same commit as the
  parameter — otherwise the generated docs keep telling clients to send
  something the server no longer reads.
- The hook has a **provable vacuous-pass bug**: `relativeModulePath()` only
  matches a path containing `/apps/cloud-api/src/modules/`; a relative path
  returns `null` and the hook exits 0 with empty output — silently, not as a
  finding. Reproduced directly: a relative-path payload produced exit 0 with
  empty stdout, while the same file with an ABSOLUTE path produced three
  warnings. Any verification step in this plan (or anywhere else) that checks
  the hook's exit code instead of asserting on stdout CONTENT with an absolute
  path is a vacuous pass — this is the same failure shape as observation
  `0016` (a silent zero is a claim about the instrument until proven
  otherwise), arriving through my own tooling this time.
- `git status` clean cannot be asserted against the whole worktree — it
  already carries untracked `CLAUDE.local.md` unrelated to this change. Any
  "confirm clean" step must scope to the specific paths this plan touches.

**Deliberately NOT in scope, because a blanket policy would break real
callers** (Sol's objection #6, confirmed): `site-gateway`'s unauthenticated
`GET /entitlements/current/:tenantId` (`@SkipTenancy`), `sync/events` (device
guard authenticates the tenant claim before the service compares it),
`POST /auth/login` and `/employees/verify-pin` (no authenticated tenant exists
yet — that is the point of those routes), central-admin routes (deliberately
cross-tenant under `CentralAuthGuard`), and `inventory/*` (already out of
scope per the original plan — those controllers already read
`request.tenantId` and ignore the redundant query param).

---

## Global Constraints (unchanged)

- **Never fake success.** A step not run is reported as not run.
- **Tenant-scope every query. Client-supplied ids are not authorization** —
  even where `TenancyGuard` already defends the request, the SERVICE layer
  must not depend on the guard as its only defence. Defence in depth, stated
  explicitly per Task 3/4's mutation results.
- **Money is integer minor units. Serbian for user strings, English for code
  comments.**
- Build `packages/module-registry`, `packages/contracts`,
  `packages/entitlement-contracts` before cloud-api tests/tsc.
- **Never run `drizzle-kit generate`.**
- **Do not push, merge, or create a remote.** Default branch `master`.
- **No `jq` on this machine.** Use Node for JSON.
- TS1016: `@Req()` first, ahead of optional `@Query()`, in CONTROLLERS only —
  safe there because Nest injects by decorator. NEVER reorder a SERVICE
  method's parameters for this reason — audit positional callers (Task 4
  Step 0) before changing any service signature; use an options object where
  ambiguity is possible.

---

## Task 2: The tenant-source helper (revised scope)

**Files:** `apps/cloud-api/src/common/tenant/tenant-of.ts` + spec.

No 400-rejection logic — the guard already performs that check upstream. The
helper's only job: read `request.tenantId` and throw if `TenancyGuard` never
established one (defence in depth — a route that should never be reachable
without it fails loudly rather than silently proceeding with `undefined`).

- [ ] **Step 1:** Write the failing test: throws `UnauthorizedException` (not
      `BadRequestException` — there is no client-side bad input here, the
      precondition is server-side: the guard chain did not run as expected)
      when `request.tenantId` is absent; returns the value otherwise.
- [ ] **Step 2:** Run, confirm it fails for the right reason.
- [ ] **Step 3:** Implement. Three controllers already carry a private
      `tenantOf(request)` (analytics, audit, kds) — if this helper subsumes
      them, say so in the commit message and do not add a fourth spelling
      without justification; if their shape differs meaningfully, say why this
      one does not replace them.
- [ ] **Step 4:** Run, pass. Commit.

---

## Task 3: Tier 1 — the unguarded handlers (do this first, it is the actual risk)

**Files:**
`apps/cloud-api/src/modules/tenant/location.controller.ts`,
`apps/cloud-api/src/modules/tenant/location.service.ts`,
`apps/cloud-api/src/modules/tenant/legal-entity.controller.ts`,
`apps/cloud-api/src/modules/tenant/legal-entity.service.ts`,
new spec files for each service (none currently exist — Sol's objection #8:
"run the spec" is not an instruction until a spec exists).

- [ ] **Step 0: Caller graph.** Before touching either service's signature,
      grep every call site of `locationService.` and `legalEntityService.`
      across the whole repo (not just the three controllers — Task 1's audit
      was controller-scoped and Sol's objection #9 is exactly this gap).
      `OwnerService` is confirmed: 4 calls to `findById(id)`, each with its own
      `tenantId` already in scope. Find any others. List them all before Step
      1.
- [ ] **Step 1: Write failing specs first**, one file per service
      (`location.service.spec.ts`, `legal-entity.service.spec.ts` if they
      don't exist — check first, do not overwrite). Cross-tenant fixture: two
      tenants, one row each. Assert tenant A's `findById`/`update`/`delete`
      against tenant B's row id: `findById` returns `undefined`/throws (match
      the codebase's existing not-found convention), `update`/`delete` affect
      zero rows and the row's ORIGINAL data is unchanged afterward (assert the
      ROW, not just the return value — this codebase's house rule from every
      earlier mutator fix this session).
- [ ] **Step 2:** Run, confirm they fail (the services are currently
      unscoped, so a cross-tenant `findById` currently SUCCEEDS — that is the
      failure being proven).
- [ ] **Step 3:** Scope both services. `findById(id, tenantId)` — required,
      unconditional predicate. `update`/`delete`: the tenant goes INTO the
      mutating statement's own WHERE (claiming update/delete), following
      `PaymentService.closeCashSession`'s house style — do not read-then-write.
- [ ] **Step 4:** Update the two controllers: `@Req() request` first (TS1016),
      pass the helper's tenant to every service call. `findAll` and `create`
      also lose their client-tenant parameter here (Tier 2 work, but same
      files — do it in the same pass rather than touching these files twice).
      `create`'s DTO (`CreateLocationDto`, `CreateLegalEntityDto`) loses its
      `tenantId!` field; the service takes tenant as a separate argument.
      `findAll`'s `@Query('tenantId')` is deleted (no rejection code needed —
      the guard already validated it).
      `findDefault`: drop the `:tenantId` path segment entirely — route
      becomes `GET legal-entities/default`, reads the helper.
- [ ] **Step 5:** Fix every caller found in Step 0 (OwnerService's four
      `findById` calls: pass the tenant already in scope; then simplify the
      now-redundant `if (!location || location.tenantId !== tenantId) throw`
      to rely on the scoped call's own not-found behavior — but only if that
      preserves the exact same error message/type; if it doesn't, keep the
      explicit check and say why in the commit message rather than silently
      changing behavior).
- [ ] **Step 6:** Remove `@ApiQuery`/`@ApiProperty` Swagger metadata for every
      parameter removed in Step 4.
- [ ] **Step 7: Mutation-check**, separate commands, restore verified via
      `git status` scoped to the touched files only (not the whole worktree —
      Sol's objection #13):
      delete each new predicate, run the spec, confirm FAIL, restore, confirm
      clean. If a mutation survives because the controller-level removal of
      the parameter also blocks it, say so as defence in depth.
- [ ] **Step 8:** Run cloud-api `test` and `test:e2e`. Green. Commit.

---

## Task 4: Tier 2 — remove the affordance where the guard already defends

**Files:** `apps/cloud-api/src/modules/catalog/catalog.controller.ts`,
`apps/cloud-api/src/modules/catalog/catalog.dto.ts`,
`apps/cloud-api/src/modules/payments/payment.controller.ts`,
`apps/cloud-api/src/modules/payments/payment.dto.ts`.

These are NOT currently exploitable (TenancyGuard blocks a mismatch). Fixing
them is about not relying on the guard as the only layer, and about not
leaving Swagger telling clients to send a tenant the server should choose
itself.

- [ ] **Step 1:** `listTaxProfiles`, `listCategories`, `listProducts`: delete
      `@Query('tenantId')`, add `@Req()` first, use the helper. Delete the
      matching `@ApiQuery`.
- [ ] **Step 2:** `createTaxProfile`, `createCategory`, `createProduct`,
      `createModifierGroup`, `upsertPriceList`: delete `tenantId` from their
      DTOs (`CreateTaxProfileDto`, `CreateCategoryDto`, `CreateProductDto`,
      `CreateModifierGroupDto`, `UpsertPriceListDto` — check `catalog.dto.ts`
      for exact names), take it from the helper instead, pass as a separate
      service argument. Note from Task 1's original audit: this is the shape
      no `@Query`-based grep would ever find — confirm no other DTO in this
      file still carries a bare `tenantId` field after this step.
- [ ] **Step 3:** `payment.controller.ts`'s `listMethods`: change
      `this.paymentService.listMethods(query.tenantId, ...)` to
      `this.paymentService.listMethods(request.tenantId, ...)`, matching every
      other handler in this file. Remove `tenantId` from
      `ListPaymentMethodsDto` if the DTO exists solely for this query (check
      whether any other route also binds this DTO before deleting the field).
- [ ] **Step 4:** Update `catalog.e2e-spec.ts` (~17 call sites passing
      `?tenantId=`) and any payment spec touching `listMethods`. A test that
      used to assert a scoped result via a matching client tenant now asserts
      the same result via the authenticated tenant alone — **add a case with
      NO `tenantId` in the query at all**, since every current success case
      supplies one (Sol's objection #7 — a suite that only ever tested the
      matching-value path never proved the server-side predicate does
      anything).
- [ ] **Step 5:** Mutation-check the SQL-level predicates the same way as
      Task 3 Step 7.
- [ ] **Step 6:** Run cloud-api `test`, `test:e2e`. Green. Commit.

---

## Task 5: Frontend — stop sending what the server no longer reads

**Files:** `apps/admin-web/hooks/useApi.ts` + its `__tests__`,
`apps/pos-web/src/stores/catalog.ts`, `apps/pos-web/src/stores/cart.ts` + their
tests.

Not required for correctness — `TenancyGuard` accepts a matching value
harmlessly — but sending a parameter the server deliberately ignores is the
exact affordance this whole plan removes. Both apps, not admin-web alone
(Sol's objection #3).

- [ ] **Step 1:** Remove `tenantId` from admin-web's calls to
      `/locations`, `/legal-entities`, `/catalog/tax-profiles`,
      `/catalog/categories`, `/catalog/products` (the routes touched in Tasks
      3–4 only — leave `inventory/*` alone, still out of scope).
- [ ] **Step 2:** Remove it from pos-web's three call sites
      (`catalog.ts:58,61`, `cart.ts:148,200`).
- [ ] **Step 3:** Update both apps' tests asserting the old URLs/payloads.
- [ ] **Step 4:** Run each app's test suite and typecheck. Green. Commit.

---

## Task 6: Prove it, fixing the hook's own vacuous-pass bug first

- [ ] **Step 1: Fix `check-tenant-scoping.mjs` before using it as proof.**
      `relativeModulePath()` silently returns `null` (exit 0, no output) for
      any path that does not contain `/apps/cloud-api/src/modules/` —
      including a plain repo-relative path. This is reproducible right now.
      Either (a) the hook already only ever receives absolute paths from the
      harness in production, in which case add a comment explaining why the
      relative-path case is not a live risk and add a case to
      `check-tenant-scoping.cases.json` asserting the CURRENT behavior so a
      future change to the harness's path convention is caught, or (b) if
      there is any real path by which a relative path could reach it, make it
      resolve relative to the repo root before matching. Decide which and
      justify it in the commit message — do not silently patch without
      recording which is true.
- [ ] **Step 2:** Re-run the survey from R4 (every controller/service in
      `apps/cloud-api/src/modules/` through the hook) using **absolute
      paths**, asserting on **stdout content**, not exit code. Expected: zero
      findings across the files touched in Tasks 3–4. Any remaining finding is
      either unfixed or a false positive that must be argued explicitly.
- [ ] **Step 3:** Update `check-tenant-scoping.cases.json`: the LIVE controls
      for `location.controller`, `legal-entity.controller`,
      `catalog.controller` that currently assert `warn` must become `silent`
      (the defect is fixed) — and per the original R4 plan's own rule, convert
      each to a FIXTURE reproducing the pre-fix shape, so the rule keeps a
      positive control once the live specimen is gone (this is the same
      "detector with no specimen left" failure as observation `0016`, and it
      is exactly what would happen here if this step is skipped).
- [ ] **Step 4:** Run `node .claude/hooks/run-cases.mjs .claude/hooks/check-tenant-scoping.mjs .claude/hooks/check-tenant-scoping.cases.json`.
      All green.
- [ ] **Step 5:** Full verification, reported honestly per finding: package
      builds, `tsc`, cloud-api `test`/`test:e2e`/`test:postgres`, admin-web and
      pos-web tests/typecheck.
- [ ] **Step 6:** Write the closing report:
      what Tier 1 fixed (the actual vulnerability), what Tier 2 fixed
      (defence in depth, not an active leak — state this distinction
      explicitly, do not conflate severities), every mutation run and its
      result, every caller-graph fix (OwnerService et al.), what remains
      explicitly out of scope and why. Commit.

---

## Logged for later, not this plan

- The hook's `CLIENT_TENANT` pattern only matches `@Query('tenantId')` /
  `@Param('tenantId')` literals — it does not follow a DTO class to see
  whether one of ITS properties is `tenantId` (this is exactly how
  `payment.controller.ts`'s `listMethods` slipped past it). Extending the hook
  to follow a `@Query() x: SomeDto` binding into the DTO's own file is a
  separate, cross-file change with its own false-positive risk and belongs in
  its own reviewed change, not bolted onto this build.
- `inventory/*` still sends a redundant `?tenantId=` the server ignores.
