# Phase 0 Remediation — Design

**Date:** 2026-08-16
**Status:** Remediation complete (2026-08-17) — see §7 Remediation Result
**Relates to:** `UGOSTITELJSKI_POS_PHASE_0_TECHNICAL_BOOTSTRAP_ARCHITECTURE.md` (source of truth for target architecture)

## 1. Context

A Phase 0 monorepo scaffold already exists under `repo/` — Turborepo + pnpm
workspace with 8 apps (`cloud-api`, `cloud-worker`, `site-gateway`,
`admin-web`, `central-admin-web`, `pos-web`, `kds-web`, `owner-mobile`) and
12 shared packages, plus 10 of the 20 ADRs required by the Phase 0 doc.

The scaffold was never under version control and had never been fully
type-checked as one workspace. On first `git init` + `pnpm typecheck` run,
the workspace does not pass. This spec scopes the work to get the
_existing_ scaffold to a genuinely consistent, buildable, honestly-documented
state — it does not add new business features (per Phase 0 doc §100, "Šta NE
raditi u Phase 0").

## 2. Current state (verified by direct `tsc --noEmit` per package)

12 packages: `api-client`, `config`, `contracts`, `entitlement-contracts`,
`event-contracts`, `logging`, `module-registry`, `money`, `testing`, `time`,
`ui-mobile`, `ui-web`.
8 apps: `admin-web`, `central-admin-web`, `cloud-api`, `cloud-worker`,
`kds-web`, `owner-mobile`, `pos-web`, `site-gateway`.

**Already fixed this session (committed):**

- `git init` + baseline commit
- `@pos/money` and `@pos/event-contracts` were missing `@pos/contracts` as a
  declared `dependencies` entry (imported it, but pnpm never linked it) —
  added the workspace dependency, removed a genuinely-unused import flagged
  by the same run.

**Still broken (7 of 20 workspace members):**

| Package/App         | Failure                                                                                                                                                                                                                                                                                                                                                                                                                  | Nature                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `@pos/api-client`   | `RequestCredentials` undefined (missing DOM lib), `AuthTokens` not exported from `@pos/contracts`, duplicate `RequestInterceptor`/`ResponseInterceptor` exports, two `Promise`-returning callbacks typed as `void`-returning                                                                                                                                                                                             | tsconfig lib gap + contract drift + type mismatches                                          |
| `@pos/testing`      | `../api/matchers` module doesn't exist, `vitest` has no exported `Config`, `registerMatchers` not exported from `../matchers`                                                                                                                                                                                                                                                                                            | incomplete implementation — file was referenced but never written                            |
| `@pos/ui-web`       | ~15 errors: unused imports (`React`, `Size`, `Product`, `Badge`, `index`), `Toast`'s `ColorVariant` record missing an `error` key, `OrderItem` type missing a `unit` field used by `CartItem.tsx`                                                                                                                                                                                                                        | lint-level noise + one real contract mismatch                                                |
| `@pos/cloud-worker` | BullMQ `Worker` accessed via nonexistent `.queueName` property                                                                                                                                                                                                                                                                                                                                                           | wrong BullMQ API usage                                                                       |
| `apps/owner-mobile` | Uses `window` without DOM lib in tsconfig (5 call sites), React Navigation `.navigate(["Main", {...}])` tuple shape wrong (should be 2 args, not 1 array), Expo Notifications permission result checked via a `.granted` property that doesn't exist on the installed API shape                                                                                                                                          | tsconfig gap + 2 real API-shape bugs                                                         |
| `apps/admin-web`    | **Architecture violation:** `src/types.ts` imports directly from `@/cloud-api/src/modules/inventory/dto` (i.e. reaches into another app's internal `src/`, bypassing `@pos/contracts`) — 9 unresolvable-module errors from this alone. Also: a hook (`useDeleteUnitOfMeasure`) referenced but not exported from `@/hooks`, and a form submits a `code` field / string `unit` value that don't match the actual DTO shape | cross-app boundary violation (must fix per Master Spec §2.3 module boundaries) + 2 real bugs |
| `apps/cloud-api`    | Literal `{ ... }` placeholder left in TypeScript type annotations in `purchase-order.service.ts` (3 call sites) and `stock-count.service.ts` (2 call sites) — this is invalid syntax, not a stub marker TS understands                                                                                                                                                                                                   | unfinished scaffolding, never completed                                                      |

**Tooling inconsistency found while investigating:** `admin-web` and
`central-admin-web` name their type-check script `type-check` while every
other workspace member uses `typecheck` — Turborepo's `typecheck` pipeline
silently skips them because the script name doesn't match. This means
these two apps were _never actually covered_ by `pnpm -w typecheck` before
today. `cloud-api` and `site-gateway` have no dedicated typecheck script at
all (build-only). Once verified directly, `central-admin-web` and
`site-gateway` do in fact pass type checking; `cloud-api` does not (see
above).

**Documentation gaps against Phase 0 §83:**
Missing ADR-0011 through ADR-0020 (Tenant Isolation, Realtime, Background
Jobs, Deployment, Observability, Migration Policy, Versioning,
Module/Entitlement Boundary, Device Identity, Offline Architecture).

**Not assessed by this spec (explicitly out of scope — see §5):**
Whether the Gateway↔Cloud sync POC and entitlement-signing POC described in
Phase 0 §85–86 actually run end-to-end. A `.github/workflows/ci.yml` already
exists and is reasonably thorough on paper (setup → format → lint →
typecheck → unit → contract → migrations → build → integration → security →
gate), but it has never run against a green workspace and there's no remote
to run it on yet.

## 3. Scope of this remediation

1. Fix all 7 broken packages/apps so `pnpm -w typecheck` passes clean across
   the entire workspace, addressing each root cause identified above (not
   just suppressing errors).
2. Fix the `admin-web` → `cloud-api` cross-app import by routing the needed
   inventory DTO types through `@pos/contracts` instead (the correct shared
   boundary per the monorepo's own package layout).
3. Standardize the type-check script name to `typecheck` across every
   package/app that has TypeScript, and add a dedicated `typecheck` script
   to `cloud-api` (currently build-only) so Turborepo's pipeline actually
   covers all 20 workspace members.
4. Write the 10 missing ADRs (ADR-0011–ADR-0020), following the existing
   ADR template/style already used by ADR-0001–0010.
5. Re-run `pnpm -w build`, `pnpm -w lint`, and `pnpm -w test` after the
   typecheck fixes to catch anything a type-check pass alone wouldn't
   surface, and fix what's reasonable to fix within this scope.
6. Commit incrementally with clear, scoped commit messages (not one giant
   commit) so the history stays reviewable.

## 4. Non-goals for this remediation

- No new business logic, no new API endpoints, no new UI screens beyond
  what's needed to fix the type errors listed above.
- No decision on cloud provider, no actual deployment.
- No attempt to stand up a real Postgres/Redis instance or run the
  integration/migration CI jobs locally — those need infrastructure this
  session doesn't have.

## 5. Explicitly deferred to a follow-up spec

The Phase 0 doc's two "most important technical proofs" (§85 Synthetic
Technical Vertical Slice — local write → durable SQLite commit → outbox →
cloud sync → idempotent cloud processing → ACK → realtime; and §86
Entitlement Technical Slice — signed entitlement → verify → atomic
activation → reject stale/invalid) are **not** attempted in this
remediation. They are substantial standalone implementation efforts (real
runtime behavior across `site-gateway` ↔ `cloud-api`, not just types
compiling), and per Phase 0 §84 they're supposed to be dedicated spikes
with their own acceptance criteria. Recommend a separate brainstorming
session for "Phase 0 Proof-of-Concept: Sync + Entitlement Slices" once this
remediation lands and the workspace is provably buildable.

## 6. Testing / acceptance criteria

- `pnpm -w typecheck` exits 0 across all 20 workspace members.
- `pnpm -w lint` and `pnpm -w build` are run and either pass or have their
  remaining failures explicitly triaged (fixed if in-scope, documented if
  not).
- `admin-web` no longer imports from any other app's `src/` — only from
  `@pos/contracts`, `@pos/api-client`, `@pos/ui-web`, etc.
- 20 ADR files exist in `docs/adr/`, matching the list in Phase 0 §83.
- Git history shows incremental, reviewable commits (already-committed
  baseline + this session's fixes are the first two).

## 7. Remediation Result (2026-08-17)

All 9 plan tasks (`docs/superpowers/plans/2026-08-17-phase-0-remediation.md`)
completed and committed as individual, scoped commits.

**`pnpm -w typecheck`:** clean across all 20 workspace members, `FULL TURBO`
cache hit on rerun. Zero errors.

**`pnpm -w build`:** 17 of 20 packages build clean. `apps/owner-mobile`
fails — not a new issue, it's the same root cause already flagged in Task 5:
`expo: ~51.0.0` is pinned alongside `expo-constants`/`expo-linking`/
`expo-notifications`/`expo-secure-store` at `^57.x`, an incompatible SDK
generation. Metro can't resolve `expo/AppEntry.js` under this mismatched
pairing. Fixing this requires aligning the Expo SDK version matrix and a
real Expo build/device test — out of scope for a typecheck remediation,
tracked as a follow-up item.

**`pnpm -w lint`:** broken across most of the workspace — pre-existing,
unrelated to any code this remediation touched. Two distinct problems:
ESLint v8 config in most packages reports "No files matching the pattern
src/ were found" (a glob/config authoring issue), and `site-gateway` runs
ESLint v9 without a migrated `eslint.config.js` (only a legacy `.eslintrc`
exists). Both need a dedicated lint-tooling pass, not attempted here.

**Cross-app boundary violation:** fixed — `apps/admin-web/src/` (the entire
directory reaching into `apps/cloud-api/src/...`) was confirmed fully dead
code and deleted.

**Scope additions beyond the original written plan** (both mechanical,
both verified against real errors before being applied, both explicitly
authorized mid-execution):

- `packages/testing/src/vitest/setup.ts` had an unrelated module resolution
  collision (`matchers.d.ts` ambient file vs `matchers/` directory sharing
  one specifier) hiding `registerMatchers` — fixed by making the import
  path explicit.
- `apps/cloud-api/src/modules/inventory/inventory.service.spec.ts` had 7
  pre-existing errors from calling real service methods with stale
  argument shapes — fixed by aligning the spec's call sites to the actual
  method signatures (no service code changed).

**Explicitly deferred (per original plan scope, unchanged):** the Phase 0
§85/§86 sync and entitlement-signing proof-of-concept slices were not
attempted — recommend a separate brainstorming session for that, as noted
in §5 above.
