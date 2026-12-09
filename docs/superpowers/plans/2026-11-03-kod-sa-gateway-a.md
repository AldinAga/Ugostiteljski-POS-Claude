# Kod sa gateway-a (Tok 1, deo A) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An unlinked gateway shows a big 8-character code on its own page; the owner types it in
Upravljanje lokalom → Povezivanje restorana and the gateway links itself, with its stored
credential protected by Windows DPAPI.

**Architecture:** The code rides on the existing announcement (`gateway_announcements`, secret
per announcement). Announce mints a claim code on request; an authenticated claim binds the
announcement to a tenant + location with one conditional UPDATE; the gateway polls a status route
(authenticated by its announcement secret) that answers with a fresh site_gateway pairing code
already bound to that announcement (`locatedAnnounceId`), and the gateway redeems it through the
existing `linkToCloud` path. Nothing about redeem, licence activation or the device identity
changes.

**Tech Stack:** NestJS + Drizzle (cloud-api, Jest), Fastify + better-sqlite3 (site-gateway,
Vitest), Next.js + React Query (admin-web, Vitest).

**Spec:** `docs/superpowers/specs/2026-10-27-povezivanje-uredjaja-v2-design.md` — "Tok 1", korak 5,
"Zaštita" 4, and "Odluke koje sam doneo sam" (kod gateway-a je slučajan kod).

**Out of scope (plan 3B, later):** the Windows `Setup.exe` (Inno Setup / Node runtime bundling,
firewall rule, service account, A6 sticker). It needs a build tool downloaded first.
**Out of scope (plan 2):** https under our domain, browser-held device keys.

## Global Constraints

- Claim code: 8 characters from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789` (the pairing-code alphabet in
  `packages/contracts` and `CODE_ALPHABET` in `apps/site-gateway/src/components/announce-worker.ts`),
  generated with `crypto.randomInt`, valid **15 minutes**, stored only as SHA-256 hex.
- Binding is a conditional UPDATE whose returned row is checked ("claim, don't check-then-write").
- Claim route: `@RequirePermission('settings.manage')`, tenant only from `request.tenantId`, the
  location must belong to that tenant, throttled per principal.
- Every miss of the claim route looks the same: 404, `Kod nije ispravan ili je istekao.`
- The claim code and announcement secret are never logged.
- Serbian for user-facing strings, English for code comments; money untouched.
- Migrations are hand-written: next file is `0049_gateway_claim_code.sql` with `IF NOT EXISTS`
  guards, a leading `--` comment explaining why, and a `meta/_journal.json` entry (idx 49, `when`
  greater than idx 48's). Never run drizzle-kit generate.
- Existing paths keep working: the admin-generated code typed on the gateway page and the
  `locate/select` candidate pick stay as a fallback for gateways already in the field.

## Review Focus

1. Gateway restarts (or crashes) while its code is on screen → it must show a code that still
   works: the stored code survives restarts until it expires, then a new one is minted.
2. Owner types the code with a space, a dash or lowercase (`abcd-efgh`, `ABCD EFGH`) → accepted.
3. Two owners (two tenants) type the same code at once → exactly one binds, the other gets the
   404 text.
4. Owner types the code after it expired, or after the gateway already linked → 404 text, no
   second device created.
5. The status poll answers "claimed" twice (gateway crashed between status and redeem) → the
   second answer is a fresh code that still links; only one gateway device ever exists.

---

### Task 1: Announce mints a claim code (cloud)

**Files:**

- Create: `apps/cloud-api/src/database/migrations/0049_gateway_claim_code.sql`
- Modify: `apps/cloud-api/src/database/migrations/meta/_journal.json`
- Modify: `apps/cloud-api/src/database/schema/index.ts` (`gatewayAnnouncements`, ~line 2332)
- Modify: `apps/cloud-api/src/modules/onboarding/locate.dto.ts` (`AnnounceGatewayDto`)
- Modify: `apps/cloud-api/src/modules/onboarding/locate.service.ts` (`announce`, ~line 379)
- Test: `apps/cloud-api/src/modules/onboarding/locate.service.spec.ts`

**Interfaces:**

- Produces columns on `gateway_announcements`: `claim_code_hash varchar(64)`,
  `claim_expires_at timestamptz`, `claimed_tenant_id uuid`, `claimed_location_id uuid`,
  `claimed_by varchar(64)`, `claimed_at timestamptz`. Drizzle names: `claimCodeHash`,
  `claimExpiresAt`, `claimedTenantId`, `claimedLocationId`, `claimedBy`, `claimedAt`.
- Produces `AnnounceGatewayDto.wantClaimCode?: boolean`.
- Produces announce response field `claim?: { code: string; expiresAt: string }`, present only
  when a code was minted in this call.
- Produces `export function generateClaimCode(): string` and
  `export const CLAIM_CODE_TTL_MS = 15 * 60_000` in
  `apps/cloud-api/src/modules/onboarding/claim-code.ts`, plus
  `export function normalizeClaimCode(raw: string): string` (uppercase, strips everything outside
  the alphabet).

- [ ] **Step 1: Write the failing tests** in `locate.service.spec.ts`:
  - `announce with wantClaimCode mints an 8-char code once and stores only its hash` — response
    `claim.code` matches `/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/`, stored `claimCodeHash`
    equals sha256 of it, `claimExpiresAt` ≈ now + 15 min.
  - `announce without wantClaimCode returns no claim and keeps the stored hash`.
  - `announce refuses to mint for a claimed announcement` (claimedAt set → no `claim` field).
  - `normalizeClaimCode('abcd-efgh ')` → `'ABCDEFGH'`.
- [ ] **Step 2:** Run `npx jest src/modules/onboarding/locate.service.spec.ts` (from
      `apps/cloud-api`, packages built first per repo CLAUDE.md). Expected: FAIL.
- [ ] **Step 3:** Write the migration + journal entry, the schema columns, the DTO field
      (`@IsOptional() @IsBoolean()`), `claim-code.ts`, and in `announce` (inside the existing
      transaction, only on the authenticated path — first announce or matching secret) mint when
      `wantClaimCode && claimedAt is null`: write hash + expiry, return the plain code once.
- [ ] **Step 4:** Run the spec and `npx jest src/database/migration-integrity.spec.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `Let an unlinked gateway ask for a claim code when it announces`.

### Task 2: Claim and status routes (cloud)

**Files:**

- Create: `apps/cloud-api/src/modules/devices/gateway-claim.service.ts`
- Create: `apps/cloud-api/src/modules/devices/gateway-claim.dto.ts`
- Modify: `apps/cloud-api/src/modules/devices/device.controller.ts` (two routes)
- Modify: the devices module file that provides `DeviceService` (add `GatewayClaimService`)
- Test: `apps/cloud-api/src/modules/devices/gateway-claim.service.spec.ts`

**Interfaces:**

- Consumes: Task 1 columns, `normalizeClaimCode`; `DeviceService.generatePairingCode(input, createdBy?)`
  (`device.service.ts:227`, returns `{ pairingCodeId, code, expiresAt, ... }` — check the return
  at ~line 279); `DeviceService.redeemPairingCode` (unchanged).
- Produces `POST /devices/gateway-claims` body `{ code: string; locationId: string }`
  (`@RequirePermission('settings.manage')`, `@UseGuards(PrincipalThrottleGuard)` or the
  per-principal throttle pattern from `common/guards/principal-throttle.guard.ts`, limit 10/min)
  → 201 `{ hostname: string; lanUrls: string[] }`.
- Produces `POST /devices/gateway-claims/status` body `{ announceId: string; secret: string }`
  (`@SkipAuth() @SkipTenancy()`, `@Throttle` 40/min per IP) →
  `{ claimed: false }` or `{ claimed: true; code: string }`.
- Produces `GatewayClaimService.claim(tenantId, userId, code, locationId)` and
  `GatewayClaimService.status(announceId, secret)`.

- [ ] **Step 1: Write the failing tests** in `gateway-claim.service.spec.ts`:
  - `claim binds a live code to the tenant and location` (returns hostname; row has
    claimedTenantId/LocationId/By/At).
  - `claim accepts lowercase and separators`.
  - `claim refuses an expired code, an unknown code, an already claimed code and a location of
another tenant, all with the same 404 message 'Kod nije ispravan ili je istekao.'`.
  - `two concurrent claims of one code: exactly one succeeds` (both run, one 404).
  - `status with a wrong secret is { claimed: false }` (never 401 — a miss looks unclaimed).
  - `status of a claimed announcement mints a site_gateway code for the claimed tenant/location
with locatedAnnounceId = announceId`; a second status call mints another, both usable.
  - `the minted code redeems with the announcement and fails with another announcement`
    (calls `redeemPairingCode` with and without matching `announceId`/`announceSecret`).
- [ ] **Step 2:** Run `npx jest src/modules/devices/gateway-claim.service.spec.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. `claim`: tenant-owned location check, then one conditional UPDATE on
      `gateway_announcements` where `claim_code_hash = sha256(normalized) and claim_expires_at > now()
and claimed_at is null and secret_hash is not null`, `.returning()`; empty → `NotFoundException`.
      `status`: read the row by `announceId` with matching `secret_hash`; unclaimed or mismatch →
      `{ claimed: false }`; claimed → `generatePairingCode({ tenantId: claimedTenantId, locationId:
claimedLocationId, deviceType: 'site_gateway' })`, then UPDATE that code row
      `located_announce_id = announceId` scoped by its id and tenant. Confirm the audit interceptor
      (`modules/audit/audit.interceptor.ts`) records the authenticated claim; if it does not cover
      this route, write an audit entry through `AuditService` naming the user.
- [ ] **Step 4:** Run the spec plus `npx jest src/modules/devices`. Expected: PASS.
- [ ] **Step 5: Commit** `Let the owner claim a gateway by the code it shows`.

### Task 3: Gateway keeps its code and links itself (site-gateway)

**Files:**

- Modify: `apps/site-gateway/src/components/announce-worker.ts`
- Create: `apps/site-gateway/src/components/claim-watcher.ts`
- Modify: `apps/site-gateway/src/api/cloud-link-routes.ts` (`GET /api/setup-status` adds
  `claimCode`, `claimExpiresAt`)
- Modify: `apps/site-gateway/src/main.ts` (start the watcher next to `AnnounceWorker`, ~line 414)
- Test: `apps/site-gateway/src/components/announce-worker.test.ts`,
  `apps/site-gateway/src/components/claim-watcher.test.ts`

**Interfaces:**

- Consumes: Task 1 announce `wantClaimCode` / `claim`; Task 2 status route; `linkToCloud(input:
LinkToCloudInput)` from `bootstrap/cloud-link.ts:318` with `announce: { id, secret }`.
- Produces local_config keys `CLAIM_CODE_KEY = 'claim_code'`, `CLAIM_EXPIRES_KEY =
'claim_expires_at'` exported from `announce-worker.ts`, and
  `export function readClaimCode(db): { code: string; expiresAt: string } | null` (null when absent
  or expired).
- Produces `class ClaimWatcher { start(); stop(); tickOnce(): Promise<void> }` with config
  `{ db, cloudApiUrl, isLinked, link: (code: string) => Promise<void>, intervalMs?: number }`
  (default 3 000 ms). It polls only while unlinked AND `readClaimCode` is non-null.
- Produces setup-status fields `claimCode: string | null`, `claimExpiresAt: string | null`.

- [ ] **Step 1: Write the failing tests:**
  - announce-worker: `asks for a claim code when it holds none or an expired one, and stores the
answer`; `does not ask while its stored code is live`; `a fresh announce id clears the stored
code`.
  - claim-watcher: `does nothing while linked or without a live code`; `on { claimed: true, code }
calls link(code) once and stops polling while that link runs`; `a failed link is retried on
the next tick`; `never logs the secret or the code` (logger spy).
- [ ] **Step 2:** Run `npx vitest run src/components` (from `apps/site-gateway`). Expected: FAIL.
- [ ] **Step 3:** Implement. In `main.ts` the watcher's `link` calls `linkToCloud` with the same
      arguments `registerCloudLinkRoutes` uses (`name: 'Gateway'`, `appVersion`, `timeoutMs`,
      `activateLicence`, `db`, `announce`) and then the same restart (`shutdown('cloud-link')`). Extract
      a shared helper in `cloud-link-routes.ts` if that avoids a second copy of the argument list.
- [ ] **Step 4:** Run `npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit** `Have an unlinked gateway hold its claim code and link once claimed`.

### Task 4: The gateway page shows the code (site-gateway)

**Files:**

- Modify: `apps/site-gateway/src/api/setup-page.ts`
- Test: the existing setup-page test file next to it (create `setup-page.test.ts` if none)

**Interfaces:**

- Consumes: Task 3 setup-status `claimCode`, `claimExpiresAt`.

- [ ] **Step 1: Write the failing test:** rendered HTML contains an element `id="claim"` and the
      script shows the code as `XXXX XXXX` with the text `Na računaru ili telefonu otvorite Upravljanje
lokalom → Povezivanje restorana i upišite ovaj kod.`; the old typed-code form is still present,
      inside a `<details>` whose summary reads `Imate kod iz Upravljanja lokalom?`.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3:** Implement: while unlinked and `claimCode` is set, a large monospace code
      (readable from 2 m, `font-size` ≥ 56px, letter-spacing), a minutes countdown (`Važi još N min`),
      and the instruction. When it expires the next status poll shows the new one; while none is known
      yet: `Pravim kod…`. Linked state is unchanged ("Povezan sa: …"). Both themes readable; respects
      `prefers-reduced-motion`.
- [ ] **Step 4:** Run `npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit** `Show the gateway's claim code on its own page`.

### Task 5: DPAPI for the stored credential (site-gateway)

**Files:**

- Create: `apps/site-gateway/src/core/dpapi.ts`
- Modify: `apps/site-gateway/src/bootstrap/cloud-link.ts` (write ~line 435, `readCloudLink` ~105)
- Test: `apps/site-gateway/src/core/dpapi.test.ts`, the existing cloud-link test

**Interfaces:**

- Produces `protectSecret(plain: string): string` and `unprotectSecret(stored: string): string`.
  On `win32` the stored form is `dpapi:v1:<base64>` made with
  `System.Security.Cryptography.ProtectedData` scope `LocalMachine` through `powershell.exe
-NoProfile -NonInteractive`, the secret passed on **stdin**, never argv. Elsewhere both are
  identity. `unprotectSecret` of a value without the prefix returns it unchanged (old files).

- [ ] **Step 1: Write the failing tests:** round trip on win32 (`it.runIf(process.platform ===
'win32')`) and the stored form starts with `dpapi:v1:` and does not contain the plain text;
      identity elsewhere; plain legacy value passes through; cloud-link: the JSON file written by
      `linkToCloud` on win32 holds no plain `deviceCredential`, and `readCloudLink` returns the plain
      one.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement; `cloud-link.json` keeps the field name `deviceCredential`, holding the
      protected form.
- [ ] **Step 4:** Run `npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit** `Protect the gateway credential on disk with DPAPI on Windows`.

### Task 6: Admin types the gateway's code (admin-web)

**Files:**

- Modify: `apps/admin-web/hooks/useApi.ts` (add `useClaimGateway`)
- Modify: `apps/admin-web/app/(dashboard)/locations/connect/page.tsx` (step `code`)
- Test: `apps/admin-web/app/(dashboard)/locations/connect/__tests__/page.test.tsx`

**Interfaces:**

- Consumes: Task 2 `POST /devices/gateway-claims`.
- Produces `useClaimGateway()` → mutation `{ code: string; locationId: string }` →
  `{ hostname: string; lanUrls: string[] }`.

- [ ] **Step 1: Write the failing tests:** after choosing a location, the step shows a field
      labelled `Kod sa ekrana gateway-a` and a button `Poveži`; typing `abcd efgh` sends
      `{ code: 'ABCDEFGH', locationId }`; on success the page shows `Gateway <hostname> se povezuje…`
      and moves to devices when the gateway appears (the existing effect); a 404 shows the server
      message; the old flow is reachable through `Gateway ne prikazuje kod?` which runs the existing
      `createCode()`.
- [ ] **Step 2:** Run `npx vitest run app/\(dashboard\)/locations/connect`. Expected: FAIL.
- [ ] **Step 3:** Implement with the page's existing components and tokens; input `inputMode="text"`,
      `autoCapitalize="characters"`, shown as `XXXX XXXX`, button disabled until 8 valid characters.
      "Zameni gateway" keeps working and lands on this same input.
- [ ] **Step 4:** Run `npx vitest run`. Expected: PASS.
- [ ] **Step 5: Commit** `Let the owner connect a gateway by typing the code it shows`.

### Task 7: Staging check (controller, not a subagent)

- [ ] Deploy the branch with `infrastructure/nas/deploy.sh`.
- [ ] Run a second, throwaway gateway on this PC against staging (`CLOUD_API_URL=http://192.168.1.199:13000`,
      temp `DATA_DIR`), confirm its page shows the code, and confirm the claim route answers 404 for a
      wrong code. Claiming it into the owner's restaurant needs the owner's admin session: hand the
      owner one link and one code, then remove the test gateway afterwards. Never touch the staging
      gateway linked to Dunja.
