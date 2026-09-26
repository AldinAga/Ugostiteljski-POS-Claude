# Guest requests — "Pozovi konobara" / "Zatraži račun" (feature #4)

**Status:** design approved in chat 2026-09-26 (approach A, presentation "toast + bedž na stolu").

## 1. Goal

A guest at a table, in the QR menu, taps "Pozovi konobara" or "Zatraži račun"; every POS till of
that location sees it within ~1 s (toast + sound + pulsing badge on the table), one waiter taps
"Preuzeto", the badge disappears everywhere and the guest sees "Konobar dolazi". Success = that
round trip on the Docker stack, with screenshots of the guest button state, the POS toast and the
table badge.

## 2. What exists (reuse, do not rebuild)

- guest-web: `/t/:token` → `POST /guest/session` mints a scoped guest access token carrying
  `tenantId, locationId, tableId, tableLabel` (`apps/cloud-api/src/modules/guest/`). Guest calls go
  to cloud-api directly (no site-gateway, no offline design).
- Realtime: cloud-api `KdsGateway` on `/ws/kds` (WsAdapter), ticket-authenticated; pos-web already
  subscribes (`useOrderReadyNotifications.ts`, `order-ready:subscribe` → `order:ready` toast via
  `useNotificationStore().addToast`).
- pos-web `TablesPage.tsx` / `FloorPlan.tsx` render tables with status chips.

## 3. Design

### 3.1 cloud-api

- **Table `guest_requests`** (hand-written migration + journal entry, house style):
  `id uuid pk, tenant_id, location_id, table_id, type text check in ('call_waiter','request_bill'),
  status text check in ('open','acknowledged') default 'open', created_at, acknowledged_at null,
  acknowledged_by uuid null (employee)`. Partial unique index
  `(tenant_id, table_id, type) where status = 'open'` — at most one open request per table and type.
- **Guest endpoint** `POST /guest/requests { type }` — guest token only; tenant, location and table
  come from the token, never from the body. Idempotent: if an open request of that type exists for
  the table, return it (200) instead of creating another (created → 201). Throttle 5/min per token.
  `GET /guest/requests` returns the table's requests from the last 2 hours (for the guest's status).
- **Staff endpoints** (JWT + tenancy, location from the authenticated principal/device):
  `GET /guest-requests?status=open` (location's open requests, oldest first, with `tableLabel`);
  `POST /guest-requests/:id/acknowledge` — claim with a conditional UPDATE
  (`where id and tenant and status='open' returning`); a second concurrent acknowledge gets 409
  „Zahtev je već preuzet“.
- **Push:** after create/acknowledge, broadcast over the existing WS gateway to clients subscribed
  to that location: `guest-request:created` / `guest-request:acknowledged` with the request row.
  Subscription message `guest-requests:subscribe` (same ticket auth as order-ready).
- Permission: acknowledge requires an authenticated employee of the tenant (no new RBAC permission).

### 3.2 guest-web

- Two buttons on the menu screen (sticky footer, ≥48px): "🔔 Pozovi konobara", "🧾 Zatraži račun".
- After a tap: button shows „Konobar je pozvan ✓“ and is disabled while the request is open; when
  acknowledged: „Konobar dolazi“ (status refreshed every 10 s while a request is open; no WS for guests).
- Errors: offline / 5xx → inline message „Nije uspelo — pokušajte ponovo“ with retry.

### 3.3 pos-web

- New store `guestRequests` (open list keyed by id) fed by WS messages and a 15 s REST refresh
  (the refresh is the safety net when WS drops — no request may be lost).
- On `created`: toast „Sto 4 — traži račun“ / „Sto 4 — poziva konobara“ with a short sound
  (respect a mute setting if one exists) and a pulsing badge (🔔/🧾) on that table in `FloorPlan`;
  header counter of open requests.
- Tap badge or toast → confirm „Preuzeto“ → acknowledge; on success or on `acknowledged` push the
  badge disappears on every till. 409 → treat as done (someone else took it).
- Motion: pulse via CSS transform/opacity, disabled under `prefers-reduced-motion`.

## 4. Error handling

- Guest token expired → existing re-scan flow message.
- WS down on POS → REST refresh every 15 s keeps the list correct.
- Acknowledge race → exactly one winner (conditional UPDATE), loser gets 409 and drops the badge.

## 5. Testing

- cloud-api (Jest): create uses token scope (body cannot pick another table/tenant); idempotent open
  request; throttle; acknowledge claim + 409; staff list tenant/location scoped; push payload.
  Postgres tier: partial unique index and concurrent acknowledge single winner.
- guest-web / pos-web (Vitest): store logic (dedupe, WS + refresh merge, 409 handling, status text).
- Docker end to end with screenshots (guest button states, POS toast, table badge, cleared badge).

## 6. Out of scope

Push to waiters' phones, per-waiter table assignment, request history/analytics, guest free-text
messages, offline (site-gateway) path for guests.
