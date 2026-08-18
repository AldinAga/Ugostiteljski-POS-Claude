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

**Environment note:** `drizzle-kit generate` failed silently in this sandbox at the time this
migration was authored (exit 1, no stack trace, on both the modified and an unmodified copy of
the schema — confirmed by diffing), independent of this change. The migration SQL and
`meta/_journal.json` entry were hand-authored in the same style as the existing `000X_*.sql`
files. `meta/0010_snapshot.json` was **not** regenerated at the time (it's a `drizzle-kit
generate`-only artifact used for future diffing, not needed by `drizzle-kit migrate`).
`meta/0001_snapshot.json` (predating this session) is missing for the same reason.

Later in this same session `drizzle-kit generate` started working again (used successfully for
migration `0011`), so this was re-checked: running `npx drizzle-kit generate` against the current
schema reports "No schema changes, nothing to migrate" — confirming `drizzle-kit` diffs the
current `schema/index.ts` against whichever numbered snapshot is *most recent on disk*
(`0013_snapshot.json`), not by sequentially replaying every prior snapshot in the chain. The two
missing intermediate snapshots (`0001`, `0010`) are therefore confirmed harmless, not just
presumed low-risk — they cannot desync a future `drizzle-kit generate` diff, and
`drizzle-kit migrate`/the hand-rolled `db:migrate` path never reads snapshot files at all, only
the raw `.sql` files and `_journal.json`. Backfilling them retroactively would need to hand-craft
a full historical schema snapshot with no functional benefit, so it's left undone by design.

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
>
> **Update (slice 3, same date):** Recall and cancel/change delta events — the next two items
> below — are now implemented. See `KdsService.recallItem` (`PATCH /kds/items/:itemId/recall`),
> `OrderService.voidItem`'s cancel-delta addition, and the new `OrderService.updateItemQuantity`
> (`PATCH /orders/:id/items/:itemId/quantity`). Multi-station fan-out, device registration,
> printer fallback, the send-to-kitchen idempotency key, and `priority` remain genuinely
> deferred — see §11 for the slice-3 design writeup (recall's interaction with the exactly-once
> `order:ready` invariant in particular).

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
- ~~**Recall** (§27): `READY → PREPARING` reopen with permission/reason/audit. The
  `production_ticket_item_status` enum has room for it (`ready` could theoretically transition
  backward) but `KDS_ITEM_TRANSITIONS` doesn't allow it yet.~~ **Done (slice 3):**
  `PATCH /kds/items/:itemId/recall` (permission `kds.recall_ticket`), implemented as
  `KdsService.recallItem` — a dedicated method, deliberately NOT a new entry in
  `KDS_ITEM_TRANSITIONS` (see §11.1 for why that distinction matters for the exactly-once
  `order:ready` proof). Audit columns `recalled_at`/`recall_reason`/`recall_count` added to
  `production_ticket_items` (migration `0012_kds_recall_cancel_delta.sql`). `kds-web`'s
  `OrderCard` shows a short-lived "recall lane" (`readyItems`, separate from the active
  `items` list) with a Recall button — see §12.2.
- ~~**Cancel / change delta events** (§28-35, `ProductionChange`): if a POS item is voided or its
  quantity/modifiers/note change after being sent, nothing today creates a
  `CANCEL_REQUESTED`/acknowledgement flow or a change event on the ticket — the ticket item
  snapshot simply goes stale relative to `order_items`. This is the next most important gap to
  close after this slice.~~ **Done (slice 3), cancel + quantity only (not modifiers/note yet):**
  `OrderService.voidItem` now also marks the matching `production_ticket_item`(s) `cancelled`
  (audit: `cancelled_at`/new `cancel_reason` column, never deleted) and re-derives the parent
  ticket's status; a new `OrderService.updateItemQuantity`
  (`PATCH /orders/:id/items/:itemId/quantity` — there was no quantity-change endpoint at all
  before this slice) writes the new `quantitySnapshot` onto the same ticket item(s). Both push a
  live `board:changed` → `board:sync` WS event via the shared `KdsEventsService` singleton (see
  §12.3 for the module-wiring note). Modifier/note changes after send-to-kitchen are still
  unsupported (no endpoint exists for them pre- or post-this-slice) — narrower than the full
  `ProductionChange` envelope §28-35 describes, but closes the two cases (void, quantity) that
  actually have an existing POS-facing entry point today.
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

## 11. Slice 3 design — recall and cancel/change delta events

### 11.1 Recall vs. the exactly-once `order:ready` invariant

Slice 2's `bumpItem` fires `KdsEventsService.emitOrderReady` at most once per order by relying on
one structural fact: **`ready` is terminal inside `KDS_ITEM_TRANSITIONS`** (`ready: new Set([])`).
Once every item on a ticket is `ready`, nothing in that map can move any of them again, so the
`if (derivedStatus === 'ready')` branch that checks "are all sibling tickets also ready?" can only
be reached once per ticket, ever — that's the whole proof.

Recall (`READY → PREPARING`) breaks that premise, on purpose: an item genuinely needs to leave
`ready` again. The design choice that keeps the exactly-once proof intact anyway:

- **Recall is a separate method (`KdsService.recallItem`), never a new entry in
  `KDS_ITEM_TRANSITIONS`.** `bumpItem`'s proof only ever talked about that map; recall living
  outside it means the proof's premise is still true *for `bumpItem`'s own transition table* —
  `bumpItem` alone still can't move an item off `ready`. Recall is a deliberate, explicit,
  separately-authorized escape hatch (its own permission, `kds.recall_ticket`), not a hole in the
  forward state machine.
- **Recall un-terminates the ticket, not just the item.** It clears `ticketItem.readyAt`,
  re-derives `ProductionTicket.status` via the exact same `deriveTicketStatus` function `bumpItem`
  uses (now shared in `production-ticket-status.util.ts` so the two write paths can never drift),
  and — critically — clears `ticket.readyAt` too whenever the derived status isn't `ready`
  anymore. After a recall, the ticket looks, to `bumpItem`'s next invocation, exactly like a
  ticket that was never ready: fresh, not-yet-terminal.
- **Consequence: the NEXT genuine bump-to-ready re-arms the exactly-once check and fires
  `order:ready` again**, correctly, for what is a second, distinct "this order became ready"
  episode. This was a deliberate choice over the alternative (try to suppress the second
  `order:ready` because "we already told the waiter once") — retracting a push notification a
  waiter may have already acted on is a can of worms this slice doesn't open. The chosen
  behavior means: at most one `order:ready` per readiness episode, never zero, never a stale
  duplicate for the *same* episode. `kds.service.spec.ts`'s `recallItem` describe block and its
  "re-arms the exactly-once order:ready detection" test, plus `kds.e2e-spec.ts`'s
  recall→re-bump-to-ready sequence, both assert this directly.
- **Recall's target status is `preparing`, not `queued`.** FAZA 3 §27's own worked example is
  `READY → RECALLED/REOPENED → PREPARING`; a recalled item is being re-worked, not restarted from
  the back of the queue.
- **Board visibility problem this had to solve first:** §8 says a `ready` item "drops off the
  board" — `KdsService.getBoard` never returns `ready` items in `BoardItem[]` at all. Without a
  place to click Recall, the feature would have no UI surface. Rather than reworking the core
  `items` filter (which many existing tests pin), `getBoard` now ALSO returns a `readyItems[]`
  list per order: items that are `ready` AND became so within the last `RECALL_WINDOW_SECONDS`
  (300s) — a short, separate "just finished, still recallable" lane, never merged into `items`.
  Outside that window the item is still recallable via the API (the window only gates the board
  *display*, `recallItem` itself has no time limit), it just isn't surfaced in this particular UI
  affordance anymore — a cook would need the (still-deferred) Expo screen for that, same as today.

### 11.2 Cancel/change delta events — what actually reaches the ticket

`OrderService.voidItem` (void a POS item, possibly already sent) and the new
`OrderService.updateItemQuantity` (no equivalent endpoint existed before this slice — the only
existing "modify an item" operation to build the delta into was pricing/void) both, in the same
transaction as their `order_items` write:

1. Look up the item's `production_ticket_item`(s) by `sourceOrderItemId`, restricted to ones not
   already `cancelled`/`completed`.
2. **Cancel path:** mark them `cancelled`, stamp `cancelledAt`/the new `cancelReason` column
   (never delete — matches the existing `cancelledAt` column's own audit intent), re-derive the
   parent ticket's status via the shared `deriveTicketStatus`, and — if that derivation newly
   reaches `ready` (i.e. cancelling the last non-ready item left everything else ready) — run the
   same cross-station "is every other ticket for this order also ready?" check `bumpItem` runs,
   so a cancel can legitimately be the action that completes an order's readiness.
3. **Quantity path:** overwrite `quantitySnapshot` on the matching ticket item(s). No status
   re-derivation needed — quantity doesn't move the state machine.
4. Push `KdsEventsService.emitBoardChanged` (and `emitOrderReady` for the cancel-completes-order
   case) — the same events `bumpItem`/`recallItem` emit, so `KdsGateway` broadcasts a fresh
   `board:sync` to any subscribed KDS screen without it needing to know cancel/quantity-change is
   a thing that can happen; it just reacts to "the board changed."

Deliberately NOT built this slice: modifier/note changes after send-to-kitchen. There was no
endpoint for that before or after this change (unlike quantity, where the gap was "no endpoint
existed" and this slice closed it) — narrower scope than FAZA 3 §28-35's full `ProductionChange`
envelope, but it closes the two cases (void, quantity) that have a real POS-facing caller today.

### 11.3 Module wiring: sharing `KdsEventsService` across `OrdersModule`/`KdsModule`

`OrderService` needs to emit on the exact same `KdsEventsService` instance `KdsGateway` listens
on — a second, module-local `KdsEventsService` provider would be a disconnected emitter nobody's
WS gateway ever hears. `KdsModule` now exports `KdsEventsService` (previously only `KdsService`),
and `OrdersModule` imports `KdsModule` to receive that exported singleton via normal Nest DI
(Nest instantiates a module once across the whole app graph even when multiple modules import
it, so this is the same instance `KdsGateway` already had). One side effect: any e2e test that
boots `OrdersModule` in isolation now also boots `KdsGateway` (transitively, since Nest registers
every controller/gateway found anywhere in the module graph) and needs the same
`app.useWebSocketAdapter(new WsAdapter(app))` fix `kds.e2e-spec.ts` already had — applied to
`order.e2e-spec.ts` as part of this slice.

## 12. Honest scope assessment

This closes a meaningful fraction of the Phase 3 gap: the `ProductionTicket`/
`ProductionTicketItem` aggregate exists and is real (persisted, migrated, covered by unit +
e2e tests), the routing snapshot is genuinely captured at dispatch time and does not re-derive
from live catalog state, and the KDS board/bump flow now has its own state machine instead of
directly mutating `orders.kitchen_status`'s stand-in (`order_items.status`). Slice 2 (same date)
closed Expo cross-station aggregation, core SLA timers, and the POS ready notification on top of
this. Slice 3 (same date) closed recall and cancel/change (quantity) delta events — see §11 for
the design writeup, in particular §11.1 for why recall doesn't break the exactly-once `order:ready`
guarantee. **KDS still does not fully match the Phase 3 spec** — multi-station fan-out, device
registration, printer fallback, the send-to-kitchen idempotency key, modifier/note change-delta
events, and `priority` are all still missing, each substantial enough to be its own follow-up
slice.
