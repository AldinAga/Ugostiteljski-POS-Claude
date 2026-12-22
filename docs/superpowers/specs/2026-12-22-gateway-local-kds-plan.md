# Gateway local KDS: plan (offline kitchen board)

Status: proposal, no code. 2026-12-22. Owner decision: "KDS bez neta: Pre prvog restorana".
Everything below comes from reading code and PR #314 (cloud contract, chat 9) and #313 (finding,
chat 6). Nothing was run. Items marked Q are open questions, not facts.

## 0. Summary (10 lines)

1. Today `apps/site-gateway/src/api/cloud-proxy.ts` forwards `/api/backend/*` and `/ws/kds` to the cloud; no local board or bump queue exists.
2. The till already writes `local_orders` / `local_order_items` (status `pending|sent|voided`) and an outbox row `order.sent_to_kitchen.offline`; there is no kitchen state (`preparing`/`ready`), no revision, no station routing locally.
3. Phase 1 (this plan): a new table `local_kds_items` holds kitchen state; static routes `GET /api/backend/kds/board` and `PATCH /api/backend/kds/items/:itemId/bump` are served locally when the cloud is unreachable and proxied when it works (heartbeat state + short upstream timeout, with hysteresis).
4. A bump is one SQLite transaction: claim the row (UPDATE guarded by the status just read), bump `local_revision`, insert outbox row `kds.item.bumped.offline` (aggregate `order`, so it queues behind that order's earlier events by the existing per-aggregate FIFO).
5. Idempotency: `eventId` = outbox row id, created at bump time, sent unchanged on every retry (header `X-Idempotency-Key` already does this); the cloud must answer `duplicate`/`already_applied` on a second delivery.
6. Conflicts: status only moves forward (queued < preparing < ready); the cloud wins on existence and on order closure; the board shows a pending-sync mark and a short notice when the cloud removes an item.
7. Phase 2 (separate): the gateway terminates `/ws/kds` itself, reusing `POST /api/ws-ticket` and the single-use ticket check; adds a `resync` message with the full board on mode change; needs `kds-socket-through-gateway.test.ts` green first.
8. Licence (owner-approved): after a real expiry the kitchen can SEE and FINISH existing orders (board and bump pass), new orders and edits get 402; suspended/revoked or `INSTALLATION_REVOKED` / `CLOCK_TAMPER_SUSPECTED` / `ENTITLEMENT_SUSPENDED` lock everything (423, no reads).
9. Local 402 mapping: `ENTITLEMENT_EXPIRED` -> 402 `subscription_expired`; `ENTITLEMENT_MISSING` and `ENTITLEMENT_MISSING_OFFLINE` -> 402 `no_entitlement` (only codes kds-web `licenceLockOf` knows). Hard-lock proposal for chat 5 is in section 7.
10. Conflicts with #314 that need a decision: the worker ignores 200 bodies (`rejected`, `licence`, `snapshotRequired`), the envelope has no `localSeq`, `baseRevision` meaning (order vs item), and the contract's "delete from queue" (the worker marks `processed_at`, never deletes). See section 8.

## 1. Local board from existing rows

Source tables (`apps/site-gateway/src/database/schema.sql`): `local_orders` (id, tenant_id,
location_id, table_id, area_id, type, note, business_date, local_sequence, closed_at, adopted_at,
stale_at) and `local_order_items` (id, local_order_id, product_name, quantity, status, kitchen_station,
modifiers_json, note, created_at, updated_at). `LocalOrderService.sendToKitchen`
(`components/orders/local-order.service.ts`) flips `pending` to `sent` and writes one outbox row.

What a board card can already be built from: table (`table_id`; name needs a lookup, Q), item name,
quantity, modifiers, note, sent time (`updated_at`), order type.

What is missing:
- Kitchen state. New table `local_kds_items`: `item_id` (= `local_order_items.id`, also the cloud item id), `local_order_id`, `station_id`, `round_id`, `status` (`queued|preparing|ready`), `local_revision`, `cloud_revision`, `pending_sync`, `updated_at`. Row created inside the same transaction as `sendToKitchen`, status `queued`.
- Station routing. The gateway has no station catalog. `kitchen_station` on the item comes from the till and may be null. Q: cache cloud stations and routes (`GET /kds/stations`) on every successful online board fetch, with a single "all items" fallback station when nothing is cached?
- Cloud-origin tickets (orders sent online before the outage, QR orders). Q: write-through cache of the last successful `GET /kds/board` response per station, merged under local rows. Orders created in the cloud during the outage cannot appear.
- A voided till item (`status = 'voided'`) must show struck-through on the board, not vanish.

## 2. Local WebSocket (Phase 2)

Existing pieces: `api/websocket.ts` serves a plain `/ws` that no client uses and that is default-deny
for devices; `core/ws-ticket.ts` issues single-use tickets (30 s TTL) via `POST /api/ws-ticket`, consumed
in `core/device-auth.ts` for `GET /ws/kds` only. kds-web (`useWebSocket.ts`) fetches a ticket before every
(re)connect, sends an `auth` frame after upgrade, reconnects with back-off, and falls back to polling
(`useBoardSync.ts`).

Plan: keep the client socket and ticket flow unchanged; replace the upstream half of `/ws/kds` in
`cloud-proxy.ts` with a gateway handler that serves the same message types from
`utils/constants.ts` (`board:sync`, `order:updated`, `order:removed`, `station:status`,
`board:subscribe`, `board:snapshot:request`) and adds `{type:'resync', payload: <full board>}` when
the source switches between cloud and local. The registration scope matters (see the long comment in
`registerLocalWebSocket`): the handler must not live in the scope that wraps the proxy's routes.
Prerequisite: `kds-socket-through-gateway.test.ts` green and extended. Phase 1 needs no socket: when the
cloud is down the existing socket dies and kds-web polls, which reaches the local route.

## 3. Status changes: local queue first

Route: `PATCH /api/backend/kds/items/:itemId/bump`, body as kds-web sends it
(`{orderId, toStatus, employeeId?, expectedRevision?}`). Transition table identical to the cloud's
(`production-ticket-model` spec): `queued -> {preparing, ready}`, `preparing -> {ready}`, `ready -> {}`.
Recall is not offered offline (agrees with #314 section 2).

One transaction:
1. `UPDATE local_kds_items SET status=?, local_revision=local_revision+1, pending_sync=1 WHERE id=? AND status=?` with the status just read; zero rows changed means someone else moved it first: answer with the current state, do not write (claim, not check-then-write).
2. Insert outbox row, aggregate_type `order`, aggregate_id = order id, event_type `kds.item.bumped.offline`, payload `{orderId, orderItemId, toStatus, occurredAt, baseRevision}`.

Revision rule: `local_revision` only ever increases, by exactly 1 per accepted local bump; a cloud
snapshot sets `cloud_revision` and never lowers `local_revision`. A bump whose `expectedRevision` is
older than `local_revision` returns the current item (409-style body kds-web already tolerates, Q:
confirm shape) so the second screen refreshes instead of overwriting.

## 4. Outbox towards the cloud

Reuse `components/outbox-worker.ts` unchanged where possible: it polls, sends one envelope per row to
`POST /sync/events` with `X-Idempotency-Key`, retries network/5xx/401/403/404 forever, dead-letters
other 4xx after N rejections, and sends a row only when no earlier undelivered row of the same
aggregate exists (FIFO by rowid). That gives the contract's ordering for free, and the bump always
follows its order's `order.created.offline` / `order.item_added.offline` / `order.sent_to_kitchen.offline`.
Event names: `kds.item.bumped.offline`, and `order.status_changed.offline` (final `ready` / `served`
only; Q: who raises it, the board when all items of an order are ready, or the till?).

## 5. Idempotency

`eventId` is the outbox id (UUID, written at bump time, never regenerated). Retries carry the same id, so
the cloud's `sync_inbox_events` dedupe answers `duplicate`. The cloud must also accept the same
logical bump arriving under a new eventId (second screen, or after a requeue from the admin page): answer
`accepted` with `already_applied`, as #314 section 5 says. A bump duplicated locally is stopped by the
guarded UPDATE in section 3, so no second outbox row exists.

## 6. Conflicts (same item changed locally and in the cloud)

| Case | Winner | Board shows |
| --- | --- | --- |
| Item status | Furthest forward wins, never backwards (`superseded` keeps the cloud's state) | Cloud value after snapshot; pending-sync mark clears |
| Item name, quantity, modifiers, note | Cloud (the gateway never edits them after send) | Cloud value |
| Order closed/voided/cancelled in cloud | Cloud | Item leaves the board with a short notice ("Narudžba zatvorena u oblaku"), row kept in a local conflict log (proposal 30 days, as #314 section 8) |
| Item unknown to cloud / other tenant | Cloud (`not_found`) | Same notice, no detail |
| Till voided the item while kitchen bumped it | Void | Struck-through card, kitchen bump discarded |
| Two screens bump same item | First committed local UPDATE | Second gets the current state back |

After the queue drains for an order that had any `rejected`/`superseded`, fetch
`GET /sync/orders/:orderId/snapshot` (exists in cloud per #314; whether the gateway inbox already
consumes it: Q) and rewrite `local_kds_items` for that order. User-facing text in Serbian.

## 7. Licence, hard lock and a question for chat 5

KDS behaviour (owner-approved): real expiry (expired, or active after `graceUntil`): board and bump of
EXISTING items pass; new orders and edits get 402. Suspended/revoked/cancelled and
`INSTALLATION_REVOKED` / `CLOCK_TAMPER_SUSPECTED` / `ENTITLEMENT_SUSPENDED`: everything locked, 423 with
its own message, no reads, no new codes in kds-web. The local routes map `ENTITLEMENT_EXPIRED` to
`402 {statusCode:402, message, code:'subscription_expired'}` and `ENTITLEMENT_MISSING` /
`ENTITLEMENT_MISSING_OFFLINE` to `402` code `no_entitlement`.

Hard-lock facts (`components/hard-lock.ts` around lines 660-705, read only; chat 5 owns it): GET, HEAD and
OPTIONS pass first; any other method is matched by exact method + clean pathname against
`ALLOWLISTED_ROUTES`; an unmapped non-GET route gets 423 before the handler runs.

Proposal for chat 5, two lines:
- Route: add `PATCH /api/backend/kds/items/:itemId/bump` as allowed in the "expired" lock state, and keep every other non-GET `/api/backend/*` mapped to 423/402 as today.
- Code: when the lock reason is plain expiry answer 402 `subscription_expired` (not 423) on `/api/backend/kds/*`; 423 stays for suspended/revoked/tamper.
Q for chat 5: the table is "exact method + pathname"; a bump path carries an item id, so can an entry be a pattern, or must the local route do its own check after hard-lock lets it through? Also Q: does the hook see `/api/backend/*` proxied routes at all, since the proxy is a separate scope?

## 8. What #314 fixes vs what is open

| Topic | #314 says | This plan | Status |
| --- | --- | --- | --- |
| Channel | Same `POST /sync/events`, same acks | Same | Agreed |
| Event types | `kds.item.bumped.offline`, `order.status_changed.offline`; no offline recall | Same | Agreed |
| eventId | UUID made at bump, stored, reused | Outbox id | Agreed |
| Order of sending | By `localSeq`, one at a time per order | Outbox rowid FIFO per aggregate | Agreed, but envelope carries no `localSeq` (conflict: add rowid-based field, or drop from contract) |
| `occurredAt` | Display only, future skew over 5 min rejected | Envelope uses outbox `created_at` | Q: its format (SQLite `datetime('now')` is not ISO-Z); gateway clock skew can cause rejection |
| Response handling | 200 with `{status, reason, snapshotRequired}`; `rejected` permanent; `licence` kept in queue | Worker treats any 2xx as delivered and never reads the body | Conflict: worker needs body parsing, `licence` hold, snapshot trigger |
| "Delete from queue" | Gateway deletes | Worker sets `processed_at`, never deletes | Wording conflict, plan keeps rows |
| `baseRevision` | Order revision | Board holds item `version`/`expectedRevision` | Open: which one |
| Skip `queued -> ready` | Open question 1 | Allowed, same map as cloud | Proposed answer |
| Rejection log retention | Proposal 30 days | Same | Proposed |
| Concurrent bump, two screens | Gateway's job | Guarded UPDATE | Agreed |
| Hard-lock / 402 mapping | Not covered | Section 7 | New, needs chat 5 |

## 9. Test plan

Gateway (Vitest, fake cloud like `cloud-proxy.test.ts` and `kds-socket-through-gateway.test.ts`):
1. Two authenticated terminals GET the board, the fake cloud refuses connections; terminal A bumps, terminal B sees the new status on its next poll; exactly one outbox row exists.
2. Restart: close and reopen the SQLite file, board and pending outbox survive.
3. Recovery: fake cloud comes back, the row is delivered once with the same eventId; replay of the same row returns `duplicate` and changes nothing.
4. Cloud answers `superseded` / `order_closed`: board converges, notice and conflict-log row appear.
5. Flap: alternating success/failure upstream does not switch source on each call (hysteresis).
6. Licence: expired allows board and bump, blocks new orders (402 codes above); suspended blocks all (423).
Mutations that must fail the tests: remove the status guard in the claim UPDATE (concurrent bump test), remove hysteresis (flap test), mark delivered on `rejected` body (conflict test). Also extend `apps/kds-web/src/e2e/gatewayCloudOutage.e2e.test.tsx`. Not covered here: a real gateway against the real cloud with a real kitchen screen.

## 10. Phasing

Phase 1: `local_kds_items` migration, local `GET .../kds/board` and `PATCH .../kds/items/:itemId/bump`
registered in the cloud-proxy scope after the onRequest hook (a static route wins over the http-proxy
wildcard; verified by reading only), source decision = heartbeat state plus a short upstream timeout
with hysteresis (e.g. 2 failures to go local, 3 good heartbeats and no pending KDS outbox rows to go
back, so the cloud's older view never overwrites unsynced local bumps; thresholds are proposals).
Phase 2: gateway-terminated `/ws/kds` with `resync`.
