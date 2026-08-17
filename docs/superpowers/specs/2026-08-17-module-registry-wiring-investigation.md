# Module registry / entitlement-contracts wiring — investigation + scoped plan

Date: 2026-08-17

## 1. Re-verified current state

### packages/module-registry (unchanged finding: real, unused)

- `packages/module-registry/src/registry.ts` — static `ALL_MODULES` catalogue of 17 modules
  (`identity, tenancy, devices, modules, subscription, catalog, orders, payments, cash,
  receipts, production, inventory, procurement, fiscalization, analytics, notifications,
  audit`), each with `dependencies`, `surfaces`, `central_control_allowed`,
  `tenant_toggle_allowed`, `location_override_allowed`.
- `packages/module-registry/src/enabled.ts` — `isModuleEnabled` / `getModuleStatus`: resolves
  central-block -> tenant-toggle -> location-override -> recursive dependency check. Pure,
  tested (`module-registry.test.ts`), takes a caller-supplied `ModuleEnablementContext`
  (`tenant`, `location`, `centrallyDisabled` sets) — it has no I/O of its own.
- Already built (`packages/module-registry/dist/` exists from a prior build).
- **Zero consumers**: `grep -rn "@pos/module-registry"` across `apps/*/package.json` returns
  nothing. Confirmed still true.

### packages/entitlement-contracts (unchanged finding: real, unused by cloud-api)

- `types/entitlement-snapshot.ts` — canonical `EntitlementSnapshot` / `SignedEntitlement` /
  `ModuleEntitlement` types (tenant_id, subscription_id, status, revision, valid_from,
  valid_until, issued_at, features, locations_limit, users_limit, module_entitlements, nonce,
  key_id).
- `verification/verify-signature.ts` — `verifyEntitlementSignature` (WebCrypto `crypto.subtle.verify`,
  supports only **RS256/384/512 and ES256/384/512** — no EdDSA/Ed25519), plus
  `validateEntitlementNotExpired`, `validateEntitlementRevision`, `validateEntitlementTenant`
  (pure, no I/O).
- `resolvers/module-access-resolver.ts` — `DefaultModuleAccessResolver`: tenant match + `features`
  array membership + per-module `entitled` flag. **Confirmed shallow**: no dependency-graph
  check, no central/location-override distinction, no RBAC, no device-capability check —
  i.e. it does not implement the §56 precedence chain.
- Already built (`dist/` exists). `apps/central-admin-web` already depends on it
  (`"@pos/entitlement-contracts": "workspace:*"`), but `apps/cloud-api` does not.

### apps/cloud-api/src/modules/subscription — real, but a parallel/duplicate implementation

- `entitlement-signer.service.ts` defines its own `EntitlementPayload` interface, **structurally
  identical field-for-field** to `@pos/entitlement-contracts`'s `EntitlementSnapshot` (same
  names: tenant_id, subscription_id, status, revision, valid_from, valid_until, issued_at,
  features, locations_limit, users_limit, module_entitlements, nonce, key_id). Only 2 files
  reference this local type: `entitlement-signer.service.ts` and `entitlement.service.ts`.
- Signing uses `Ed25519Service` (`crypto/ed25519.service.ts`, raw `node:crypto` Ed25519
  sign/verify, base64 DER keys) — **not** the WebCrypto RS/ES algorithms that
  `entitlement-contracts`'s `verifyEntitlementSignature` supports. This is a real blocker to
  swapping in the shared verify function as-is (see §2).
- `subscription.guard.ts` (`SubscriptionSnapshotGuard`) is real and now globally registered in
  `app.module.ts` (`APP_GUARD`, positioned after `JwtAuthGuard`, before `PermissionGuard`). It
  checks: tenant present -> active non-expired non-revoked snapshot exists -> signature valid
  -> attaches `request.entitlementSnapshot`. It does **not** do per-module gating — only
  "does this tenant have any valid subscription at all."
- `apps/cloud-api/src/common/guards/permission.guard.ts` (`PermissionGuard`) + `rbac.service.ts`
  are real and globally registered after `SubscriptionSnapshotGuard`. RBAC is per-permission-key,
  unrelated to module enablement.
- **Confirmed**: no `ModuleGuard` exists anywhere in cloud-api. Nothing currently checks
  "is module X enabled for this tenant" before letting a request through — only "is the
  subscription valid at all" (SubscriptionSnapshotGuard) and "does this employee have
  permission Y" (PermissionGuard).
- `moduleId` strings passed into `issueSnapshot(...)` are **not constrained** to any enum
  anywhere in cloud-api today — free-form strings, never validated against
  `module-registry`'s `ModuleKey` union.

### apps/site-gateway/src/components/module-access-resolver.ts — confirmed third, separate, live implementation

- Own `ModuleAccessResolver` class, live-wired via `EntitlementCacheService`, used by a real
  route. Same shallow shape as `entitlement-contracts`'s resolver (checks `module_entitlements`
  find-by-id, falls back to `features` array), but hand-rolled rather than importing
  `@pos/entitlement-contracts`. Out of scope for this round (site-gateway is a separate app;
  touching it isn't part of the minimal cloud-api scope below, and the task didn't ask for it).

### DB schema (apps/cloud-api/src/database/schema/index.ts)

Confirmed present: `entitlement_snapshots` (id, tenant_id, subscription_id, snapshot_hash,
payload jsonb, signature, issuer_key_id, issued_at, expires_at, revoked_at) and
`entitlement_public_keys` (key_id, public_key, algorithm default `'Ed25519'`, is_active,
rotated_at).

Confirmed **absent**: `module_definitions`, `module_dependencies`, `tenant_module_settings`,
`location_module_settings`, `resolved_module_entitlements`, `module_state_history`. None of
the 6 tables from Phase 1 §24 exist. There is no persisted per-tenant or per-location module
toggle store, no central override table, and no module state history/audit table.

## 2. Concrete blockers to a full integration

1. **Signature algorithm mismatch.** cloud-api signs with raw Ed25519
   (`crypto.sign(null, data, privateKey)` / `crypto.verify(null, ...)`); the DB column
   `entitlement_public_keys.algorithm` even defaults to `'Ed25519'`. `entitlement-contracts`'s
   `verifyEntitlementSignature` / `SignatureAlgorithm` type only enumerate
   RS256/384/512/ES256/384/512 — no EdDSA. Swapping cloud-api's verification onto the shared
   package's `verifyEntitlementSignature` would require adding EdDSA support to a *shared*
   package that `central-admin-web` also depends on — out of scope for a "minimal, safe"
   round since it risks that other consumer. **Decision: do not touch verification; keep
   `Ed25519Service` as the signing/verification mechanism.**
2. **No dependency/toggle DB tables.** `module-registry`'s `isModuleEnabled` needs a
   `ModuleEnablementContext` (tenant toggles, location toggles, centrally-disabled set) that
   today has no backing store in cloud-api. The only real signal available today is the
   entitlement snapshot's `module_entitlements[].entitled` / `features[]` (i.e. plan-level
   entitlement), which is the "plan entitlement" tier of the §56 precedence chain and nothing
   below it (no central tenant override table, no location override table, no device
   capability check).
3. **`moduleId` values are freeform strings today**, not typed against `module-registry`'s
   `ModuleKey` union anywhere they're produced (plan seeding, `issueSnapshot` callers). No
   existing seed/fixture data was found asserting specific `moduleId` values, so adopting
   `ModuleKey` as the type for `moduleId` in a new guard is additive, not breaking.
4. **No `kds` key in `module-registry`.** cloud-api has a `kds` module
   (`apps/cloud-api/src/modules/kds/`); `module-registry` has no `kds` key — the closest
   match is `production` ("Kitchen Production", deps `orders, catalog`, surfaces
   `web, mobile, edge`). This is a naming mismatch to flag, not a blocker: use `production` as
   the module-registry key for cloud-api's KDS controller.
5. **`tenant` and `auth` cloud-api modules similarly don't have 1:1 registry keys** — nearest
   matches are `tenancy` and `identity` respectively (per module-registry's own doc comments).

None of these blockers require the 6 missing DB tables or a full precedence engine to produce
something real and honest — see scope below.

## 3. Scoped plan for this round

**In scope:**

a. `apps/cloud-api/entitlement-signer.service.ts` / `entitlement.service.ts`: replace the
   locally duplicated `EntitlementPayload` interface with `@pos/entitlement-contracts`'s
   `EntitlementSnapshot` type (aliased as `EntitlementPayload` to avoid a wider rename across
   the 2 files that use it). No behavior change — this is a type-level de-duplication only;
   signing/verification logic (Ed25519Service) is untouched.

b. Add `"@pos/entitlement-contracts": "workspace:*"` and `"@pos/module-registry": "workspace:*"`
   to `apps/cloud-api/package.json` dependencies.

c. New `ModuleGuard` (`apps/cloud-api/src/common/guards/module.guard.ts`) + `@RequireModule(key)`
   decorator (`apps/cloud-api/src/common/guards/module.decorator.ts`), registered globally in
   `app.module.ts` between `SubscriptionSnapshotGuard` and `PermissionGuard`. Behavior:
   - No-op (allow) when the route/controller has no `@RequireModule()` metadata — same pattern
     as `PermissionGuard`.
   - No-op when `@SkipAuth()` is set (reuses `SKIP_AUTH_KEY`, same allowlist pattern as
     `SubscriptionSnapshotGuard`).
   - Otherwise: reads `request.entitlementSnapshot` (attached by `SubscriptionSnapshotGuard`,
     which always runs first in the chain) and, using `module-registry`'s `getModule` +
     `getModuleDependencies`, walks the target module's full dependency chain and requires
     every module in that chain to appear in the snapshot's `module_entitlements` with
     `entitled: true` (or in `features[]` as a fallback, mirroring the existing
     `DefaultModuleAccessResolver`/site-gateway resolver fallback). Throws 403 naming the
     first missing module in the chain.
   - This is honestly scoped to what's real today: plan-level entitlement + dependency graph.
     It does **not** implement central-tenant-override, location-override, or device-capability
     tiers — those need the missing DB tables and are explicitly out of scope. The guard's
     JSDoc will say so.
   - If `request.entitlementSnapshot` is missing (defensive — should not happen since
     `SubscriptionSnapshotGuard` runs first and would have already thrown), fail closed (403).

d. Apply `@RequireModule(...)` at controller level to the 8 cloud-api modules named in the
   task, using the nearest module-registry key: `catalog`, `orders`, `payments`,
   `production` (kds), `subscription`, `tenancy` (tenant), `identity` (auth). Inventory is
   explicitly **excluded** per instructions (parallel agent working there) — its controller
   is left undecorated, so `ModuleGuard` no-ops for it this round (flagged as follow-up).

e. Tests:
   - Unit: `module.guard.spec.ts` — no-metadata passthrough, SkipAuth passthrough, allowed
     when full dep chain entitled, denied naming the missing dependency, denied when target
     module itself not entitled, fallback to `features[]` array.
   - E2e: `module-gate-enforcement.e2e-spec.ts` in `apps/cloud-api/src/common/guards/`,
     following the `rbac-enforcement.e2e-spec.ts` / `hard-lock.e2e-spec.ts` pattern (minimal
     `Test.createTestingModule` bootstrap wiring `JwtAuthGuard` + a stub that attaches
     `request.entitlementSnapshot` + `ModuleGuard` directly against a throwaway controller,
     since the per-module e2e specs don't exercise the global `APP_GUARD` chain).

**Explicitly out of scope for this round (flagged for a later, larger pass):**

- Central tenant override table, location override table, device-capability tier — needs the
  missing `tenant_module_settings` / `location_module_settings` DB tables.
- `module_state_history` audit trail of module enable/disable events.
- Swapping cloud-api's Ed25519 verification onto `entitlement-contracts`'s
  `verifyEntitlementSignature` (needs EdDSA support added to that shared package first, which
  also affects `central-admin-web`).
- Wiring `apps/site-gateway`'s separate `ModuleAccessResolver` onto `@pos/entitlement-contracts`.
- Decorating `apps/cloud-api/src/modules/inventory/` (parallel agent's territory).
- Reconciling the `kds`/`tenant`/`auth` naming mismatch against `module-registry`'s
  `production`/`tenancy`/`identity` keys with a real rename (used the nearest-match key as-is
  for this round).

## 4. Files that change in Phase 2

- `apps/cloud-api/package.json` — add 2 workspace deps.
- `apps/cloud-api/src/modules/subscription/entitlement-signer.service.ts` — import
  `EntitlementSnapshot`/`ModuleEntitlement` from `@pos/entitlement-contracts` instead of local
  interface.
- `apps/cloud-api/src/modules/subscription/entitlement.service.ts` — update the type-only import.
- `apps/cloud-api/src/common/guards/module.decorator.ts` — new.
- `apps/cloud-api/src/common/guards/module.guard.ts` — new.
- `apps/cloud-api/src/common/guards/module.guard.spec.ts` — new (unit).
- `apps/cloud-api/src/common/guards/module-gate-enforcement.e2e-spec.ts` — new (e2e).
- `apps/cloud-api/src/app.module.ts` — register `ModuleGuard` as `APP_GUARD` between
  `SubscriptionSnapshotGuard` and `PermissionGuard`.
- `apps/cloud-api/src/modules/catalog/catalog.controller.ts`,
  `orders/orders.controller.ts`, `payments/payments.controller.ts`, `kds/kds.controller.ts`,
  `subscription/subscription.controller.ts` + `plan.controller.ts`,
  `tenant/*.controller.ts`, `auth/*.controller.ts` — add `@RequireModule(...)` at controller
  level with the mapped key.

This is a real, bounded, honestly-scoped change: it does not attempt the full §56 precedence
chain, does not touch the 6 missing DB tables, and does not modify
`apps/cloud-api/src/modules/inventory/` or `apps/cloud-api/src/common/security/`.
