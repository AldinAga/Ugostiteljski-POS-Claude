# Owner Mobile App — Status Audit (2026-09-27)

Read-only audit of `apps/owner-mobile` (Expo / React Native app for restaurant
owners). No repo files were modified as part of this audit.

## 1. Structure: screens, routers, endpoints

**Navigation tree** (`src/navigation/`):

```
RootNavigator (native-stack, headerShown:false)
├─ Auth (AuthNavigator, unauthenticated)
│   ├─ Login            -> LoginScreen
│   └─ ForgotPassword   -> ForgotPasswordScreen
└─ Main (MainNavigator, authenticated)
    ├─ Tabs (MainTabNavigator, bottom tabs, 5 max)
    │   ├─ DashboardTab   -> DashboardScreen
    │   ├─ ReportsTab     -> ReportsScreen
    │   ├─ AlertsTab      -> AlertsScreen
    │   ├─ RestaurantsTab -> RestaurantsScreen
    │   └─ SettingsTab    -> SettingsScreen
    ├─ Inventory  -> InventoryScreen  (pushed, reached from Dashboard quick action)
    └─ Profile    -> ProfileScreen    (pushed, reached from Settings)
```

Screen-by-screen, what it shows and which endpoint it calls — every endpoint
below was grep-verified against the live `@Controller`/`@Get`/`@Post`/`@Patch`
decorators in `apps/cloud-api/src/modules/**`, not assumed from comments:

| Screen                   | Shows                                                                                                                              | Endpoint(s) called                                                                                                    | Verified in cloud-api                                                                                                                                                                                                                                                                               |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **LoginScreen**          | Email/password form, tenant-misconfiguration error path                                                                            | `POST /auth/login`                                                                                                    | `auth.controller.ts:67` — confirmed, bearer-only, `LoginDto{tenantId,email,password}`                                                                                                                                                                                                               |
| **ForgotPasswordScreen** | Deliberately non-functional notice ("not yet available")                                                                           | none (submit path removed)                                                                                            | Correct: no `/auth/password-reset/*` route exists anywhere in `auth.controller.ts`                                                                                                                                                                                                                  |
| **DashboardScreen**      | Revenue/orders/tables/rating stat cards, quick actions, recent activity, 30s auto-refresh                                          | `GET /owner/dashboard`                                                                                                | `owner.controller.ts:23` — confirmed                                                                                                                                                                                                                                                                |
| **ReportsScreen**        | Daily / by-item / by-employee sales tabs, date-range + location filters                                                            | `GET /analytics/sales/daily`, `/analytics/sales/by-item`, `/analytics/sales/by-employee` (each `?locationId&from&to`) | `analytics.controller.ts:21,38,95` — confirmed. `locationId` really is `@IsUUID()`-required per the code comments; the screen's first-location fallback is a legitimate workaround, matching admin-web                                                                                              |
| **AlertsScreen**         | Notification/alert feed with status/severity/location filters, ack action, occurrence dedup counter, recovered state               | `GET /notifications` (paged envelope), `PATCH /notifications/:deliveryId/ack`                                         | `notifications.controller.ts:21,48` — confirmed                                                                                                                                                                                                                                                     |
| **InventoryScreen**      | Reorder-report (items below stock minimum), warehouse filter                                                                       | `GET /inventory/reorder-report`, `GET /inventory/warehouses` (both `?tenantId&warehouseId`)                           | `inventory.controller.ts:753,135` — confirmed. Correctly documented quirk: this controller takes `tenantId` as an explicit **query param**, not from the `TenancyGuard`-derived `request.tenantId` the other controllers use — the client code (`withTenant()` in `inventoryApi.ts`) does inject it |
| **RestaurantsScreen**    | List of restaurants/locations, search, status badges, today's revenue                                                              | `GET /restaurants` (falls back to mock data in `__DEV__` on failure)                                                  | `restaurants.controller.ts` (`apps/cloud-api/src/modules/owner/restaurants.controller.ts:21`) — confirmed                                                                                                                                                                                           |
| **SettingsScreen**       | Theme toggle, notification/biometric toggles (local-only, not wired to any backend), language (stub), link to Profile, app version | none                                                                                                                  | N/A — these toggles do not persist server-side or gate any real feature (see §5)                                                                                                                                                                                                                    |
| **ProfileScreen**        | User avatar/initials, name/email/role, menu (all items are "coming soon" alerts), logout                                           | none directly (uses AuthContext)                                                                                      | N/A                                                                                                                                                                                                                                                                                                 |

**Response-shape match:** Every API wrapper file (`analyticsApi.ts`,
`inventoryApi.ts`, `notificationsApi.ts`, `authApi.ts`) carries an explicit,
current comment block citing the exact controller/DTO file and line-level
contract details (money as integer minor units, `YYYY-MM-DD` business dates,
required UUID params, paged envelope shape, delivery-vs-event id distinction).
These were spot-checked against the live controllers and are accurate. This
codebase's mobile client is unusually well-documented against its backend
contract — better than most first-party admin panels.

**Two pre-existing, deliberate gaps found in the API layer (not bugs):**

- `dashboardApi.ts` and `restaurantsApi.ts` still contain `__DEV__`-only
  mock-data fallbacks left over from early scaffolding (`getMockDashboard()`,
  `MOCK_RESTAURANTS`). They only trigger when the real call throws AND
  `__DEV__` is true, so they cannot leak into a production build, but they are
  dead weight and inconsistent with `analyticsApi.ts` / `inventoryApi.ts` /
  `notificationsApi.ts`, which have no mock fallback at all.
- `dashboardApi.getRestaurantDashboard`, `getRevenueSeries`,
  `restaurantsApi.get`, `getDashboardStats`, `getTodayRevenue` are exported
  but never called from any screen — unused surface area.

## 2. Auth

- **Login:** `POST /auth/login` with `{ tenantId, email, password }`. Tenant
  id comes from a single build-time value (`EXPO_PUBLIC_DEFAULT_TENANT_ID` or
  `app.json`'s `expo.extra.defaultTenantId`, currently **empty string** in
  `app.json:44** — see §4 config gaps). One tenant per install; there is no
tenant-picker UI and no tenant-discovery endpoint, matching the same
constraint `pos-web` already lives with.
- **Token storage:** `expo-secure-store` (`SecureStore.getItemAsync` /
  `setItemAsync` / `deleteItemAsync`) via `useSecureStorage()`, with a
  `localStorage` fallback only for `Platform.OS === 'web'`. Stores
  `AUTH_TOKENS` (`{accessToken, expiresAt}`) and `USER_DATA` as JSON strings.
  This is the correct native-secure mechanism (Keychain/Keystore-backed).
- **Refresh:** **None, deliberately.** `cloud-api`'s `/auth/login` issues one
  short-lived bearer token and there is no `/auth/refresh` route or refresh
  token in the response. This is documented in three places
  (`authApi.ts`, `client.ts`, `AuthContext.tsx`) with the same rationale, and
  matches the live `auth.controller.ts` (only `register`, `login`, `me`,
  `ws-ticket`, `logout` exist). A 401 anywhere triggers `onAuthFailure` in the
  axios interceptor, which clears the session and routes back to Login with
  `sessionExpired: true`. On cold start, `AuthContext.initializeAuth()` checks
  the stored `expiresAt` against `Date.now() + 5s` and force-clears an
  expired token rather than attempting silent refresh.
- **Logout:** Local-only. `authApi.logout()` is a no-op network call (kept as
  a single entry point for future server-side revocation). One real gap: the
  comment in `authApi.ts` says cloud-api "exposes no POST /auth/logout" —
  **this is now stale**. `auth.controller.ts:162` does have a `POST
/auth/logout`, added since that comment was written. However it is a
  **cookie-session** logout (`SessionCookieService`, CSRF-checked,
  `@SkipAuth`/`@SkipTenancy`) built for the cookie-based web/admin login flow,
  not the bearer-token mobile flow — so the mobile app genuinely still has no
  way to revoke its own access token server-side. The comment's conclusion is
  still functionally correct, but the "no such route" premise is wrong and
  should be corrected to "exists, but is the cookie-session route, not
  applicable to this app's bearer flow" to avoid a future contributor being
  confused when they find it.
- On logout/expiry, `clearSessionData()` (`utils/sessionReset.ts`) additionally
  wipes the offline snapshot cache and persisted filter preferences — a
  correct and non-obvious step given these are described as **shared-tablet**
  concerns (comments reference "the shared tablets this app runs on"),
  preventing one employee's cached revenue/alerts from being shown to the
  next signed-in user.

## 3. Quality: typecheck, tests, lint

Ran directly, from a repo checkout, no packages modified:

- **`npx tsc --noEmit`** → **exit 0, zero errors.**
- **`npx vitest run`** → **all 13 test files, 248 tests passed**, ~2.2s.
  Files covered: `notificationsApi`, `inventoryApi`, `analyticsApi`,
  `authApi`, `routes.contract` (an explicit test asserting the URL paths
  called match the ones documented), `resourceRun`, `crashReporter`,
  `snapshotCache`, `freshness`, `sessionReset`, `durableStore`,
  `preferences`, `version`. Pure-logic modules (formatting, sorting,
  urgency ranking, freshness labelling) are unit-tested; screens themselves
  have no component/render tests (no RTL/Detox present in this app).
- **`npx eslint src/ --ext .ts,.tsx`** → **exit 0, clean**, no output.

This app is in noticeably better health than "typical WIP mobile app" — it
typechecks, lints clean, and has a real (if logic-only) test suite that
actually exercises contract assumptions against literal route strings.

## 4. Stack currency

- **Expo SDK:** `~51.0.0`. Current stable as of this audit's timeframe is
  SDK 54 (Expo ships roughly quarterly; SDK 51 is now **~3 major versions**
  behind). SDK 51 predates the New Architecture becoming default, predates
  several `expo-notifications`/`expo-file-system` API changes, and is past
  its normal 12-month support window from a 2024-Q2 release.
- **React Native:** `^0.74.5` — correspondingly dated (current stable lines
  are 0.75+/0.76+ with the New Architecture on by default).
- **React:** `^18.2.0` — fine, no urgency there.
- **Navigation:** `@react-navigation/*` all pinned to `^7.x` — current major,
  no action needed.
- **Other deps of note:** `react-native-screens` is pinned to an **exact**
  `3.31.1` (not a caret range) while everything else floats — likely pinned
  deliberately for an SDK-51 compatibility issue; worth a comment if not
  already understood by the team. `expo-file-system` is also pinned exact at
  `17.0.1`.
- **Upgrade estimate (SDK 51 → 54):** Medium-to-large (M/L). Expo's own
  upgrade path is incremental (51→52→53→54), each step needs
  `npx expo install --check` + a native rebuild + manual review of the
  Expo SDK changelog's breaking changes (New Architecture defaults changed
  across this range, `expo-notifications` had permission-API churn matching
  code already worked around here with `as any` casts in
  `usePushNotifications.ts` — those casts are themselves a symptom of a
  version mismatch between installed types and used APIs). Because this app
  has no native code of its own (no `ios/`/`android/` folders — pure managed
  workflow) the risk is lower than a bare-RN app, but 4 dependent workspace
  packages (`@pos/api-client`, `@pos/contracts`, `@pos/logging`,
  `@ugostiteljski/ui-mobile`) must be confirmed compatible too — see §6 for
  the currently-unused `ui-mobile` package.
- **`app.json` / config:**
  - Bundle ids: `com.ugostiteljskipos.owner` (iOS `bundleIdentifier` and
    Android `package`) — consistent, real-looking values, not a placeholder.
  - Icons/splash: `assets/icon.png`, `assets/adaptive-icon.png`,
    `assets/splash.png`, `assets/notification-icon.png` all present as files.
  - `extra.apiUrl` is set to a production-looking URL
    (`https://api.ugostiteljskipos.com/api/v1`) but `extra.defaultTenantId`
    is an **empty string** — meaning any EAS build made from this file as-is
    fails every login attempt with `TenantNotConfiguredError` until an env
    var or a per-build `app.config.js` override supplies a real tenant UUID.
    This is a real operational trap for whoever runs the next build.
  - `extra.eas.projectId` is still the literal placeholder
    `"your-project-id-here"` — **EAS builds/updates are not configured.**
  - **`eas.json` does not exist in this app.** No build profiles
    (development/preview/production) are defined at all — `eas build` would
    fail outright today, not just misconfigure.
  - **Push notifications:** `expo-notifications` is installed and configured
    correctly at the plugin level (`app.json` plugin entry with icon/color,
    Android `permissions: ["NOTIFICATIONS"]`, iOS
    `UIBackgroundModes: ["remote-notification"]`). Client code
    (`usePushNotifications.ts`) requests permission, gets an Expo push token,
    and POSTs it to the real, verified `POST /notifications/push-tokens`
    route. **However, `usePushNotifications()` is never called from
    anywhere in the app** — no screen or provider invokes the hook, so in
    practice no owner-mobile install ever registers for push today despite
    all the plumbing existing and being correct. This is the single most
    actionable "almost done" gap in the codebase.

## 5. Gaps vs. a 2026 owner app

| Capability              | Status                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Live revenue today      | Partial — Dashboard shows `totalRevenue`/`ordersToday` with 30s polling (not push/websocket), Restaurants list shows per-location today revenue                                                                                                                                                                                                           |
| Sales by hour/category  | Missing hour-of-day; by-item and by-employee exist, by-category does not (cloud-api's `analytics.controller.ts` also has no by-category route, so this is a backend gap too, not just a client omission)                                                                                                                                                  |
| Open tables/orders      | Dashboard shows an aggregate `activeTables.active/total` count only; no per-table or per-order drill-down anywhere in this app (that detail exists in the POS/KDS surfaces, deliberately not mirrored here per `InventoryScreen`'s own doc comment about scope)                                                                                           |
| Shifts / cash sessions  | Missing entirely — `analytics.controller.ts` exposes `GET /analytics/cash/sessions` and `/analytics/cash/trend` server-side, but owner-mobile calls neither                                                                                                                                                                                               |
| Low stock alerts        | Present — `InventoryScreen` (reorder report) + `AlertsScreen` surfaces `inventory.negative_stock`/`out_of_stock`/`low_stock` events, using matching urgency thresholds by design                                                                                                                                                                          |
| Guest requests          | Missing — no concept of it anywhere in this app (guest-facing flows live elsewhere in the monorepo)                                                                                                                                                                                                                                                       |
| Discount approvals      | Missing — no approval workflow surfaced; `ReportsScreen` shows historical discount totals only, read-only                                                                                                                                                                                                                                                 |
| Push notifications      | Wired end-to-end in code but **dead** — hook exists, route is correct, but nothing calls it (see §4)                                                                                                                                                                                                                                                      |
| Multi-location switcher | Partial — filter chips exist per-screen (Reports/Alerts/Inventory each independently let you pick a location/warehouse), but there is no global "current location" concept/switcher in the header or Dashboard; Dashboard itself has no location filter at all (always all-tenant aggregate)                                                              |
| Dark mode               | Present — `ThemeContext` + `THEME_CONFIG`, persisted to SecureStore, toggle in Settings, `userInterfaceStyle: automatic` in `app.json`                                                                                                                                                                                                                    |
| Offline caching         | Present and comparatively sophisticated — `useResource`/`snapshotCache`/`resourceRun`/`freshness` give every data screen a durable last-known-good snapshot, an explicit "Podaci kasne"/offline freshness bar, and a foreground-only polling refresh. This is a genuine strength relative to most owner apps at this stage                                |
| Biometrics              | **UI-only stub** — `SettingsScreen` has a "Biometrijska prijava" switch (`biometricsEnabled` local `useState`, never persisted, never wired to `expo-local-authentication` or any gate on app resume). No such package is even a dependency. This is a labelled toggle that does nothing — worse than simply absent, because it implies a working feature |

Other stubs found the same way (toggle/menu item exists, action is a
"coming soon" alert, not wired to anything): Settings' push-notification
switch (separate from the dead push-registration hook — this one is a bare
local boolean), Settings' language picker, and 4 of 5 Profile menu items
(Licni podaci, Obavestenja, Pomoc i podrska, Uslovi koriscenja, Privatnost).

## 6. Design quality

- **No shared design-token/UI-kit usage despite one being a dependency.**
  `@ugostiteljski/ui-mobile` is listed in `package.json` (`workspace:*`) but
  **zero files under `src/` import from it** (grep-confirmed). All UI is
  local, hand-rolled components (`Card`, `StatCard`, `FilterChips`,
  `ScreenState`) plus inline `StyleSheet.create` blocks per screen, with
  colors pulled from `theme.colors.*` (`ThemeContext`/`THEME_CONFIG`) rather
  than the shared package's tokens. Either the shared package should be
  adopted here (consistency with other apps in the monorepo) or the unused
  dependency should be dropped — right now it's dead weight pulled into
  every install and a maintenance trap (two sources of truth for "what is
  the primary color").
- **Accessibility is a genuine strength.** Nearly every interactive element
  across every screen carries `accessibilityRole`, `accessibilityLabel`, and
  often `accessibilityHint`/`accessibilityState` — e.g. Dashboard's logout
  button, Alerts' ack button (`disabled` state reflected via
  `accessibilityState`), Reports' and Inventory's list rows use
  `accessible + accessibilityLabel` to collapse a multi-Text row into one
  screen-reader utterance instead of reading fragments. Color is never the
  sole signal — `DataFreshnessBar` and severity badges pair color with text
  and an icon. Touch targets on the ack button are explicitly `minHeight: 44`
  (Apple/Android minimum). This is materially better accessibility coverage
  than most of the other apps in this monorepo are likely to have.
- **Consistency:** All screens follow the same loading/error/empty pattern
  (`LoadingState`/`ErrorState`/`EmptyState` from `ScreenState.tsx`) and the
  same freshness-bar + filter-chips + list layout, which reads as one
  coherent app rather than five screens built independently — a real
  strength for a 2026-standard bar.
- **Localization:** All user-facing strings are Serbian (Latin script,
  matching the repo-wide convention); code comments are English. Diacritics
  are consistently dropped (e.g., "Nista", not "Ništa") — consistent within
  this app, presumably a deliberate charset/keyboard decision, not a bug.

## 7. Recommended roadmap

**Phase 0 — Fix what's already 90% built (S, low risk)**

- Wire `usePushNotifications()` into `App.tsx`/`AuthContext` so push
  registration actually fires after login. All server-side and hook code
  already exists and is correct; this is purely a "nobody calls the hook"
  gap. (S)
- Set a real `extra.defaultTenantId` and `extra.eas.projectId` in `app.json`
  (or document the required env vars in a README) before the next build is
  attempted, and add an `eas.json` with at minimum development/production
  profiles. Without this, `eas build` fails immediately. (S)
- Remove or wire up the dead UI stubs: biometrics toggle either implemented
  via `expo-local-authentication` or removed; Settings' local push toggle
  either bound to actual OS permission state or removed. Fixing the illusion
  of a working feature is higher priority than adding a new one. (S)
- Correct the stale "`no POST /auth/logout`" comment in `authApi.ts` per §2.
  (S, doc-only)
- Decide on `@ugostiteljski/ui-mobile`: adopt it or drop the dependency. (S)

**Phase 1 — Close real functional gaps (M)**

- Add a real global location/tenant switcher on Dashboard (today it's
  always an all-location aggregate, while every other screen has its own
  independent location filter) — needed before "multi-location" can be
  called done. (M)
- Add cash-session / shift visibility, surfacing the already-existing
  `GET /analytics/cash/sessions` and `/analytics/cash/trend` cloud-api
  routes — no backend work needed, just a client screen. (M)
- Remove the leftover `__DEV__` mock-data fallbacks in `dashboardApi.ts` /
  `restaurantsApi.ts` and the unused exported methods (§1), or promote them
  to intentionally-documented dev fixtures if kept for demo purposes. (S)

**Phase 2 — Stack currency (M/L, plan around a release lull)**

- Upgrade Expo 51 → 54 (staged, one major at a time), re-verify
  `expo-notifications` permission APIs (the existing `as any` casts in
  `usePushNotifications.ts` are a signal of exactly this kind of drift),
  confirm workspace packages (`@pos/api-client`, `@pos/contracts`,
  `@pos/logging`, `@ugostiteljski/ui-mobile`) build against the new SDK, and
  re-run the full typecheck/test/lint suite (all currently green, so this
  gives a clean baseline to diff against). Managed workflow (no native
  folders) keeps this lower-risk than a bare-RN app, but still needs a real
  device/simulator smoke test pass since none of the current tests touch
  rendered screens. (M/L)
- No urgency on React Native Navigation, React, or most other deps — already
  current majors.

**Phase 3 — New capabilities for a 2026 bar (L, needs product input)**

- Sales-by-hour and sales-by-category views (needs new cloud-api analytics
  endpoints — not just a client change).
- Open-table/order drill-down (deliberately out of scope today per
  `InventoryScreen`'s own documented reasoning about read-only owner scope —
  revisit only if product wants live floor visibility on mobile).
- Discount-approval workflow, guest-request visibility — both need new
  backend surfaces entirely; treat as full features, not client gaps.
- Real biometric app-lock (once the current stub is either removed or
  scoped as a real feature request).

## Risks and caveats for the above

- No render/interaction tests exist for any screen (only pure-logic unit
  tests) — a UI regression during the Expo upgrade would not be caught by
  `npm test`; plan for manual smoke testing per screen.
- `react-native-screens` and `expo-file-system` are pinned to exact
  versions; the reason for the exact pin was not documented in this app and
  should be understood before an SDK bump potentially conflicts with them.
- The tenant-per-install / no-refresh-token architecture is a `cloud-api`-wide
  constraint, not something this app can fix unilaterally — any "add session
  refresh" or "add tenant switcher for the SAME login" ask requires backend
  changes first.
