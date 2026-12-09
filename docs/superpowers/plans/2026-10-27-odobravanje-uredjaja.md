# Odobravanje uređaja (plan 1 od 3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A new till or kitchen screen joins a restaurant by opening the gateway's address, choosing "Kasa" or "Kuhinjski ekran", and being approved with one click in "Povezivanje restorana" (or, without internet, on a till) — no code is typed on the device.

**Architecture:** The device asks its gateway for a pairing request; the gateway shows it a 6-digit verification number and relays the request to the cloud over its existing authenticated link. The owner approves it in admin-web; the cloud registers the terminal (conditional UPDATE, one winner), the gateway picks the decision up by polling, stores the terminal with a freshly minted credential exactly as today's cloud redeem does, and hands that credential once to the device holding the request's secret. The device credential scheme itself is unchanged in this plan (plan 2 replaces it with browser-held keys over https).

**Tech Stack:** site-gateway (Fastify, better-sqlite3, Vitest), cloud-api (NestJS, Drizzle, Postgres, Jest), admin-web (Next.js, React Query, Vitest), pos-web and kds-web (Vite, React, Zustand, Vitest, Playwright).

**Spec:** `docs/superpowers/specs/2026-10-27-povezivanje-uredjaja-v2-design.md` (Tok 2, Zaštita 2, 3, 5, 6, 8). Plan 2 (https under our domain + WebCrypto device keys) and plan 3 (Windows installer + reversed gateway code) are separate plans, written after this one ships.

**Branch:** `device-approval`, cut from `master` AFTER `wizard-onboarding` is merged (owner decision 2026-10-27).

## Global Constraints

- User-facing strings Serbian, ekavian; code comments English, comment the why at the density of the surrounding file.
- Every cloud query tenant-scoped; the gateway's tenant and location come from its authenticated row (`request.gateway`), never from a body.
- Concurrent state changes are claims: a conditional UPDATE inside a transaction, its returned row checked (`DeviceService.redeemPairingCode` is the model).
- Never fake success: refusals answer an honest Serbian message with a code; a decision is acknowledged to the cloud only after the gateway stored its local row.
- Pairing request lifetime: **10 minutes**. At most **5** pending requests per gateway. Device and gateway poll every **2 s** while a request is pending.
- Verification number: **6 random digits** chosen by the gateway (`crypto.randomInt`), unique among that gateway's pending requests, displayed as `48 21 73`.
- Request secret: 32 random bytes, hex; the gateway stores only `sha256Hex(secret)` and compares with `timingSafeEqual`. Unknown request, wrong secret and expired all answer the same 404 `PAIRING_REQUEST_NOT_FOUND`.
- Never log a request secret, a credential or a locator token.
- Creating a request is allowed only from a private LAN address (10/8, 172.16/12, 192.168/16, 127/8, ::1, fc00::/7) and counts against the existing `PairingAttemptLimiter`.
- Cloud migration `0046_terminal_pairing_requests.sql` (0045 is taken by the one-open-cash-shift index from the acceptance fixes), hand-written per repo CLAUDE.md (opening `--` comment, `IF NOT EXISTS`, `--> statement-breakpoint`, journal entry idx 46 with `when` greater than 0045's). Gateway SQLite schema **v20** with an ALTER-free new table and a migrate test.
- Approve and reject need `settings.manage` (same as pairing codes today) and write an audit log entry with the employee id.

## Review Focus

1. A device tab reloaded or closed while waiting resumes its own request (secret kept in localStorage) instead of creating a new one, so five reloads never exhaust the 5-pending limit — Task 6.
2. Approve clicked twice, or approve and reject racing, or approve after expiry: exactly one outcome, at most one terminal row — Task 2.
3. The gateway loses the cloud after the cloud approved: the decision stays unacknowledged and is applied on the next poll; never two local rows, never a lost terminal — Task 3.
4. The credential is handed out once: a second fetch with the right secret answers `collected` without a credential; a fetch without the secret is the uniform 404 — Task 1.
5. A kitchen screen approved without a station, or with a station of another location, is refused with a Serbian message and stays pending — Task 2.

---

### Task 1: Gateway pairing requests (store + device routes)

**Files:**

- Create: `apps/site-gateway/src/components/pairing-requests.ts`
- Create: `apps/site-gateway/src/components/pairing-requests.test.ts`
- Modify: `apps/site-gateway/src/database/schema.sql` (new table), `apps/site-gateway/src/database/migrate.ts` (SCHEMA_VERSION 20), `apps/site-gateway/src/database/migrate.test.ts`
- Modify: `apps/site-gateway/src/api/routes.ts` (register routes), `apps/site-gateway/src/core/device-auth.ts` (exempt the two device routes from device auth, like `/api/pairing/adopt`)
- Test: `apps/site-gateway/src/api/pairing-requests-routes.test.ts`

**Interfaces:**

- Produces:
  - Table `pairing_request(id TEXT PK, device_type TEXT CHECK IN ('pos','kds'), suggested_name TEXT, verification_code TEXT, secret_hash TEXT, status TEXT CHECK IN ('pending','approved','rejected','expired','collected'), terminal_device_id TEXT NULL, client_ip TEXT, created_at, expires_at, decided_at NULL, relayed_at NULL)`.
  - `class PairingRequestStore { constructor(db, now?: () => number); create(input: { deviceType: 'pos'|'kds'; clientIp: string }): { id: string; secret: string; verificationCode: string; suggestedName: string; expiresAt: string } | { error: 'TOO_MANY_PENDING' }; findForDevice(id: string, secret: string): PairingRequestRow | null; listPending(): PairingRequestRow[]; listUnrelayed(): PairingRequestRow[]; markRelayed(id: string): void; markApproved(id: string, terminalDeviceId: string): boolean; markRejected(id: string): boolean; markCollected(id: string): boolean; expireOld(): number }` — every `mark*` is a conditional UPDATE on the expected current status and returns whether it won.
  - `suggestedName`: "Kasa N" / "Kuhinjski ekran N", N = 1 + count of active local devices of that type.
  - `POST /api/pairing/requests` body `{ deviceType: 'pos'|'kds' }` → 201 `{ requestId, secret, verificationCode, suggestedName, expiresAt }`; 403 `PAIRING_LAN_ONLY` for a non-private address; 429 `TOO_MANY_PENDING` ("Već 5 uređaja čeka odobrenje. Odobrite ili odbijte neki u Upravljanju lokalom, pa pokušajte ponovo."); 503 `GATEWAY_NOT_LINKED` when the gateway has no cloud link.
  - `PairingRequestStore.attachOutcome(id: string, outcome: ApprovedOutcome): void` and `takeOutcome(id: string): ApprovedOutcome | null` — the one-time body `{ device, credential, deviceType, kitchenStationId, locatorToken }` held in an in-memory Map only, never in SQLite; `takeOutcome` deletes it.
  - `GET /api/pairing/requests/:id` header `x-pairing-secret` → 200 `{ status: 'pending'|'rejected'|'expired'|'collected', verificationCode, expiresAt }`, or, once, 200 `{ status: 'approved', ...ApprovedOutcome }` (the same body shape `/api/pairing/redeem` returns today), after which the row is `collected`. An `approved` row whose outcome is gone (gateway restarted in between) answers `{ status: 'approved_lost' }`, and the gateway logs the terminal id for removal; the device shows "Odobrenje je stiglo, ali je gateway u međuvremenu restartovan. Zatražite ponovo."

- [ ] **Step 1: Write failing store tests** in `pairing-requests.test.ts`: `create` returns a 6-digit `verificationCode` and a 64-hex `secret`; the stored row has `secret_hash === sha256Hex(secret)` and no plaintext secret; the 6th pending `create` returns `{ error: 'TOO_MANY_PENDING' }`; two pending requests never share a verification code (seed `crypto.randomInt` via an injectable `pickCode` to force a collision and assert a retry); `findForDevice` with a wrong secret returns null; `expireOld` flips a request older than 600 000 ms to `expired` and frees a pending slot; `markApproved` on a `rejected` row returns false.
- [ ] **Step 2: Run** `npx vitest run src/components/pairing-requests.test.ts` in `apps/site-gateway` — expect FAIL (module missing).
- [ ] **Step 3: Implement** the table (schema.sql + v19→v20 step), `PairingRequestStore`, and the migrate test case "v19 database gains pairing_request at v20".
- [ ] **Step 4: Write failing route tests** in `pairing-requests-routes.test.ts`: request from `203.0.113.5` → 403 `PAIRING_LAN_ONLY`; from `192.168.1.20` → 201; GET without `x-pairing-secret` and GET with a wrong one both → 404 `PAIRING_REQUEST_NOT_FOUND` with identical bodies; an approved row's first GET returns `credential` and the second returns `{ status: 'collected' }` with no `credential` key; the request routes are reachable without a device credential; the route logger never receives the secret (spy on the logger and assert no call contains it).
- [ ] **Step 5: Implement** the two routes; the approved branch answers `takeOutcome(id)` and marks the row `collected`, or `approved_lost` when it is null. The route test seeds an approved row and an outcome directly (Task 3 produces them in real use).
- [ ] **Step 6: Run** `npx vitest run` in `apps/site-gateway` — all pass; `npx tsc --noEmit` clean.
- [ ] **Step 7: Commit** "Let a new till or kitchen screen ask the gateway to be approved".

### Task 2: Cloud terminal pairing requests (table, service, routes)

**Files:**

- Create: `apps/cloud-api/src/database/migrations/0046_terminal_pairing_requests.sql` + journal entry
- Modify: `apps/cloud-api/src/database/schema/index.ts` (table `terminalPairingRequests`)
- Modify: `apps/cloud-api/src/modules/devices/device.service.ts`, `device.controller.ts`, `device.dto.ts`
- Test: `apps/cloud-api/src/modules/devices/terminal-requests.service.spec.ts`, `apps/cloud-api/test/postgres/terminal-requests.postgres.spec.ts`

**Interfaces:**

- Produces:
  - Table `terminal_pairing_requests(id uuid PK, tenant_id, location_id, gateway_device_id → devices.id, local_request_id text, device_type text, suggested_name text, verification_code text, status text default 'pending' CHECK IN ('pending','approved','rejected','expired'), kitchen_station_id uuid NULL, terminal_device_id uuid NULL, decided_by_employee_id uuid NULL, decided_at, acknowledged_at, expires_at, created_at)`, UNIQUE `(gateway_device_id, local_request_id)`, index `(tenant_id, location_id, status)`.
  - Extract from `claimTerminalGrant` a private `registerTerminalUnderGateway(tx, gateway: schema.Device, input: { deviceType: 'pos'|'kds'; name: string; kitchenStationId: string | null }): Promise<{ deviceId: string; locatorToken: string }>` and make `claimTerminalGrant` call it (behaviour unchanged, its specs stay green).
  - `submitTerminalRequests(gateway: schema.Device, items: SubmitTerminalRequestDto[]): Promise<{ accepted: string[] }>` — upsert on the unique key, ignore rows already decided.
  - `listTerminalRequests(tenantId: string, locationId: string): Promise<TerminalRequestView[]>` — pending, not expired, newest first; `TerminalRequestView = { id, deviceType, suggestedName, verificationCode, createdAt, expiresAt, duplicateCode: boolean }`.
  - `approveTerminalRequest(tenantId: string, id: string, input: { name: string; kitchenStationId?: string }, employeeId: string): Promise<{ terminalDeviceId: string }>` — one transaction: conditional UPDATE `status='pending' AND expires_at > now() AND tenant_id = $tenant` → `approved`; on 0 rows → 409 `REQUEST_NOT_PENDING` "Zahtev više ne čeka odobrenje. Osvežite stranu."; kds without station → 400 `STATION_REQUIRED` "Izaberite stanicu za kuhinjski ekran."; station of another location → 400 `STATION_OTHER_LOCATION`; `duplicateCode` pending → 409 `DUPLICATE_CODE` "Dva uređaja imaju isti broj. Odbijte onaj koji ne prepoznajete."; then `registerTerminalUnderGateway`, store `terminal_device_id`, audit `device.request.approve`.
  - `rejectTerminalRequest(tenantId, id, employeeId)` — conditional UPDATE to `rejected`, audit `device.request.reject`.
  - `gatewayDecisions(gateway): Promise<Array<{ localRequestId: string; status: 'approved'|'rejected'; claim?: { deviceId, tenantId, locationId, deviceType, name, locatorToken, kitchenStationId } }>>` — decided and not acknowledged. The locator token is stored hashed like today; `gatewayDecisions` returns the plaintext once per decision by keeping it in a column cleared on acknowledge.
  - `acknowledgeDecisions(gateway, localRequestIds: string[]): Promise<void>` — sets `acknowledged_at`, clears the plaintext locator.
  - Routes: `POST /devices/terminal-requests` and `GET /devices/terminal-requests/decisions` and `POST /devices/terminal-requests/acknowledge` (`@SkipAuth @SkipTenancy`, `GatewayDeviceAuthGuard` + `PrincipalThrottleGuard` 120/min per gateway); `GET /devices/terminal-requests?locationId=`, `POST /devices/terminal-requests/:id/approve`, `POST /devices/terminal-requests/:id/reject` (`settings.manage`, tenant from `request.tenantId`).

- [ ] **Step 1: Write failing unit specs**: approve creates exactly one terminal under the request's gateway with `parentDeviceId = gateway.id`; a second approve → 409 `REQUEST_NOT_PENDING`; reject then approve → 409; approve after `expires_at` → 409; kds without station → 400 `STATION_REQUIRED` and the request stays pending; a request of tenant B is 404 for tenant A; `gatewayDecisions` of gateway G2 never returns G1's decisions; acknowledge clears the plaintext locator.
- [ ] **Step 2: Write the failing Postgres-tier spec**: two concurrent `approveTerminalRequest` calls on one request → one resolves, one 409, one `devices` row (use `requireRealConcurrency()` for the race case, as `single-winner-concurrency.postgres.spec.ts` does); the migration applies on PGlite.
- [ ] **Step 3: Run** `npx jest src/modules/devices` and `npm run test:postgres -- terminal-requests` — expect FAIL.
- [ ] **Step 4: Implement** migration, schema, extraction, service methods, DTOs (class-validator: `deviceType` IsIn pos/kds, `verificationCode` Matches `^\d{6}$`, `localRequestId` IsUUID, `name` MaxLength 60), controller routes.
- [ ] **Step 5: Run** the same commands plus `npx tsc --noEmit` — all pass; `migration-integrity.spec.ts` passes.
- [ ] **Step 6: Commit** "Let the owner approve a terminal the gateway has asked about".

### Task 3: Gateway relay worker

**Files:**

- Create: `apps/site-gateway/src/components/pairing-request-relay.ts` + `.test.ts`
- Modify: `apps/site-gateway/src/components/device-pairing.ts` (extract `storeCloudTerminal`), `apps/site-gateway/src/components/cloud-terminal-claim.ts` (HTTP client methods), `apps/site-gateway/src/main.ts` (start/stop the worker)

**Interfaces:**

- Consumes: Task 1 `PairingRequestStore`; Task 2 gateway routes.
- Produces:
  - `DevicePairingService.storeCloudTerminal(claim: TerminalClaim, typedName?: string): CloudRedeemOutcome` — the INSERT + tenant/location mismatch check now inside `redeemFromCloud`, moved out unchanged; `redeemFromCloud` calls it.
  - Uses Task 1's `attachOutcome` to hand the stored terminal's one-time body to the device route.
  - `class PairingRequestRelay { constructor(deps: { store, pairing: DevicePairingService, client: TerminalRequestClient, logger, intervalMs = 2000 }); tick(): Promise<void>; start(): void; stop(): void }` — `tick`: `expireOld`, push `listUnrelayed` then `markRelayed`, fetch decisions, for each approved → `storeCloudTerminal` → on ok `markApproved` + `attachOutcome`, on mismatch/failure log and do NOT acknowledge; rejected → `markRejected`; acknowledge only the applied ones. When nothing is pending, `tick` returns without calling the cloud.

- [ ] **Step 1: Write failing tests**: an approved decision creates one local `device` row and the request becomes `approved`; the same decision delivered twice (no ack yet) creates no second row (primary key) and is acknowledged once; a decision whose claim carries another location is not acknowledged and logs the cloud device id; cloud unreachable leaves requests pending and unrelayed state intact; no pending requests → zero client calls.
- [ ] **Step 2: Run** `npx vitest run src/components/pairing-request-relay.test.ts` — FAIL.
- [ ] **Step 3: Implement** the extraction, client methods (`submit`, `decisions`, `acknowledge`, same auth headers and timeout as `HttpTerminalClaimClient.claim`), the relay, and its start in `main.ts` next to the heartbeat worker (only when the cloud link is configured).
- [ ] **Step 4: Run** `npx vitest run` and `npx tsc --noEmit` in `apps/site-gateway` — pass.
- [ ] **Step 5: Commit** "Relay pairing requests to the cloud and apply the owner's decision".

### Task 4: Admin "Povezivanje restorana" — approve instead of codes

**Files:**

- Modify: `apps/admin-web/app/(dashboard)/locations/connect/page.tsx` (devices step: remove both `AddCard` code cards)
- Create: `apps/admin-web/app/(dashboard)/locations/connect/PendingDevices.tsx` + `.test.tsx`
- Modify: the admin-web devices hooks module that holds `useRevokeDevice` (add `useTerminalRequests(locationId)` polling every 2 000 ms, `useApproveTerminalRequest()`, `useRejectTerminalRequest()`)

**Interfaces:**

- Consumes: Task 2 admin routes and `TerminalRequestView`.
- Produces: `<PendingDevices locationId stations gatewayUrl />`.

Copy (exact): panel heading "Dodavanje uređaja"; instruction "Na novoj kasi ili kuhinjskom ekranu otvorite ovu adresu ili skenirajte QR kod:" followed by `gateway.lanUrls[0]` and its QR (existing `QrCode` component); empty state "Nijedan uređaj ne čeka odobrenje."; card title "Novi uređaj čeka: {suggestedName}"; "Broj za proveru" + code grouped `48 21 73`; question "Da li je isti broj na uređaju?"; name field label "Naziv uređaja"; for kds "Za koju stanicu?" (preselected when exactly one station); buttons "Odobri" (primary) and "Odbij"; duplicate warning "Dva uređaja imaju isti broj. Odbijte onaj koji ne prepoznajete." with Odobri disabled on both.

- [ ] **Step 1: Write failing tests**: two pending requests render two cards with grouped codes; Odobri on a kds card without station is disabled with the reason "Prvo izaberite stanicu."; with one station it is preselected; clicking Odobri calls approve with `{ name, kitchenStationId }`; a 409 `REQUEST_NOT_PENDING` shows its message and refetches; duplicate pair disables both Odobri buttons; the old "Dodaj kasu" / "Dodaj kuhinjski ekran" buttons are gone.
- [ ] **Step 2: Run** `npx vitest run app/(dashboard)/locations/connect` in `apps/admin-web` — FAIL.
- [ ] **Step 3: Implement** hooks and component; mount it in the devices step where the `AddCard` grid was; keep the device list, "Ukloni uređaj", "Zameni gateway" and the "Ako se uređaj ne poveže sam" panel.
- [ ] **Step 4: Run** `npx vitest run` and `npx tsc --noEmit` in `apps/admin-web` — pass.
- [ ] **Step 5: Commit** "Approve new tills and kitchen screens in Povezivanje restorana".

### Task 5: Gateway start page chooser

**Files:**

- Modify: `apps/site-gateway/src/api/setup-page.ts` (+ its test)

**Interfaces:** none new. When the gateway is linked, `GET /` renders the chooser; unlinked it renders today's setup page.

Copy (exact): heading "Šta je ovaj uređaj?"; two large buttons "Kasa" → `/kasa/pairing` and "Kuhinjski ekran" → `/kuhinja/pairing`; footer "Povezan sa: {restaurant} — {location}" when the names are known, else "Povezan".

- [ ] **Step 1: Write failing test**: linked gateway `GET /` contains both links and no code input; unlinked gateway still shows the code input.
- [ ] **Step 2: Run** `npx vitest run src/api/setup-page` (or the existing test file name) — FAIL.
- [ ] **Step 3: Implement**; keep the page's CSP and inline-script rules as they are.
- [ ] **Step 4: Run** `npx vitest run` — pass.
- [ ] **Step 5: Commit** "Ask a new device whether it is a till or a kitchen screen".

### Task 6: Waiting-for-approval screen on the till and the kitchen screen

**Files:**

- Create: `apps/pos-web/src/features/pairing/useApprovalRequest.ts` + `.test.ts`; `apps/kds-web/src/hooks/useApprovalRequest.ts` + `.test.ts` (per-app copies, the repo's per-app pattern; same behaviour)
- Modify: `apps/pos-web/src/routes/PairingPage.tsx`, `apps/kds-web/src/routes/Pairing.tsx` (gateway-served branch only; the cloud-served email login stays)
- Create: `apps/pos-web/src/utils/privateWindow.ts` + test (and the kds-web copy)

**Interfaces:**

- Consumes: Task 1 routes.
- Produces: `useApprovalRequest(deviceType: 'pos'|'kds'): { state: 'starting'|'waiting'|'approved'|'rejected'|'expired'|'error'; verificationCode?: string; message?: string; retry(): void }` — stores `{ requestId, secret, expiresAt }` under the app's own key (`pos_pairing_request` / `kds_pairing_request`), resumes it on mount while not expired, polls every 2 000 ms, and on `approved` hands the body to the app's existing pairing store exactly as the redeem path does today (same function the code path calls), then clears the request key and navigates as after a redeem.
- `isProbablyPrivateWindow(): Promise<boolean>` — `navigator.storage?.estimate()` quota below 120 MiB, or storage APIs throwing.

Copy (exact): heading "Čeka odobrenje"; "Broj za proveru"; code grouped `48 21 73`; "Vlasnik ili menadžer treba da odobri ovaj uređaj u Upravljanju lokalom."; rejected "Zahtev je odbijen." + button "Zatraži ponovo"; expired "Zahtev je istekao." + "Zatraži ponovo"; private window banner "Ovaj prozor je privatan i zaboraviće uparivanje. Otvorite običan prozor." (shown, not blocking).

- [ ] **Step 1: Write failing hook tests** (fake timers, mocked fetch): mount creates one request and shows its code; remount with a stored unexpired request does NOT POST again; stored expired request POSTs a new one; approved body is handed to the pairing store and the request key is removed; rejected → `rejected` and `retry()` POSTs anew; 429 `TOO_MANY_PENDING` → `error` with the server's message.
- [ ] **Step 2: Run** `npx vitest run src/features/pairing` (pos-web) and `npx vitest run src/hooks/useApprovalRequest` (kds-web) — FAIL.
- [ ] **Step 3: Implement** hooks, the private-window check, and the two pages: gateway-served, no credential → the waiting screen replaces the code keypad.
- [ ] **Step 4: Run** both apps' `npx vitest run` and `npx tsc --noEmit`; pos-web `npm run test:browser` for the pairing spec — pass.
- [ ] **Step 5: Commit** "Show a waiting-for-approval screen instead of a code keypad".

### Task 7: Approval on a till when the cloud is unreachable

**Files:**

- Modify: `apps/site-gateway/src/api/routes.ts` (two till-only routes), `apps/site-gateway/src/components/pairing-requests.ts`
- Modify: `apps/pos-web/src/components/AddDeviceDialog.tsx` (+ test)

**Interfaces:**

- Produces: `GET /api/pairing/requests` (device credential of a `pos` terminal) → pending list `{ id, deviceType, suggestedName, verificationCode, expiresAt }[]`; `POST /api/pairing/requests/:id/approve-local` `{ name, kitchenStationId? }` → 201. It needs the till's `X-Employee-Assertion` (core/employee-assertion.ts) carrying `settings.manage` — add `settings.manage` to the assertion's gateway-enforced permission list on both sides (cloud-api issues it, the gateway verifies it) — else 403 `MANAGER_REQUIRED` "Odobriti može samo vlasnik ili menadžer.". Kitchen station choices come from the gateway's catalog snapshot. Allowed only while the last cloud call failed (the relay's `cloudReachable === false`), else 409 `USE_ADMIN` "Internet radi. Odobrite uređaj u Upravljanju lokalom." The local approval stores the terminal through the existing offline-minting path (origin `offline`, registered with the cloud by the heartbeat like Task 29's devices) and marks the request approved; the device then collects as in Task 1.
- Dialog copy: title "Uređaji koji čekaju"; per row the code, name field, station select for kds, "Odobri"; empty "Nijedan uređaj ne čeka.".

- [ ] **Step 1: Write failing tests**: a kitchen-screen credential gets 403 on both routes; a till whose assertion lacks `settings.manage` gets 403 `MANAGER_REQUIRED`; with the cloud reachable approve-local → 409 `USE_ADMIN`; unreachable → 201 and one local `device` row with origin `offline`; the dialog lists pending rows and approves one.
- [ ] **Step 2: Run** gateway and pos-web tests — FAIL.
- [ ] **Step 3: Implement**; remove the 6-digit code UI from `AddDeviceDialog`.
- [ ] **Step 4: Run** both suites and `tsc` — pass.
- [ ] **Step 5: Commit** "Approve a waiting device on a till while the internet is down".

### Task 8: Retire the terminal codes

**Files:**

- Modify: `apps/cloud-api/src/modules/devices/device.service.ts` / `.controller.ts` / `.dto.ts` (`generatePairingCode` refuses `pos`/`kds` with 400 `USE_DEVICE_APPROVAL`; delete `claim-terminal` route and `claimTerminalGrant`, keep `registerTerminalUnderGateway`)
- Modify: `apps/site-gateway/src/api/routes.ts` (delete `/api/pairing/redeem` and `/api/pairing/verify` 6-digit redeem; `/api/pairing/generate` deleted with Task 7's replacement), `apps/site-gateway/src/components/device-pairing.ts` (drop `redeemFromCloud`'s claim call and the code maps), `cloud-terminal-claim.ts` (drop `claim`)
- Modify: `apps/pos-web/src/routes/PairingPage.tsx`, `apps/kds-web/src/routes/Pairing.tsx` (no code keypad on the gateway origin)
- Modify: `apps/admin-web/app/uredjaj/page.tsx` — code entry stays ONLY for gateway codes; a terminal code answers "Uređaji se sada dodaju bez koda: na uređaju otvorite adresu sa nalepnice gateway-a."
- Keep: `/api/pairing/adopt`, `#sacuvaj=` / `#preuzmi=` (their removal belongs to plan 2, when the gateway address stops changing).

- [ ] **Step 1: Update tests first**: delete the specs of removed routes; add a spec that `generatePairingCode` with `deviceType: 'pos'` → 400 `USE_DEVICE_APPROVAL`; a gateway test that `POST /api/pairing/redeem` → 404.
- [ ] **Step 2: Run** the affected suites — FAIL.
- [ ] **Step 3: Delete** the code paths; grep the repo for `claim-terminal`, `redeemFromCloud`, `pairing/verify`, `pairing/generate` and leave none outside git history.
- [ ] **Step 4: Run** cloud-api jest + e2e, site-gateway vitest, admin-web / pos-web / kds-web vitest, all `tsc` — pass.
- [ ] **Step 5: Commit** "Retire typed codes for tills and kitchen screens".

### Task 9: Staging rollout and owner checklist

**Files:**

- Modify: `scripts/smoke-onboarding.mjs` (request → approve via admin API with a test owner token → collect → `/api/pairing/self` answers the type)
- Modify: `infrastructure/nas/README.md` — replace "Ručna provera vlasnika" with the new steps (Serbian, ekavian, numbered, one action per step, DA/NE per step)

- [ ] **Step 1:** Deploy with `infrastructure/nas/deploy.sh`; confirm migration 0046 applied and gateway at schema v20 (`SELECT MAX(version) FROM schema_version`).
- [ ] **Step 2:** Run the smoke script — PASS end to end.
- [ ] **Step 3:** In a real browser on a LAN address: open the gateway root, choose Kasa, approve in admin, PIN screen appears; repeat for Kuhinjski ekran with a station; reject one; let one expire; record evidence.
- [ ] **Step 4:** Commit "Update the onboarding smoke and the owner checklist for device approval"; hand the checklist to the owner.
