# Auth, RBAC, SubscriptionGuard Enforcement, and Payment Correctness — Design

**Date:** 2026-08-17
**Status:** Approved for planning
**Relates to:** `UGOSTITELJSKI_POS_MASTER_SPEC.md` §4 (RBAC), §17.4 (hard lock), §12 (payments);
`UGOSTITELJSKI_POS_PHASE_1_PLATFORM_FOUNDATION.md` §29-31 (auth), §40 (SubscriptionGuard);
`UGOSTITELJSKI_POS_PHASE_2_POS_CORE.md` §39-48 (payments), §65-68 (idempotency)

## 1. Context

Following the Phase 0 remediation (see `2026-08-16-phase-0-remediation-design.md`), a
broad assessment of `apps/cloud-api` against Phase 1-3 specs found that passing
`tsc --noEmit` does not mean a module is functionally real or enforced. Five parallel
investigation agents confirmed the following state (verified by reading source, not
inferred from file/directory names):

**Solid and already working:**
- `apps/cloud-api/src/common/guards/tenancy.guard.ts` (`TenancyGuard`) — real, registered
  globally via `APP_GUARD` in `app.module.ts`, validates `tenantId` presence on every request.
- `apps/cloud-api/src/modules/auth/rbac.service.ts` (`RbacService.canAccess`) — real
  permission resolution logic (role → role_permissions junction + jsonb blob, owner/admin
  bypass), reading from real `roles`/`role_permissions`/`employee_roles` tables.
- `apps/cloud-api/src/common/guards/permission.guard.ts` (`PermissionGuard`) — real
  `CanActivate` that reads `request.employeeId`/`request.tenantId` and calls
  `RbacService.canAccess`. **Never applied anywhere** — zero `@UseGuards`/`@RequirePermission`
  usage in any controller repo-wide.
- `apps/cloud-api/src/modules/subscription/subscription.guard.ts`
  (`SubscriptionSnapshotGuard`) — real signature/expiry/revocation verification against a
  signed entitlement snapshot. **Never applied anywhere** — declared as a provider in
  `subscription.module.ts` but never attached via `@UseGuards`/`APP_GUARD`.
- `apps/cloud-api/src/modules/auth/employee.service.ts` (`verifyPin`/`hashPin`) — real
  PBKDF2-based (100k iterations, SHA-512, per-hash random salt) PIN verification against the
  real `employees.pin_hash` column. `employee.controller.ts`'s `POST verify-pin` endpoint
  calls it correctly but only returns `{ verified, employeeId }` — no token is issued, so
  there is nothing a client can present on subsequent requests.
- `apps/cloud-api/src/modules/payments/payment.service.ts` — cash shift open/close,
  expected-cash/variance reconciliation, and integer-minor-unit money handling are all real
  and correct.
- `apps/cloud-api/src/modules/orders/order.service.ts` — real order state machine and a
  real `expectedRevision`-based optimistic concurrency check exists in the service layer.

**Confirmed broken/missing (this design's scope):**
- `apps/cloud-api/src/modules/auth/auth.controller.ts` — `register()`, `login()`, `me()` are
  100% placeholder, returning `{ message: '...', implemented: false }`. No JWT, no password
  hashing library, no session mechanism exists anywhere in `apps/cloud-api` (`package.json`
  has none of `jsonwebtoken`, `@nestjs/jwt`, `passport`, `bcrypt`, `argon2`).
  `apps/cloud-api/src/modules/inventory/inventory.controller.ts` (fixed in the Phase 0
  remediation) referenced a `JwtAuthGuard` that never existed anywhere in the codebase —
  confirming auth was never wired even superficially.
- RBAC is fully unenforced at runtime: `PermissionGuard` exists but protects zero routes.
- `SubscriptionSnapshotGuard` exists but protects zero routes — subscription hard-lock
  (Master Spec §17.4) cannot currently happen; an expired/suspended tenant's API calls
  succeed exactly as if the subscription were active.
- `payment.service.ts`'s `capturePayment` (lines ~56-125) performs 4+ sequential,
  independent DB writes (payment insert → allocation insert → cash movement insert →
  `applyPaidToOrder` update) with **no transaction boundary**. A crash or error partway
  through can leave a payment recorded with the order still showing unpaid — exactly the
  failure mode Master Spec §12 and Phase 2 §41 explicitly forbid.
- No idempotency-key store or mechanism exists anywhere in `apps/cloud-api`
  (`grep -ri idempotenc` returns nothing) — duplicate-click protection for order creation,
  order send, and payment finalize (mandatory per Phase 2 §67-68) does not exist.
- `order.controller.ts` never accepts or forwards `expectedRevision` to
  `order.service.ts`, even though the service already supports it — the existing
  concurrency protection is unreachable through the API.

## 2. Scope of this design

In order, each step unblocking the next:

1. **Auth** — real password hashing (reusing the existing PBKDF2 approach, not adding
   Argon2/bcrypt as a new native dependency — explicit, approved trade-off, see §3), JWT
   issuance on login and on PIN verification, a real `JwtAuthGuard`.
2. **RBAC enforcement** — apply `JwtAuthGuard` + `PermissionGuard` globally, add
   `@RequirePermission(...)` to every mutating (and sensitive read) endpoint across
   `catalog`, `orders`, `payments`, `inventory`, `kds`, `tenant`.
3. **SubscriptionGuard enforcement** — apply `SubscriptionSnapshotGuard` globally with an
   explicit allowlist of routes permitted during hard-lock, per Master Spec §17.4.
4. **Payment correctness** — wrap `capturePayment` in a single DB transaction; add an
   idempotency-key store + interceptor for order-create, order-send, payment-finalize,
   shift-close; wire `expectedRevision` through the order controller/DTOs so the existing
   concurrency check becomes reachable.

Each phase gets tests before being considered done (see §6).

## 3. Auth design

### 3.1 Identity model

No new `users` table. `employees` (already has `email`, `pin_hash`, tenant/location scoping)
becomes the single identity table for both POS PIN login and web/admin email+password login.
Add one nullable column via a drizzle migration:

```
password_hash varchar(255) null   -- same PBKDF2 format as pin_hash: "salt:hash"
```

### 3.2 Password hashing — approved trade-off

Phase 0's technical bootstrap doc (§31) recommends Argon2id for password storage. This
design keeps PBKDF2 (100k iterations, SHA-512, random salt per hash) instead, matching the
already-implemented and working PIN-hashing approach, to avoid introducing a new native
compiled dependency (`argon2`) under time pressure. **Explicitly approved by the project
owner** as a known, accepted deviation — track upgrading to Argon2id as a separate future
item, not blocking this work.

Extract the existing hash/verify logic from `employee.service.ts`'s private
`hashPin`/`verifyPinHash` methods into a shared, tested utility:

```
apps/cloud-api/src/common/security/password-hasher.service.ts
  hash(plaintext: string): string       // "salt:hash" format
  verify(plaintext: string, stored: string): boolean
```

`employee.service.ts` is refactored to use this shared service instead of its private
methods (no behavior change to existing PIN verification — same algorithm, same format,
existing `pin_hash` values in the DB remain valid).

### 3.3 Token issuance

Add `@nestjs/jwt` as a dependency (idiomatic for NestJS, avoids pulling in the heavier
Passport strategy machinery for what's a straightforward bearer-token check).

New `apps/cloud-api/src/modules/auth/auth-token.service.ts`:
- `issueAccessToken(employeeId, tenantId): string` — signs a JWT with a short expiry
  (15 minutes; configurable via env `JWT_ACCESS_TTL_SECONDS`, default 900). Payload carries
  only `{ employeeId, tenantId }` — no roles/permissions embedded. `PermissionGuard` already
  calls `RbacService.canAccess` fresh against the DB on every request (existing, real
  behavior), so permission changes take effect immediately without needing token refresh.
- `verifyAccessToken(token: string): { employeeId, tenantId } | null`

No refresh-token rotation in this round (YAGNI — POS PIN re-entry after a short idle period
is an acceptable UX per Master Spec §22 "automatsko zaključavanje POS sesije"; web/admin
session refresh is tracked as a follow-up).

### 3.4 Endpoints

- `POST /auth/login` (`apps/cloud-api/src/modules/auth/auth.controller.ts`) — replaces the
  placeholder. Body: `{ tenantId, email, password }`. Looks up `employees` by
  `tenantId`+`email`, verifies `password_hash` via `PasswordHasherService`, checks
  `is_active`, issues an access token (employeeId + tenantId only, see §3.3).
  Returns `{ accessToken, expiresIn, employee: { id, firstName, lastName, email } }`.
- `POST /auth/employees/verify-pin` (`employee.controller.ts`, existing endpoint) — after
  successful PIN verification, also issues an access token the same way. Response becomes
  `{ verified: true, employeeId, accessToken, expiresIn }` (backward-compatible additive
  change — `verified`/`employeeId` fields unchanged).
- `GET /auth/me` — replaces the placeholder. Reads `request.employeeId`/`request.tenantId`
  (set by `JwtAuthGuard`), returns the real employee record + effective permissions via
  `RbacService.getEffectivePermissions`.
- `POST /auth/register` stays a placeholder in this round — tenant/employee provisioning is
  a separate onboarding flow, out of scope here (not blocking auth/RBAC/subscription/payment
  work).

### 3.5 JwtAuthGuard

New `apps/cloud-api/src/common/guards/jwt-auth.guard.ts`:
- Reads `Authorization: Bearer <token>` header.
- Verifies via `AuthTokenService.verifyAccessToken`.
- Rejects with 401 if missing/invalid/expired.
- Cross-checks the token's `tenantId` against `request.tenantId` (already set by
  `TenancyGuard`, which runs first in the guard chain) — reject with 401 if they don't
  match, preventing a valid token for tenant A being replayed against tenant B's tenantId
  header.
- On success, sets `request.employeeId` from the token's `employeeId` claim, so
  `PermissionGuard` (already reads this exact field) works without modification.

A `@SkipAuth()` decorator (mirroring the existing `@SkipTenancy()` pattern in
`common/guards/tenancy.decorator.ts`) marks public routes: `POST /auth/login`,
`POST /auth/employees/verify-pin`, health checks, and the existing subscription-status/
webhook routes that must remain reachable during hard-lock (per Master Spec §17.4).

## 4. RBAC enforcement design

### 4.1 Guard registration order

In `app.module.ts`, guards run in registration order. Current: `TenancyGuard` only. New
order:

```
1. TenancyGuard        (existing — validates tenantId present)
2. JwtAuthGuard         (new — validates caller identity, sets request.employeeId)
3. SubscriptionSnapshotGuard  (new registration — validates entitlement, see §5)
4. PermissionGuard      (existing — validates specific permission per-route)
```

`PermissionGuard` already no-ops when a route has no `@RequirePermission(...)` metadata, so
registering it globally is safe for routes that don't need fine-grained permission checks
(they still get tenancy+auth+subscription enforcement).

### 4.2 Permission key coverage

Apply `@RequirePermission('<key>')` to every mutating endpoint (POST/PUT/PATCH/DELETE) and
to sensitive reads (e.g. `payments.cost.view`-style reports), using the permission key list
already given in Master Spec §4 and Phase 2 §64, mapped onto actual existing routes:

- `catalog.controller.ts`: `catalog.manage` (create/update/delete), reads unguarded (or
  `catalog.view` if a route returns cost-sensitive fields — check before applying).
- `order.controller.ts`: `orders.create`, `orders.add_item`, `orders.send`,
  `orders.cancel_item`, `orders.cancel_order`, `orders.transfer_table`, `orders.discount`.
- `payment.controller.ts`: `payments.create` (capture), `cash_shifts.open`,
  `cash_shifts.close`, `cash_shifts.cash_in`, `cash_shifts.cash_out`.
- `inventory.controller.ts`: already has zero guards after Phase 0 remediation removed the
  nonexistent ones — apply `inventory.view`/`inventory.adjust`/`inventory.opening_balance.create`
  per the specific route, matching Master Spec §4's permission list.
- `kds.controller.ts`: `kds.view`, `kds.start`, `kds.mark_ready`, `kds.bump_ticket` per route.
- `tenant`/`location`/`area`/`table` controllers: `settings.manage` for mutations.

The exact key-per-route mapping is enumerated file-by-file in the implementation plan, not
here — this section establishes the pattern and source-of-truth (Master Spec §4).

### 4.3 Role seeding

Check `apps/cloud-api/src/database/seed.ts` for existing role/permission seed data before
writing new seed logic — reuse if present, extend if the permission key list above isn't
fully covered.

## 5. SubscriptionGuard enforcement design

Register `SubscriptionSnapshotGuard` as a 3rd global `APP_GUARD` (order given in §4.1).
It must allow through the same `@SkipAuth()`-marked routes as `JwtAuthGuard` (login,
PIN-verify, health, subscription-status/webhook) — reuse the same decorator/metadata key so
a single `@SkipAuth()` exempts a route from both auth and subscription checks, since both are
"routes that must work while locked out" per Master Spec §17.4's allowed list.

No changes to `SubscriptionSnapshotGuard`'s internal logic — it already does real signature/
expiry/revocation verification (per investigation findings). This section is purely about
attaching it.

## 6. Payment correctness design

### 6.1 Transactional `capturePayment`

Wrap the existing sequence in `payment.service.ts`'s `capturePayment` in a single
`db.transaction(async (tx) => { ... })` (drizzle-orm's transaction API, already used
elsewhere in the codebase pattern — confirm exact API shape against the installed
`drizzle-orm` version during implementation). All four writes (payment insert, allocation
insert, cash movement insert, order status update) happen inside the same transaction; any
failure rolls back all of them. No change to the method's external behavior/signature.

### 6.2 Idempotency

New table:

```
idempotency_keys
  id uuid primary key
  tenant_id uuid not null
  idempotency_key varchar(255) not null
  command_type varchar(100) not null
  request_hash varchar(64) not null   -- sha256 of normalized request body
  response_status integer
  response_body jsonb
  created_at timestamp
  unique(tenant_id, idempotency_key)
```

New `apps/cloud-api/src/common/idempotency/idempotency.interceptor.ts` (NestJS
interceptor, not a guard — needs to capture and cache the response):
- Reads `Idempotency-Key` header (required on the routes it's applied to).
- On first request: proceeds normally, then stores `{request_hash, response_status,
  response_body}` keyed by `(tenantId, idempotencyKey)`.
- On a repeat request with the same key: if `request_hash` matches, returns the cached
  response without re-executing the handler. If `request_hash` differs, returns 409
  (`IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD`, per Phase 2 §67).

Applied via a route-level decorator (e.g. `@Idempotent()`) to: order create, order send,
payment capture, cash shift close (matching the mandatory list in Phase 2 §68).

### 6.3 Order revision wiring

Add `expectedRevision?: number` to the relevant order-mutation DTOs in
`order.dto.ts` (add-item, change-status, cancel-item, etc. — matching whatever
`order.service.ts` methods already accept `expectedRevision` as a parameter). Update
`order.controller.ts` to read it from the request body and pass it through. When
`order.service.ts` detects a mismatch, it should already throw (per existing service
logic) — controller needs to map that to `409 ORDER_VERSION_CONFLICT` (Phase 2 §65) if not
already doing so; verify existing error handling during implementation.

## 7. Non-goals for this round

- Argon2/bcrypt migration for password hashing (explicit approved trade-off, §3.2).
- Refresh-token rotation / long-lived web sessions (§3.3).
- `POST /auth/register` / tenant onboarding flow.
- `module-registry`/`entitlement-contracts` package wiring into `cloud-api` (confirmed
  separate, deferred by the project owner).
- Device Registry (confirmed separate, deferred by the project owner).
- Refund/void transactionality (only `capturePayment` is in scope — refund flows aren't
  built yet per the Phase 2 assessment and are out of scope here).

## 8. Testing strategy

Per package/area, both unit and integration/e2e (Jest, already configured in
`apps/cloud-api/package.json`):

- **`PasswordHasherService`**: unit — hash produces salt:hash format, verify accepts correct
  password, rejects wrong password, rejects malformed stored hash.
- **`AuthTokenService`**: unit — issues a decodable token with correct claims, rejects
  expired tokens, rejects tampered tokens.
- **`JwtAuthGuard`**: unit (mocked `ExecutionContext`) — allows valid token, rejects missing/
  invalid/expired token, rejects tenant-mismatched token, allows `@SkipAuth()` routes through
  without a token.
- **Login/PIN e2e**: `POST /auth/login` with correct/incorrect credentials, `POST
  /auth/employees/verify-pin` issues a usable token, `GET /auth/me` returns real data with a
  valid token and 401 without one.
- **RBAC e2e**: a request to a `@RequirePermission`-guarded route without that permission
  returns 403; with it, succeeds. Confirm existing `RbacService`/`PermissionGuard` unit tests
  still pass unmodified (they're already real, per investigation).
- **SubscriptionGuard e2e**: request against an expired/suspended entitlement snapshot is
  blocked except for allowlisted routes; a valid snapshot passes through.
- **Payment transactionality**: integration test that forces a failure partway through
  `capturePayment` (e.g. inject a failure after the payment insert but before the order
  update) and asserts the payment insert itself was rolled back (not left orphaned).
- **Idempotency**: e2e — same `Idempotency-Key` + same body returns the cached response
  without a second side effect (assert only one row created); same key + different body
  returns 409.
- **Order revision conflict**: e2e — two concurrent updates with a stale `expectedRevision`
  on the second one returns 409, doesn't silently overwrite.

## 9. Acceptance criteria

- `pnpm --filter @ugostiteljski-pos/cloud-api typecheck` and `test` both pass.
- A request without a valid JWT to any non-`@SkipAuth()` route returns 401.
- A request with a valid JWT but missing the required permission returns 403.
- A request against an expired/suspended tenant subscription is blocked except for the
  explicit allowlist.
- `capturePayment` cannot leave a partially-applied payment state under simulated failure.
- Duplicate requests with the same idempotency key produce exactly one side effect.
- Concurrent order mutations with a stale revision are rejected, not silently overwritten.
