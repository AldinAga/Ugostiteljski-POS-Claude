# Owner Mobile — Phase 0 + 1 Design (2026-09-28)

Status: approved by the user 2026-09-28 (scope below is the approved design,
refined against the code as of `master` @ `9458671`). Input audit:
`docs/superpowers/specs/2026-09-27-owner-mobile-audit.md`.

## 0. Facts this design is built on (grep-verified 2026-09-28)

| Fact                                                                                                                                                                                                                                                                | Where                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `POST /auth/login` needs `{tenantId,email,password}`; `@SkipAuth @SkipTenancy`, `@Throttle 5/60s`, generic `401 'Invalid email or password'`                                                                                                                        | `apps/cloud-api/src/modules/auth/auth.controller.ts:68-128`                       |
| Email is unique **per tenant** only (`employees_email_tenant_idx`) — one email can exist in N tenants                                                                                                                                                               | `schema/index.ts:526`                                                             |
| `PasswordHasherService.verify(plain, stored)` (argon2id, legacy PBKDF2)                                                                                                                                                                                             | `common/security/password-hasher.service.ts:43`                                   |
| Owner/admin = system role named `owner`/`admin` → full permission set                                                                                                                                                                                               | `modules/auth/rbac.service.ts:86-90`, `database/seed-role-specs.ts`               |
| Plan tiers: Free = devices,catalog,orders,payments,receipts; Starter += cash,production,**analytics**,**notifications**; Pro += **inventory**,procurement,delivery; Enterprise += fiscalization,audit                                                               | `modules/subscription/plan-tiers.ts`                                              |
| `ModuleGuard` 403 message: `Module '<key>' is not entitled for this tenant` (or `... requires dependency ...`, or `... disabled for this tenant by central override`)                                                                                               | `common/guards/module.guard.ts:118-184`                                           |
| `/owner/*` and `/restaurants/*` are `@RequireModule('analytics')` → **a Free tenant's owner gets 403 on the dashboard itself**                                                                                                                                      | `modules/owner/*.controller.ts`                                                   |
| `/notifications/push-tokens` POST/GET/DELETE `:tokenId` exist, `notifications.manage_preferences`, module `notifications` (Starter+)                                                                                                                                | `notifications.controller.ts:127-145`                                             |
| `cash.difference_above_limit` (in_app+push) is already raised on every non-zero close variance; `inventory.low_stock` (in_app+push) already raised                                                                                                                  | `payment.service.ts:524-555`, `inventory.service.ts:646`                          |
| Guest requests: `GuestRequestsService.createForTable` returns `created:true` only on a real insert; module imports nothing                                                                                                                                          | `modules/guest-requests/*`                                                        |
| Pipeline: `NotificationsService.raiseEvent` → rule engine (dedupKey + cooldown) → dispatch → BullMQ `notification` queue → cloud-worker `NotificationWorker` → `ExpoPushProvider` / `NoopPushProvider` (honest `failed`)                                            | `notifications/*`, `cloud-worker/src/notifications/*`                             |
| cloud-api has **no scheduler** (`@nestjs/schedule` absent); cloud-worker registers repeatable BullMQ jobs                                                                                                                                                           | `kds.service.ts:1083-1091`, `cloud-worker/src/workers/index.ts:155`               |
| Open cash sessions: `GET /payments/cash-sessions?locationId&status=open` (`payments.view`, module `payments`, Free+). Closed with variance: `GET /analytics/cash/sessions?locationId&from&to` (`analytics.reports.view`, Starter+) — returns closed/reconciled only | `payment.controller.ts:98`, `analytics.controller.ts:110`, `analytics.service.ts` |
| `locations.timezone` (default `Europe/Belgrade`)                                                                                                                                                                                                                    | `schema/index.ts:112`                                                             |
| owner-mobile: Expo SDK 51, platforms `ios`,`android` only; `react-native-web` / `@expo/metro-runtime` **not** in the pnpm store (react-dom 18.3.1 is)                                                                                                               | `apps/owner-mobile/app.json`, `node_modules/.pnpm`                                |
| Local stack ports in use: 13000 api, 13001 admin, 13002 central, 13005 guest, 18081 pos, 18082 kds, 13100 gateway, 15432, 16379, 18080, 15540 → **13006 is free**                                                                                                   | `infrastructure/docker/.env`                                                      |

## Phase 0

### P0.1 Build configuration

- `app.json` → replaced by `app.config.ts` (dynamic config) so `projectId`,
  `apiUrl` come from env, never a placeholder:
  - `ios.bundleIdentifier` / `android.package` = `rs.ugostiteljski.owner`.
  - `extra.eas.projectId = process.env.EXPO_PUBLIC_EAS_PROJECT_ID` — **omitted
    entirely when unset** (no `"your-project-id-here"`). Push registration
    then refuses with an honest reason (see P0.3), it does not fake a token.
  - `extra.defaultTenantId` removed (P0.2 makes it unnecessary).
  - `platforms: ['ios','android','web']`, `web.bundler: 'metro'`,
    `web.output: 'single'` (needed for the Docker web export, §V).
  - icon/adaptive-icon/splash/notification-icon keep existing asset paths
    (files exist); splash background `#1a1a2e`.
- `eas.json` profiles: `development` (dev client, internal), `preview`
  (internal distribution — Android `apk`, iOS internal/ad-hoc), `production`
  (store: Android `app-bundle`, `autoIncrement`). Each profile sets
  `env.EXPO_PUBLIC_API_URL`. `cli.appVersionSource: "remote"`.
- Native EAS build is **out of scope** until the user creates an Expo
  account; `eas.json` validity is checked by a unit test (JSON shape), not by
  running `eas build`.
- Remove `@ugostiteljski/ui-mobile` from `package.json` (zero imports).
- Add web deps (`react-native-web ~0.19.10`, `react-dom 18.2.0`,
  `@expo/metro-runtime ~3.2.1`) — these are the SDK-51 pins
  (`npx expo install` resolves them). **Needs network once**; offline install
  fails. If the network is unavailable the task stops and reports; it does
  not vendor or fake them.

### P0.2 Login without a preconfigured tenant

New endpoint `POST /auth/login/discover` (`@SkipAuth @SkipTenancy`,
`@RequireModule('identity')` inherited pattern, `@Throttle 5/60s` — same
bucket size as `/auth/login`, `Cache-Control: no-store`).

Request `{ email, password }` (`@IsEmail`, `@IsString @MinLength(1) @MaxLength(200)`).

Algorithm (`LoginDiscoveryService.discover`):

1. Normalise email by trimming only, then match it exactly — the same rule
   `/auth/login` applies (`EmployeeService.findByEmail`). Lowercasing here would
   "discover" tenants that `/auth/login` then rejects for the same email.
2. Select up to **10** candidate rows: active employees with that email and a
   non-null `password_hash`, joined to tenants with `status = 'active'`.
   Cap is a DoS bound (each verify is ~50 ms argon2).
3. Verify the password against **every** candidate (no early exit), and when
   there are zero candidates verify once against a process-lifetime dummy
   argon2 hash — so response time does not reveal whether the email exists.
4. Keep only tenants whose verify succeeded. Zero → `401 'Invalid email or
password'` (byte-identical to `/auth/login`). ≥1 → `200 { tenants: [{ tenantId, tenantName }] }`
   sorted by name.

Security properties: a wrong password yields exactly the same 401 whether
the email exists in 0, 1 or 5 tenants → no tenant enumeration. Tenant names
are only returned to someone who proved the password. The endpoint issues no
token; the client then calls the existing `/auth/login` with the chosen
`tenantId` (one tenant → automatic, no picker). Two throttled calls per
login is within 5/60 s. Turnstile: if `turnstileService.isEnabled()` the
discover endpoint enforces it exactly like login (same field
`turnstileToken`); mobile has no Turnstile widget, so an operator who enables
Turnstile blocks mobile login — documented, not worked around.

RBAC coverage: `@SkipAuth` routes are out of scope of
`require-permission-coverage.spec.ts` (spec line 19); no allowlist entry.

Mobile: `LoginScreen` → `authApi.discoverTenants` → 1 tenant: login; N:
`TenantPickerScreen` (list of names, "Izaberite objekat"); remembered last
`tenantId` is **not** persisted (shared-device rule, `sessionReset.ts`).
`EXPO_PUBLIC_DEFAULT_TENANT_ID` support is removed; `TenantNotConfiguredError`
deleted.

### P0.3 Push

Client (`src/push/pushRegistration.ts`, pure, injectable deps):

- After a successful login (AuthContext `persistSession`), `registerPush()`:
  permission → if `projectId` missing → `{ status: 'unavailable', reason:
'EAS projectId nije podešen' }`; if not a device (web/simulator) →
  `unavailable`; if denied → `denied`; else `getExpoPushToken` → `POST
/notifications/push-tokens {token, platform}` → store returned `id` in
  SecureStore (`@pos/push_token_id`). 403 not-entitled → `not_entitled`
  (Free plan: push silently unavailable, Settings says why).
- On logout, **before** clearing the bearer: `DELETE
/notifications/push-tokens/:id` (best effort, 2 s timeout), then delete
  the stored id. On 401-driven expiry the token cannot be revoked (no
  bearer) — documented; server-side the delivery path already drops
  tokens Expo reports as `DeviceNotRegistered`.
- Fixes the existing hook's bugs: `finalStatus` computed before the
  permission request; `sendTokenToServer` closed over a stale `pushToken`.
  The old hook `usePushNotifications.ts` is deleted.
- Settings "Push obaveštenja" row becomes a **read-only status** of the last
  `registerPush()` result (Uključena / Odbijena — otvorite podešavanja
  telefona / Nije dostupno: <reason> / Nije u vašem paketu). No fake toggle.

Server events (all via existing `NotificationsService.raiseEvent`; delivery
by cloud-worker's existing push provider — Noop when `EXPO_ACCESS_TOKEN`
etc. unconfigured, which records `failed` with a reason):

| Event                                                       | Status              | Change                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cash.difference_above_limit` (close with shortage/overage) | exists, in_app+push | none. Owner recipients via default (all active employees filtered by preferences) is kept — changing recipients is out of scope                                                                                                                                                                                                                                                                                            |
| `inventory.low_stock`                                       | exists, in_app+push | none                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `guest.request_created`                                     | **new**             | catalog entry (category `guest`, severity `info`, `in_app`+`push`, cooldown 0, dedupKey `guest.request_created:<requestId>`); raised from `GuestRequestsService.createForTable` only when `created === true`; recipients = owners/admins of the tenant (`OwnerRecipientsService`) so waiters' phones are not spammed; failure to raise never fails the guest's request (try/catch + warn, like `raiseCashDifferenceEvent`) |
| `sales.daily_summary`                                       | **new**             | catalog entry (category `sales`, `info`, `in_app`+`push`, cooldown 72000 s); dedupKey `sales.daily_summary:<locationId>:<YYYY-MM-DD local>`; body `Promet <date>: <revenue> RSD, <n> porudžbina` from `OwnerService.getDashboardStatsForRestaurant`; recipients = owners/admins                                                                                                                                            |

Daily summary scheduling (cloud-api has no scheduler):

- cloud-worker registers repeatable job `owner-daily-summary` every 15 min
  (`*/15 * * * *`), job name `DAILY_SUMMARY`.
- The job `POST`s `${CLOUD_API_INTERNAL_URL}/api/v1/internal/jobs/daily-summary`
  with header `x-internal-job-token: ${INTERNAL_JOB_TOKEN}`.
- cloud-api `InternalJobsController` (`@SkipAuth @SkipTenancy`, excluded from
  proxy identity like other server-to-server routes): constant-time compare of
  the header against `INTERNAL_JOB_TOKEN`; env unset → `503 'Interni poslovi
nisu podešeni'`; mismatch → `401`. Returns `{ raised, skipped }`.
- `OwnerDigestService.raiseDue(now)`: for every active location of every
  active tenant **entitled to `notifications`** whose local time is 23:00–23:59
  (`isDailySummaryDue(now, tz)`), raise the event. Idempotency: the rule
  engine cooldown on the per-day dedupKey; the 15-min cadence means ≤4
  evaluations per location per day, 1 dispatch.
- worker: when `CLOUD_API_INTERNAL_URL` or `INTERNAL_JOB_TOKEN` is unset the
  job throws `UnrecoverableError('daily summary not configured: ...')` — it
  fails loudly and never reports success. Compose passes both vars to
  cloud-api and cloud-worker.

### P0.4 Remove fake UI

- ProfileScreen: remove the entire "coming soon" menu (the audit counted 4;
  the file has 5 — Lični podaci, Obaveštenja, Pomoć i podrška, Uslovi
  korišćenja, Privatnost). Keep avatar/name/email/role + logout.
- SettingsScreen: remove biometrics section, the local push `Switch`
  (replaced by the P0.3 status row) and the language stub.
- `dashboardApi.ts` / `restaurantsApi.ts`: delete `__DEV__` mock fallbacks and
  unused exports (`getRestaurantDashboard`, `getRevenueSeries`, `get`,
  `getDashboardStats`, `getTodayRevenue`).
- Correct the stale "no POST /auth/logout" comment in `authApi.ts`.

### P0.5 Remove `@ugostiteljski/ui-mobile` (see P0.1).

## Phase 1

### P1.1 Smene i kasa (Shifts & cash)

New stack screen `CashSessions` (reached from Dashboard quick action
"Smene i kasa") + detail `CashSessionDetail`.

- Otvorene: `GET /payments/cash-sessions?locationId=<id>&status=open&pageSize=50`
  per location in scope (Free+ — works on every plan).
- Zatvorene: `GET /analytics/cash/sessions?locationId&from&to` (default last 7
  days, local dates) — Starter+; on 403 not-entitled the section shows
  "Nije u vašem paketu (Starter i više)" instead of an error.
- Each row: location name, opened by, opened/closed time, expected vs counted
  (`expectedCashMinor` / `closingCountMinor`), variance `varianceMinor`
  formatted with sign; **variance < 0 in `theme.colors.error` with "Manjak"
  label, > 0 warning color "Višak", 0 success "Tačno"** (color never the sole
  signal).
- Detail: all fields + `reconciliationStaleAt` warning; movements via `GET
/payments/cash-sessions/:id/movements` (payments.view).
- "Sve lokacije" → one request per location (`Promise.allSettled`), merged,
  sorted open-first then `closedAt desc`; a failed location shows a per-location
  error line, not a blank screen.

### P1.2 Global location switcher

- `LocationScopeContext` (`src/stores/LocationScopeContext.tsx`):
  `{ scope: 'all' | <locationId>, setScope, locations }`; persisted via the
  existing preference store under key `global.location` (ends in `.location`
  → automatically session-scoped and wiped on logout by
  `clearSessionScopedPreferences`). A stored id not in the current location
  list falls back to `'all'`.
- `LocationSwitcher` header component (chip "Sve lokacije ▾" / location name,
  bottom-sheet-style modal list) rendered in Dashboard, Reports, Inventory,
  CashSessions headers.
- Applies to: Dashboard (all → tenant aggregate `stats`; one → that
  location's `byLocation` entry), Reports (location param; `'all'` keeps the
  existing first-location fallback because `/analytics/*` requires a
  locationId — the chip shows which one), Inventory (warehouse list filtered
  by `warehouse.locationId` when a location is chosen), CashSessions. The
  per-screen location chips in Reports/Alerts are removed in favour of the
  global scope (Alerts keeps its severity/status chips).

### P1.3 Dashboard live (read-only)

New endpoint `GET /owner/live?locationId=<uuid optional>` in `OwnerController`
(`@RequirePermission('owner.dashboard.view')`, module `analytics` inherited):
`{ generatedAt, locations: [{ locationId, locationName, openTables, openGuestRequests }], totals: { openTables, openGuestRequests } }`.

- `openTables` = count of distinct `orders.table_id` with status in
  (`open`,`sent`,`in_progress`,`ready`,`served`) and non-null table.
- `openGuestRequests` = `guest_requests.status = 'open'`.
- Every query has `tenant_id = request.tenantId`; a `locationId` not belonging
  to the tenant → 404 (location id from client is not authorization).
- Dashboard shows two tiles ("Zauzeti stolovi", "Zahtevi gostiju") polled with
  the existing 30 s `useResource` interval; read-only (no acknowledge).

### P1.4 Entitlement-aware UI

`classifyApiError(err)` → `'not_entitled' | 'forbidden' | 'unauthorized' |
'offline' | 'server' | 'unknown'`. `not_entitled` = HTTP 403 whose message
matches `/is not entitled for this tenant|requires dependency .* not entitled|disabled for this tenant by central override/`.
`ScreenState` gains `NotEntitledState` ("Nije u vašem paketu" + which plan
unlocks it). Per-screen mapping: Dashboard/Restaurants/Reports (analytics,
Starter), Alerts (notifications, Starter), Inventory (inventory, Pro),
CashSessions closed-history (analytics, Starter). `useResource` does not cache
a not-entitled result as a snapshot and does not show the offline bar for it.

Current call matrix after this design (owner holds every permission; the
only gate that bites is the plan):

| Call                                                   | Permission                                    | Module        | Lowest plan |
| ------------------------------------------------------ | --------------------------------------------- | ------------- | ----------- |
| POST /auth/login/discover, /auth/login                 | — (SkipAuth)                                  | identity      | Free        |
| GET /owner/dashboard, /owner/live, /restaurants        | owner.dashboard.view / owner.restaurants.view | analytics     | Starter     |
| GET /analytics/sales/*, /analytics/cash/sessions       | analytics.reports.view                        | analytics     | Starter     |
| GET /notifications, PATCH ack, POST/DELETE push-tokens | notifications.view / manage_preferences       | notifications | Starter     |
| GET /inventory/reorder-report, /inventory/warehouses   | inventory.*                                   | inventory     | Pro         |
| GET /payments/cash-sessions(+movements)                | payments.view                                 | payments      | Free        |

Consequence (ruling): on **Free** the location list (`/restaurants`) is
403, so the switcher cannot list locations. Free owners see Dashboard as
"Nije u vašem paketu" and CashSessions falls back to locations from
`GET /locations` (`venue.view`, module tenancy — core). `useLocations` is
switched to `GET /locations` for that reason (all plans).

## Verification (user rule: local Docker stack only, never GitHub)

- New compose service `owner-mobile-web` (`Dockerfile.owner-mobile-web`):
  `expo export --platform web` with `EXPO_PUBLIC_API_URL=/api/backend`
  (same-origin), served by the shared `nginx-spa.conf` (proxy identity blanked,
  bearer-auth like guest-web), published on **13006**
  (`OWNER_MOBILE_WEB_PORT`).
- `materijali/src/snimanje-owner-mobile.cjs` (pattern of
  `snimanje-ekrana.cjs`): Playwright chromium, viewport 390×844,
  deviceScaleFactor 3, logs in through the UI with the seeded owner
  (`marko@demo.rs`, password read from `DEMO_EMPLOYEE_PASSWORD` in
  `seed.ts` at runtime — never hard-coded), captures login, tenant picker (if
  any), dashboard (all + one location), cash sessions, cash detail, settings,
  light and dark.
- Daily summary verified by calling the internal route with the token from
  `.env` inside the stack and reading `notification_deliveries` (push rows
  `failed` with the Noop reason when Expo is unconfigured — the honest result).

## Known limitations

- **Turnstile locks owner-mobile out.** `login-discovery.controller.ts`
  enforces `turnstileService.isEnabled()` the same as the web login
  controllers, but owner-mobile has no Turnstile widget and never sends
  `turnstileToken` (`authApi.ts`). This fails closed, not open — no hole is
  opened — but an operator who turns Turnstile on for the web apps silently
  breaks every owner login on mobile with no client-side indication why.
  Documented here rather than worked around; see final-review Important #2.
  Follow-up options: a platform-attestation path, or a mobile-exempt route
  with a stricter throttle. Until then, operators who need owner-mobile
  logins must leave Turnstile disabled (see `.env.example`).

## Out of scope

Native EAS builds; Expo SDK upgrade; biometric lock; discount approvals;
guest-request acknowledge from mobile; server-side bearer revocation.
