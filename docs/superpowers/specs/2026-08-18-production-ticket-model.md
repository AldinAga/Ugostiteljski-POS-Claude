# Production Ticket Model — Slice 1 of the Phase 3 KDS Production Domain

**Date:** 2026-08-18
**Status:** Implemented (this slice only — see "Deferred" below)
**Scope:** `ProductionTicket`/`ProductionTicketItem` aggregate + routing snapshot at
send-to-kitchen time + a real KDS-owned state machine. Nothing else moves off
`order_items.status` in this slice.

## 1. Problem

An architectural audit of Phase 3 found its core anti-pattern violation, explicitly forbidden
by the spec (`UGOSTITELJSKI_POS_PHASE_3_KDS_PRODUCTION.md` §212.1, "Kritične anti-pattern
zabrane"):

> 1. `orders.kitchen_status` kao jedino KDS stanje;

`apps/cloud-api/src/modules/kds/kds.service.ts` did exactly that: it bumped
`order_items.status` directly (`sent → preparing → ready`), with no separate Production domain,
no ticket aggregate, no per-round tickets, no routing snapshot, no Expo, no SLA, no recall, no
change/cancel delta events, no device registration (§10: `ProductionStation`, `StationRoute`,
`KdsDevice`, `ProductionTicket`, `ProductionTicketItem`, `ProductionChange`, `ProductionEvent`,
`ProductionSlaPolicy`, `ProductionPrintRoute`, `ProductionDeviceSession`, `ProductionProjection`
— none of these existed).

Closing this fully is a multi-week effort (Expo aggregation, SLA clocks, recall, printer
fallback routing, device sessions, course firing). This document scopes and implements the
smallest real, working, end-to-end vertical slice that proves the correct domain model: **the
`ProductionTicket`/`ProductionTicketItem` aggregate, populated as a routing snapshot at
send-to-kitchen time, with the KDS board and bump flow reading/writing it instead of
`order_items.status`.**

## 2. Coexistence: `order_items` vs `production_tickets`

Per the audit's brief, the two tables now have distinct, non-overlapping responsibilities:

- **`order_items`** (unchanged schema) stays the **POS-facing source of truth** for "what's in
  this order" — the cart, the receipt, billing. POS screens (`apps/pos-web`) keep reading it
  exactly as before; nothing in its API contract changed.
- **`production_tickets` / `production_ticket_items`** (new) become the **KDS-facing source of
  truth** for "what's queued/preparing/ready at a station right now." The KDS board
  (`GET /kds/board`) and bump endpoint (`PATCH /kds/items/:itemId/bump`) now read/write these
  tables, not `order_items.status`.

The two are kept in sync by the same code paths that used to just flip a column:

- **`OrderService.sendItemsToKitchen`** (`apps/cloud-api/src/modules/orders/order.service.ts`)
  still sets `order_items.status = 'sent'` / `sentAt` (POS visibility, unchanged) — and now
  *also* calls a new private helper, `createProductionTickets`, which snapshots the routing and
  creates one `ProductionTicket` + N `ProductionTicketItem` rows per round per station.
- **`KdsService.bumpItem`** (`apps/cloud-api/src/modules/kds/kds.service.ts`) now transitions
  `ProductionTicketItem.status` (the real KDS state) and **mirrors** the same transition onto
  `order_items.status`/`readyAt` (so POS-side visibility — e.g. a waiter's "item ready" glance —
  keeps working unchanged).

This is intentionally the same "new domain owns state, old column becomes a mirror" pattern the
audit asked for — not a big-bang cutover, and not a second independent state machine that can
drift from the first (the mirror write happens in the same transaction as the real write).

## 3. New schema

Added to `apps/cloud-api/src/database/schema/index.ts`, migration
`apps/cloud-api/src/database/migrations/0010_production_ticket_model.sql`:

```
production_ticket_status       enum: queued | preparing | partially_ready | ready | completed | cancelled
production_ticket_item_status  enum: queued | preparing | ready | completed | cancelled

production_tickets
  id, tenant_id, location_id, station_id (FK kitchen_stations)
  source_order_id (FK orders), source_order_number, source_round_id (uuid, not a FK —
    correlates every ticket created by one "send to kitchen" call, across stations)
  order_type_snapshot, table_id (FK tables, nullable), table_display_name_snapshot
  operator_id (FK employees, nullable), priority (varchar, default 'normal', unused — see Deferred)
  status, sent_at, first_started_at, ready_at, completed_at, version
  created_at, updated_at
  UNIQUE (source_round_id, station_id)   -- idempotency guard, see §6

production_ticket_items
  id, production_ticket_id (FK production_tickets), source_order_item_id (FK order_items)
  catalog_item_id (nullable — product id at dispatch time)
  name_snapshot, variant_name_snapshot, quantity_snapshot, modifier_snapshot (jsonb),
    note_snapshot, seat_number_snapshot, course_snapshot, display_order_snapshot
  status, queued_at, started_at, ready_at, completed_at, cancelled_at, version
  created_at, updated_at
  UNIQUE (production_ticket_id, source_order_item_id)
```

Field naming and the entity split follow FAZA 3 §18-19's minimal model list, with a handful of
pragmatic additions beyond that minimum: `variant_name_snapshot`, `seat_number_snapshot`,
`course_snapshot`, `display_order_snapshot` — needed for board-rendering parity with the old
`order_items`-driven board (grouping by course/seat, stable card ordering), and captured as
snapshots (not live-joined) for the same dispatch-time-freezing reason as the rest of the
routing snapshot (§15).

**Environment note:** `drizzle-kit generate` fails silently (exit 1, no stack trace, on both the
modified and an unmodified copy of the schema — confirmed by diffing) in this sandbox,
independent of this change. The migration SQL and `meta/_journal.json` entry were hand-authored
in the same style as the existing `000X_*.sql` files. `meta/0010_snapshot.json` was **not**
regenerated (it's a `drizzle-kit generate`-only artifact used for future diffing, not needed by
`drizzle-kit migrate`); running `pnpm db:generate` once on a machine where the tool doesn't hang
will fill it in without any manual schema changes needed.

## 4. Routing snapshot at dispatch time (§13/§15)

`OrderService.createProductionTickets` (private helper called from `sendItemsToKitchen`, same
transaction):

1. Reads the just-marked-`sent` `order_items` rows (+ their `order_item_modifiers`).
2. Groups them by `kitchenStation` (the existing free-text code column on `order_items`).
3. For each station code, resolves the real `kitchen_stations` row by `(code, locationId)`. If
   none is configured, that group is skipped — no route available (§82) is out of scope for this
   slice; the items stay visible to POS (`order_items.status = 'sent'`) but simply don't appear
   on any KDS board, exactly as before this change (the old code had the same silent-miss
   behavior when `kitchenStation` didn't match any station's `code`).
4. Inserts one `ProductionTicket` (routing snapshot: `stationId`, `tableId` +
   `tableDisplayNameSnapshot` resolved once, `orderTypeSnapshot`) and one `ProductionTicketItem`
   per item in that station's group, with `nameSnapshot`/`modifierSnapshot`/etc. copied from the
   `order_items`/`order_item_modifiers` rows **as they are at this instant**.

Per §15's explicit example: if an admin later changes a product's catalog `kitchenStation` from
`kitchen.hot` to `kitchen.grill`, an already-created ticket is untouched — nothing re-derives
routing from the live catalog after dispatch. This is verified by
`order.service.spec.ts`'s new "kreira ProductionTicket/Item snapshot..." test and is the literal
point of the slice (the anti-pattern was treating `order_items` as always-live KDS state).

## 5. State machine (§21-23)

`ProductionTicketItem.status`: `queued → preparing → ready` (with the `queued → ready` fast-path
kept, matching the old `sent → ready` skip). Implemented identically to the old
`KDS_ITEM_TRANSITIONS` map, just keyed by the new column:

```
queued:    { preparing, ready }
preparing: { ready }
ready:     { }
```

`completed`/`cancelled` exist as enum values (forward-compatible with §21's full graph:
`QUEUED → CANCELLED`, `PREPARING → CANCEL_REQUESTED → CANCELLED`,
`READY → RECALLED/REOPENED → PREPARING`) but are **not reachable in this slice** — no code path
transitions an item to `completed` or `cancelled` yet (see Deferred).

`ProductionTicket.status` is *derived*, never set directly (§20), by
`KdsService.deriveTicketStatus`:

```
all active items QUEUED                  → queued
any PREPARING                            → preparing
all active items READY                   → ready
some READY, some not (excl. completed)   → partially_ready
all active COMPLETED                     → completed
all items CANCELLED (no active left)     → cancelled
```

recomputed and written atomically (same transaction, same `db.transaction` block) every time a
sibling item transitions — never a separate write a client could race.

## 6. What "queued" means vs. the old "sent"

Internal ticket-item statuses are `queued|preparing|ready|completed|cancelled`. The KDS board
API contract (`BoardItem.status`, `apps/kds-web/src/types/kds.ts`) still speaks
`sent|preparing|ready` — unchanged, so `kds-web` needs zero changes. `KdsService` maps
`queued → 'sent'` for the board response and for `orderStatusHistory` bookkeeping
(`INTERNAL_TO_BOARD_STATUS`); `preparing`/`ready` are literally the same word at both layers, so
no mapping is needed there — `KDS_ITEM_TRANSITIONS` is keyed directly by the internal status and
its target values match the DTO's `toStatus` values with no translation.

## 7. Idempotency (partial)

FAZA 3 §212.11 forbids "random retry koji može duplirati production nalog." This slice adds a
**unique index** `(source_round_id, station_id)` on `production_tickets` and
`(production_ticket_id, source_order_item_id)` on `production_ticket_items` as defense-in-depth,
but `sendItemsToKitchen` generates a fresh `sourceRoundId` (`crypto.randomUUID()`) on every call
— it does **not** yet accept or derive a client-supplied idempotency key the way
`SyncService`/`order.created.offline` does (see `2026-08-18-offline-order-creation.md`). A true
retry-safe dispatch (§62-64: `ProductionEvent` envelope + dedup) is **deferred** — noted
explicitly rather than silently left broken.

## 8. Board contract — unchanged

`GET /kds/board` returns the exact same `BoardResponse` shape
(`{ station: {id,code,name}, orders: [{ orderId, ..., items: [{ id, productName, status, ... }] }] }`).
`BoardItem.id` is still the `order_items.id` (via `productionTicketItems.sourceOrderItemId`), so
`PATCH /kds/items/:itemId/bump` and `kds-web`'s `boardApi.bump(itemId, ...)` call are completely
unchanged. `kds.gateway.ts`'s WebSocket protocol (`board:subscribe` / `board:sync`) and its
reuse of `KdsService.getBoard` for both the REST endpoint and the WS snapshot/broadcast are
unchanged. **No `apps/kds-web` source file needed to change** for this slice.

Board *filtering* semantics: only tickets with status in
`{queued, preparing, partially_ready, ready}` are queried, then only items with status in
`{queued, preparing}` are actually shown (same as the old `BOARD_ITEM_STATUSES` — a `ready` item
drops off the board, matching pre-existing behavior; this slice does not add an Expo screen to
pick items up, so "drops off the board" is still the only exit for now).

## 9. What changed, file by file

- `apps/cloud-api/src/database/schema/index.ts` — new tables/enums/relations/types.
- `apps/cloud-api/src/database/migrations/0010_production_ticket_model.sql` (+ `meta/_journal.json`) — new migration.
- `apps/cloud-api/src/modules/orders/order.service.ts` — `sendItemsToKitchen` now also calls new
  private `createProductionTickets`.
- `apps/cloud-api/src/modules/kds/kds.service.ts` — `getBoard` rewritten to read
  `production_tickets`/`production_ticket_items` (+ `orders`/`tables`/`areas` for display);
  `bumpItem` rewritten to transition `production_ticket_items`/`production_tickets` and mirror
  onto `order_items`; `notifyBoardChanged` simplified (station id is now known directly from the
  ticket, no more code→id re-lookup).
- `apps/cloud-api/src/modules/kds/kds.controller.ts`, `kds.dto.ts`, `kds.gateway.ts`,
  `kds-events.service.ts` — **unchanged**, contracts identical.
- Tests updated for the new real behavior (not just made to agree with whatever was built):
  `order.service.spec.ts` (new ticket-creation test), `kds.service.spec.ts` (getBoard/bumpItem
  rewritten against the ticket model), `kds.e2e-spec.ts` (seed now includes
  `production_tickets`/`production_ticket_items`; board test asserts against real ticket-derived
  items instead of a bypassed `db.query.orders.findMany` mock; new test asserts ticket-status
  derivation reaching `READY`), `kds.gateway.e2e-spec.ts` (same seed change; its trimmed
  in-memory store's SQL-predicate parser was extended to support `inArray`, which the new
  `getBoard` needs and the old one didn't).
- `apps/pos-web` — **untouched**. `sendItemsToKitchen`'s HTTP contract from pos-web's
  perspective (`POST /orders/:id/send-to-kitchen`) is unchanged.

## 10. Deferred — NOT in this slice

> **Update (slice 2, same date):** Expo cross-station aggregation, SLA timers, and the POS
> "order ready" notification — the first three items below — are now implemented. See
> `KdsService.getExpo` (`GET /kds/expo`), `KdsService.getBoard`'s `slaState` fields, and
> `KdsGateway`'s `order-ready:subscribe`/`order:ready` messages plus
> `apps/pos-web/src/hooks/useOrderReadyNotifications.ts`. Everything else in this list (recall,
> cancel/change delta events, multi-station fan-out, device registration, printer fallback,
> idempotency key, `priority`) is still genuinely deferred — not touched by slice 2.

Explicitly out of scope, each a real follow-up task:

- ~~**Expo** (§52-56): cross-station aggregation of a table's tickets into one "overall ready"
  view, `ProductionProjection`. Today each station's board is independent, same as before.~~
  **Done (slice 2):** `GET /kds/expo?locationId=...` returns, per order, every station's
  aggregated ticket status plus `overallState`/`allReady` — computed live from
  `production_tickets`/`production_ticket_items` on every read rather than a separate
  materialized `ExpoOrderProjection` table (see slice-2 addendum below for why). When the last
  station's ticket for an order reaches `ready`, `KdsService.bumpItem` also emits a
  `ProductionOrderReady`-equivalent event (`KdsEventsService.emitOrderReady`) exactly once, which
  `KdsGateway` forwards over WS as `order:ready` to any POS client subscribed via
  `order-ready:subscribe` — see §56's "Waiter/POS ready notifikacija".
- ~~**SLA timers** (§39-41, `ProductionSlaPolicy`): no clock/threshold/color-state logic; `sentAt`
  is recorded but nothing acts on elapsed time beyond the existing `elapsedSeconds` display
  field.~~ **Done (slice 2), core-scope only:** `GET /kds/board` now returns a server-computed
  `slaState` (`ok`/`warning`/`critical`) per item (and a worst-of `slaState` per order), compared
  against per-station `warningSeconds`/`criticalSeconds` thresholds read from the existing
  `kitchenStations.settings` jsonb column (`slaWarningSeconds`/`slaCriticalSeconds`), falling back
  to a global default (600s/900s) when a station has no override. A dedicated
  `production_sla_policies` table (§100/§117 `kds.advanced_sla`: per-item, per-order-type, dynamic
  thresholds) is still deferred — "Core Faza 3 koristi jednostavne stabilne thresholds" (§117) is
  what this slice implements, nothing beyond it. `kds-web`'s `OrderCard` now colors item rows and
  the card border on `warning`/`critical` and adds a text badge ("Sporo"/"KASNI") so the signal
  isn't color-only (§42).
- **Recall** (§27): `READY → PREPARING` reopen with permission/reason/audit. The
  `production_ticket_item_status` enum has room for it (`ready` could theoretically transition
  backward) but `KDS_ITEM_TRANSITIONS` doesn't allow it yet.
- **Cancel / change delta events** (§28-35, `ProductionChange`): if a POS item is voided or its
  quantity/modifiers/note change after being sent, nothing today creates a
  `CANCEL_REQUESTED`/acknowledgement flow or a change event on the ticket — the ticket item
  snapshot simply goes stale relative to `order_items`. This is the next most important gap to
  close after this slice.
- **Multi-item-to-multiple-stations** (§14, e.g. a combo routing to both `kitchen.hot` and
  `bar.coffee`): today one `order_items` row routes to exactly one station (its single
  `kitchenStation` string), so it produces at most one `ProductionTicketItem`. The
  `OrderItem 1:N ProductionTicketItem` shape the spec wants is schema-compatible (nothing stops
  two ticket items from sharing a `sourceOrderItemId` in different tickets) but nothing in
  `createProductionTickets` emits more than one yet.
- **KDS device registration/session** (§58-61, `KdsDevice`, `ProductionDeviceSession`): a KDS
  screen is still just an authenticated employee token, not a registered device with its own
  identity/heartbeat.
- **Printer fallback routing** (§76-79, `ProductionPrintRoute`): unaffected by this slice.
- **Idempotency key on send-to-kitchen** (§62-64, see §7 above): a retried
  `sendItemsToKitchen` call generates a new round and (thanks to the unique indexes) will
  usually fail loudly on the second attempt rather than silently duplicating — but that's an
  accidental side effect of the uniqueness constraint, not a designed idempotent-retry path.
- **`priority` field**: column exists (`production_tickets.priority`, default `'normal'`), no
  code reads or sets anything else yet (§37, urgent-order prioritization).

## 11. Honest scope assessment

This closes a meaningful fraction of the Phase 3 gap: the `ProductionTicket`/
`ProductionTicketItem` aggregate exists and is real (persisted, migrated, covered by unit +
e2e tests), the routing snapshot is genuinely captured at dispatch time and does not re-derive
from live catalog state, and the KDS board/bump flow now has its own state machine instead of
directly mutating `orders.kitchen_status`'s stand-in (`order_items.status`). Slice 2 (same date)
closed Expo cross-station aggregation, core SLA timers, and the POS ready notification on top of
this — see the updated §10 above. **KDS still does not fully match the Phase 3 spec** — recall,
change/cancel delta events, multi-station fan-out, device registration, printer fallback, and the
send-to-kitchen idempotency key are all still missing, each substantial enough to be its own
follow-up slice.
