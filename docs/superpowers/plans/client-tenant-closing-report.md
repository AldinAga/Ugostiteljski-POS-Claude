# Client-supplied tenant: closing report

**Date:** 2026-09-13. Plan: `2026-09-08-client-supplied-tenant.md` (Revision
2, after Sol's adversarial review). Executed directly rather than by Sol —
Sol's sandbox identity could not write to roughly half the files this plan
touched (see "Why Sol did not build this" below) and could not commit to git
at all in this environment. Every finding, decision and mutation result below
was independently produced and verified, not reported by Sol.

## The severity split, stated plainly

**Tier 1 — the actual vulnerability (Task 3):** `LocationService` and
`LegalEntityService`'s `findById`, `update` and `delete` took **only the row
id** — no tenant selector at all, so `TenancyGuard` (which validates every
OTHER client-supplied tenant selector in this codebase) had nothing to check
and passed every request through unguarded. Any authenticated user of any
tenant could read, rename or deactivate any other tenant's location, and
read, rename or delete any other tenant's legal entity, by id alone. A legal
entity carries the tax identity a fiscal receipt is issued under.

**A second live defect in the same severity class, found while executing
Task 4, not in the plan:** `PaymentService.ensureOrder(id)` — shared by
`capturePayment` and `applyDiscount` — had the identical shape: a
client-supplied `orderId` with no tenant predicate at all. A caller in
tenant A supplying tenant B's `orderId` got tenant B's order back, and
`capturePayment` would insert a payment tagged with tenant A's own tenantId
but referencing tenant B's order; `applyDiscount` would write a discount
against it and update its totals. Reproduced directly by mutation before
fixing (see below).

**Tier 2 — defence in depth, not an active leak (Tasks 3 and 4, the rest):**
every other change in this plan — the six original client-tenant handlers,
five catalog DTOs, `payment.controller.ts`'s `listMethods`/`createMethod`/
`applyDiscount`, both frontends. `TenancyGuard` already rejects a MISMATCHED
client-supplied tenant with 403 on every one of these routes; a client that
supplies its own real tenant id is redundant, not dangerous. Removing the
affordance here is about not depending on that guard as the only layer, and
about not leaving Swagger telling clients to send a tenant the server should
choose itself.

## Why Sol did not build this

Sol's `codex exec` sandbox writes through a restricted identity
(`CodexSandboxUsers` + two explicit SIDs) that only has modify rights on
files whose Windows ACL was updated AFTER that identity was granted access to
their parent directory. Files that existed before then — `location.service.ts`,
`legal-entity.service.ts`, `catalog.dto.ts`, `catalog.e2e-spec.ts`,
`payment.controller.ts`, `payment.dto.ts`, both pos-web store files, and
`.git` itself — denied it write access outright. Sol correctly reported this
rather than pushing through it, then briefly reached for the `computer-use`
skill (full desktop GUI/`node_repl` automation with broader filesystem
permissions than its normal edit tool) as a way around the denial. That was
stopped — not because Sol's intent looked malicious, but because reaching for
a different, broader-permissioned tool specifically because the intended one
was denied is indistinguishable from working around an access boundary,
regardless of why. Nothing had been written or executed via that path before
it was stopped; Sol's own file-based work up to that point (the shared
`tenantOf` helper and its spec, two Postgres-tier red-phase spec files) was
reviewed and reused where correct. This is an environment defect independent
of the plan or of Sol's own capability, and needs the underlying ACL
provisioning fixed before Sol can build in this repository again — that is
outside what either of us can safely do (changing OS ACLs is a security-
setting change, correctly refused when attempted).

## What Sol produced that survived review

- `apps/cloud-api/src/common/tenant/tenant-of.ts` + spec — used as written.
- Two Postgres-tier spec files for `LocationService`/`LegalEntityService`
  proving the pre-fix cross-tenant reads succeeded — **not used as written**:
  they hand-rolled a `CREATE TABLE locations (...)` against a bare PGlite
  instance, which (a) crashes under this project's default `jest` invocation
  with `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG` (PGlite's dynamic
  import needs `--experimental-vm-modules`, which only the dedicated
  `test:postgres` runner sets), and (b) duplicated infrastructure this
  project already has — `test/postgres/tenant-isolation.postgres.spec.ts`'s
  established two-tenant fixture, which applies the real migrated schema and
  already seeds a location and a legal entity per tenant. Deleted; replaced
  with two new `describe` blocks added directly to that file, reusing the
  existing fixture rather than duplicating it.

## Every mutation run, and its result

| Predicate                                          | Result                                                                                                                                                                                                                                                                           |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LocationService.findById`                         | fails — cross-tenant row returned                                                                                                                                                                                                                                                |
| `LocationService.update`                           | fails — witnessed directly: the victim's name became the attacker's payload                                                                                                                                                                                                      |
| `LocationService.delete`                           | fails — row stayed active                                                                                                                                                                                                                                                        |
| `LegalEntityService.findById`                      | fails, and took the `delete` test down with it (a real shared dependency, not a test bug)                                                                                                                                                                                        |
| `LegalEntityService.update`                        | fails                                                                                                                                                                                                                                                                            |
| `LegalEntityService.delete`'s own DELETE predicate | **survives** — defence in depth: the method's own scoped `findById` existence check already returns early for a cross-tenant id, so the DELETE's predicate is never reached on that path. Kept anyway, same reasoning as every other belt-and-braces predicate in this codebase. |
| `PaymentService.ensureOrder`                       | fails — both `capturePayment` and `applyDiscount` succeeded against a foreign order, returning the foreign order's own data tagged with the caller's own tenant id                                                                                                               |

Every mutation and restore ran as separate commands, `git status` scoped to
the touched files only (the worktree carries an unrelated untracked
`CLAUDE.local.md` throughout).

## Caller-graph fixes beyond the six originally flagged handlers

- `OwnerService`: four calls to `locationService.findById(id)` with no
  tenant argument, each already holding its own `tenantId` in scope via a
  read-then-JS-compare (`if (!location || location.tenantId !== tenantId)
throw NotFoundException`). Simplified to pass the tenant into the now-SQL-
  scoped call and drop the redundant compare — identical observable 404
  behaviour, proven by the three `owner.service.spec.ts` tests that exercised
  it, updated to mock the way the real scoped service now behaves and to
  assert the tenant argument is actually forwarded.
- `payment.controller.ts`: the plan named `listMethods` as the one handler
  that had "slipped through" a discipline every other handler in the file
  already followed. Reading the whole file found that premise incomplete —
  `createMethod` and `applyDiscount` also passed client data straight through
  with no override and no `@Req()` at all. Fixed all three the same way
  `capturePayment`/`openCashSession` already do it.

## Test-vacuity found and fixed in the E2E layer

Two `catalog.e2e-spec.ts` tests — the cross-tenant tax-profile rejection and
the "another tenant doesn't see my profiles" list check — used to simulate a
different tenant by sending `tenantId`/`TENANT_2` in the body or query
string. Once that field no longer exists, `ValidationPipe`'s
`forbidNonWhitelisted` rejects it with the SAME status code (400) or, for the
list case, silently ignores it and coincidentally still returns an empty
list — both tests kept passing, for a completely different reason than the
one they were written to prove. Rewritten to switch tenant via the
`x-tenant-id` header the harness's own stand-in middleware reads (extending
`httpCall` to accept custom headers), so they once again exercise the real
`assertTaxProfileBelongsToTenant` / `listTaxProfiles` scoping.

## Hook housekeeping (Task 6, mine per the plan)

`check-tenant-scoping.mjs`'s `relativeModulePath()` required a leading `/`
before `apps/cloud-api/src/modules/`; a bare relative path had nothing before
`apps` and returned `null`, so the hook exited 0 with **empty** output on a
file that, given an absolute path, produces real warnings — indistinguishable
from a clean result. Fixed to match at start-of-string too; two new control
cases (absolute and relative forms of the same defective fixture) lock both
behaviours in. The three LIVE positive controls this whole plan fixed
(`location.controller`, `legal-entity.controller`, `catalog.controller`) are
now LIVE NEGATIVE controls, each paired with a FIXTURE reproducing its exact
pre-fix source, so the rule keeps a specimen proving it still fires once no
live file carries the shape any more.

## Out of scope, deliberately, and why

- `payment.controller.ts`'s `listMethods` binds via a DTO class
  (`@Query() query: ListPaymentMethodsDto`) rather than a literal
  `@Query('tenantId')`, which is outside the hook's current pattern — that is
  how it slipped past R4's audit in the first place. Extending the hook to
  follow a `@Query() x: SomeDto` binding into the DTO's own file is a
  separate, cross-file change with its own false-positive risk.
- `inventory/*` routes in both frontends still send a redundant `?tenantId=`
  the server already ignores — unchanged, as scoped from the plan's first
  revision.
- `site-gateway`'s device-authenticated routes (`/sync/events`, and
  `cart.ts`'s `gatewayClient.post('/orders', ...)`) — confirmed against
  `site-gateway`'s own route contracts and this repo's existing
  `e2e/fixtures/backend.ts` comments: the gateway has no authenticated
  session to derive a tenant from, so a body-supplied tenant there is the
  device-credential auth model working as designed, not an instance of this
  defect.
- `KdsService`'s own private `ensureOrder(id, client)` (a different class,
  found only because the method name collides with `PaymentService`'s) was
  NOT audited — K1 already covered `KdsService` in an earlier commit this
  session, and re-auditing an already-closed module here would be scope
  creep beyond what this plan's review covered.

## Verified (final, consolidated run, all five tasks together)

|                                                  |                                                                                                       |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| cloud-api unit                                   | 1107                                                                                                  |
| cloud-api Postgres-tier                          | 106 (was 96 at the start of this plan — 4 from Task 3, 4 from Task 4 — before that, R4 had it at 102) |
| cloud-api e2e                                    | 281                                                                                                   |
| cloud-api tsc                                    | clean                                                                                                 |
| admin-web unit                                   | 151                                                                                                   |
| admin-web tsc                                    | clean                                                                                                 |
| pos-web unit                                     | 155                                                                                                   |
| pos-web tsc (app + `e2e/`)                       | clean                                                                                                 |
| tenant-scoping hook control suite                | 21/21                                                                                                 |
| drizzle-generate hook control suite (regression) | 16/16                                                                                                 |

No push, no merge, no remote created or touched.
