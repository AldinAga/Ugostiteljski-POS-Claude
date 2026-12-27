# Gateway local KDS: plan (offline kitchen board)

Status: proposal, no code. 2026-12-22, revision 2 (aligned with chat 6's design in PR #321, file
`docs/kds-offline-gateway-design.md`, head 3b04c6b4). Owner decision: "KDS bez neta: Pre prvog restorana".
Everything comes from reading code, #313, #314 and #321; nothing was run. "Q" marks an open question.
Where #321 and this plan differed, #321's route, table and field names are used unless gateway code
prevents it (stated in section 10).

## 0. Summary (10 lines)

1. Today `apps/site-gateway/src/api/cloud-proxy.ts` forwards `/api/backend/*` and `/ws/kds` to the cloud; the gateway has no local board, no bump queue and no kitchen state.
2. Phase 1: static routes `GET /api/backend/kds/board`, `GET .../kds/stations`, `PATCH .../kds/items/:itemId/bump` (and `recall`, `expo` later) are registered in the proxy scope after its onRequest hook; the gateway builds the board itself: cloud answer (2.5 s timeout) plus a local overlay, or mirror plus local rows when the cloud is unreachable, with hysteresis.
3. New SQLite tables `local_kds_items` (status, `local_revision`, `cloud_revision`, `pending_sync`, `cancelled_by`), `kds_bump_log` (also the 30-day conflict log) and `kds_mirror` (stations, tables, routing, last boards).
4. A bump ALWAYS goes through the local queue, even when the cloud works; the screen that bumped shows the new state at once. One transaction: guarded UPDATE, bump log row, outbox row `kds.item.bumped.offline` (aggregate `order`, so it follows that order's earlier events).
5. Idempotency key = tenantId + deviceId + itemId + toStatus + baseRevision, where baseRevision is the revision of the ITEM, not the order; no clientSeq, no localSeq. `eventId` = outbox id, reused on every retry.
6. A PAID order stays on the board: the board follows item state; an order leaves only on storno/cancel, or when all its items are ready/cancelled (ready cards for a short window), with a 12 h boundary on sent time.
7. Conflicts: item status only moves forward; the cloud wins on cancellation and on item data; the board shows a pending-sync mark and a notice when the cloud cancels an item.
8. Licence checked on EVERY local KDS route including GET: suspended/revoked/cancelled and INSTALLATION_REVOKED / CLOCK_TAMPER_SUSPECTED / ENTITLEMENT_SUSPENDED lock reading too (423); only a real expiry keeps board reads and bumps of existing items (402 `subscription_expired` for anything new); missing entitlement is 402 `no_entitlement`.
9. Outbox worker must parse the 200 body (`{status, reason, snapshotRequired}`): hold the row for `licence`, trigger an order snapshot on `snapshotRequired`; "delivered" means `processed_at`, rows are never deleted; `occurredAt` is ISO UTC and, when the gateway clock is more than 5 min ahead, the trusted clock is used.
10. Phase 2 (separate): the gateway serves `/ws/kds` itself in local mode, closes sockets with 1012 on a source change; needs `kds-socket-through-gateway.test.ts` green. Hard-lock proposal for chat 5 is in section 7.

## 1. Local board from existing rows

`local_orders` and `local_order_items` (`database/schema.sql`) give table, item name, quantity,
modifiers, note, order type, and item status `pending|sent|voided`. `LocalOrderService.sendToKitchen`
(`components/orders/local-order.service.ts`) flips `pending` to `sent` and writes `order.sent_to_kitchen.offline`.

Missing, and added by this plan:

- Kitchen state: `local_kds_items` (PK `item_id` with `tenant_id`; `location_id`, `local_order_id`, `station_id`, `round_id`, `status` queued|preparing|ready|cancelled, `local_revision`, `cloud_revision`, `pending_sync`, `sent_at`, `started_at`, `ready_at`, `cancelled_at`, `cancelled_by`, `updated_at`). Created in the same transaction as `sendToKitchen`, status `queued`, revision 1. Cloud-origin items get a row at their first bump, with the revision from `BoardItem.revision`.
- `local_order_items.sent_at` (today only `updated_at`, which later edits change).
- Stations, tables, areas and product routing: `kds_mirror` filled while online. Items route by `kitchen_station` if set, else by mirrored product routing; an unrouted item is not on the board and is counted on the admin page (#321 choice; no "all items" fallback station).
- Cloud-origin tickets (QR, other devices): mirrored boards. Orders created in the cloud during an outage cannot appear.
- Local order number: `L-<local_sequence> - waiting for cloud` until the cloud number arrives, then replaced in place.

## 2. Local routes and source choice

Routes and names are #321's: `GET /api/backend/kds/board?locationId=&stationId=[&businessDate=]`, response
fields `source: 'cloud'|'local'`, `licenceLock`, `lastSyncedAt`, per item `pendingSync`, `localOnly`,
`revision`; header `X-KDS-Source`. Errors use the cloud shape `{statusCode, code, message}` (Serbian text).
Source: ask the cloud (2.5 s timeout); on success apply the local overlay and refresh the mirror; on no
answer, 502/503/504 or timeout build from mirror plus local rows. Hysteresis: 2 failures to go local; 3 good
heartbeats and no undelivered `kds.*` events to go back (thresholds are proposals). The static routes win over
the http-proxy wildcard in the same scope; chat 3's test must prove it (I did not run it).

## 3. Phase 2: local WebSocket

Today `/ws/kds` is proxied; `api/websocket.ts` serves a separate `/ws` that no client uses and that is
default-deny. `core/ws-ticket.ts` registers `POST /api/ws-ticket` (30 s, single use) and `core/device-auth.ts`
accepts a ticket alone on `GET /ws/kds`. In local mode the gateway terminates `/ws/kds`, sends the existing
message types (`board:sync`, `order:updated`, `order:removed`, `station:status`) after each local bump,
send-to-kitchen and storno, and closes sockets with 1012 on a mode change so kds-web reconnects (3 s to 30 s
back-off) and gets a snapshot. Never open it under a blocked licence. The registration scope must stay separate
from the plugin scope in `registerLocalWebSocket`.

**Status 2026-12-26: deferred, not built on master.** The local `/ws/kds` (branch
`feat/gateway-kds-local-ws`, commit 1b3aa307) is not being merged. Reason: kds-web already polls the local
board and expo every 3 s while the cloud is away, so a screen sees a bump within one poll; the socket would
cut that to under a second at the price of a second, separately authorised entry point on the LAN and a
hub that has to stay in step with every local write. It comes back if a restaurant reports that 3 s is too
slow. Until then `/ws/kds` stays proxied to the cloud and a screen on a local source is served by polling.

## 4. Status changes and revisions

One SQLite transaction (COMMIT before any 2xx): check licence; read `status` and `local_revision` (that is
`baseRevision`); check the transition (`queued -> preparing|ready`, `preparing -> ready`, same as the cloud's
`KDS_ITEM_TRANSITIONS`; the skip is allowed); `UPDATE local_kds_items SET status=?, local_revision=local_revision+1,
pending_sync=1 WHERE tenant_id=? AND item_id=? AND status=? AND local_revision=?`; insert `kds_bump_log` and the
outbox row. Zero rows changed means another screen won: answer 200 `noop` with the current state. A new bump
answers 202 `{itemId, orderId, status, revision, pendingSync:true, source, licenceLock}`. `expectedRevision` from
the body is not used to reject (state only moves forward). Recall is cloud-only. Revisions only grow; a cloud
snapshot sets `cloud_revision` and never lowers `local_revision`. A cloud item revision column does not exist
yet (cloud adds it, chat 9).

## 5. Outbox, idempotency, ordering

Reuse `components/outbox-worker.ts`: per-aggregate FIFO by rowid (`aggregate_type='order'`, id = order id), so a
bump follows `order.created.offline`, `order.item_added.offline` and `order.sent_to_kitchen.offline`, with no
`localSeq`. Event `kds.item.bumped.offline`, payload `{orderId, orderItemId, toStatus, occurredAt, baseRevision,
dedupeKey}`. Key: `tenantId:deviceId:itemId:toStatus:baseRevision`, a unique index on `kds_bump_log`. Retry keeps
the same `eventId` (outbox id; also sent as `X-Idempotency-Key`), so the cloud answers `duplicate`. The same
logical bump under a new eventId (requeue from the admin page) must get `already_applied`/`superseded`, not an
error. `occurredAt` is written as ISO UTC; if the gateway clock is more than 5 minutes ahead of the trusted clock
(`getTrustedNow` in `hard-lock.ts`), the trusted time is used. Worker changes: after a 2xx read `{status, reason,
snapshotRequired}`; write the result to `kds_bump_log.sync_result`; hold (keep undelivered) on `licence`; on
`snapshotRequired` fetch `GET /sync/orders/:orderId/snapshot` and rewrite `local_kds_items`. Today it treats any
2xx as delivered and never reads the body.

## 6. Paid orders and conflicts

A paid (`closed`) order is NOT removed (V3). The board is decided by item state: an order is visible while it has
items `queued`/`preparing`, or `ready` inside the short ready window, its status is not voided/cancelled, and
`sent_at` is within 12 h. Bump on a paid order is applied and changes no money or payment. Today the cloud does the
opposite (`getBoard` takes only `sent|in_progress` orders, `bumpItem` rejects `closed`); that is chat 9's change,
and `LocalOrderService.markStale` must not dead-letter `kds.*` events of a `closed` order.

| Case                                              | Winner                                                     | Board shows                                                                                                     |
| ------------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Item status                                       | Furthest forward; cloud `superseded` keeps the cloud state | Cloud value, pending mark clears                                                                                |
| Item name, quantity, modifiers, note              | Cloud                                                      | Cloud value                                                                                                     |
| Order voided/cancelled or item cancelled in cloud | Cloud                                                      | Card stays about 10 min marked cancelled (`cancelled_by='cloud'`), then leaves; row in `kds_bump_log` (30 days) |
| Order paid in cloud                               | Kitchen continues                                          | Stays on board (rule above)                                                                                     |
| Item unknown to cloud / other location            | Cloud (`not_found`)                                        | Same notice, no detail                                                                                          |
| Till voided item after kitchen bumped             | Void                                                       | Struck-through, bump discarded                                                                                  |
| Two screens bump the same item                    | First committed UPDATE                                     | Second gets 200 `noop` and current state                                                                        |

## 7. Licence and hard lock

Every local KDS route, GET included, checks licence first (hard-lock lets every GET through, so it cannot be
relied on). Real expiry: board, stations, expo and bump of items sent before `lockedAt` pass; anything else 402
`subscription_expired`. `ENTITLEMENT_EXPIRED` -> 402 `subscription_expired`; `ENTITLEMENT_MISSING` and
`ENTITLEMENT_MISSING_OFFLINE` -> 402 `no_entitlement` (only codes `licenceLockOf` knows). Suspended, revoked,
cancelled, `INSTALLATION_REVOKED`, `CLOCK_TAMPER_SUSPECTED`, `ENTITLEMENT_SUSPENDED`: 423 with the hard-lock
body, no reads, no socket.

Proposal for chat 5 (`hard-lock.ts`, not edited here; its middleware lets GET/HEAD/OPTIONS through and answers
423 for unmapped non-GET routes before the handler):

- Route: add `{ method: 'PATCH', path: /^\/api\/backend\/kds\/items\/[^/]+\/bump$/, action: 'finish_kitchen_item' }` to `ALLOWLISTED_ROUTES` (entries are already regexes, e.g. line 219-225) for the plain-expiry state only; the "sent before lockedAt" check stays in the local route.
- Code: under plain expiry answer 402 `subscription_expired` (not 423) on `/api/backend/kds/*`; 423 only for suspended/revoked/tamper, also for GET on KDS routes and `/ws/kds`.
  Q for chat 5: does the root onRequest hook run for routes inside the proxy scope (Fastify says yes; not run)?

## 8. Differences from the cloud contract (#314) after the owner decisions

| Topic                          | #314                           | Plan                                                          | Status                   |
| ------------------------------ | ------------------------------ | ------------------------------------------------------------- | ------------------------ |
| Ordering                       | `localSeq`                     | Outbox FIFO, no `localSeq`                                    | Contract to drop it      |
| `baseRevision`                 | Order revision                 | Item revision                                                 | Contract to change       |
| Response handling              | 200 body, `rejected` permanent | Worker parses body; `ignored` as delivered; hold on `licence` | Plan needs worker change |
| "Deletes from queue"           | Deletes                        | `processed_at` set, never deleted                             | Wording to change        |
| `occurredAt`                   | Reject over 5 min ahead        | ISO UTC; gateway uses trusted clock if over 5 min ahead       | Compatible               |
| Closed (paid) order            | `rejected order_closed`        | Applied, order stays                                          | Contract to change (V3)  |
| `order.status_changed.offline` | Exists                         | Not produced (#321)                                           | Q for chat 9             |

## 9. Tests

Gateway Vitest with a fake cloud (as `cloud-proxy.test.ts`, `kds-socket-through-gateway.test.ts`): (1) two
terminals read the board with the link down, A bumps, B sees it on its next poll, one outbox row; (2) reopen the
SQLite file, board and queue survive; (3) cloud returns, one delivery, same eventId, a replay answers
`duplicate`; (4) a double tap and two screens give one row and a `noop`; (5) `ignored`/`snapshotRequired` makes
the board converge and logs the row; (6) a paid order stays on the board and leaves after 12 h or storno; (7)
flapping upstream does not flap the source; (8) licence matrix: expiry passes reads and bumps, new order 402,
suspended 423 on GET too; (9) clock 6 min ahead sends trusted time. Mutations that must fail tests: remove the
status or revision guard in the UPDATE, remove hysteresis, treat `ignored licence` as delivered, remove the paid-order
rule. Extend `apps/kds-web/src/e2e/gatewayCloudOutage.e2e.test.tsx`. Not covered: a real gateway with the real
cloud and a real kitchen screen.

## 10. Differences from #321 that could not be unified

- WebSocket ticket (checked in kds-web, resolved in #321's favour): in gateway mode `openAuthenticatedWebSocket` (`apps/kds-web/src/utils/wsAuth.ts:30-39`) first calls `fetchWsTicket()`, which POSTs `/api/backend/auth/ws-ticket` through the cloud proxy with the device headers (`sessionAuth.ts:158-171`), and then `fetchGatewayWsTicket()`, which POSTs the gateway's own `/api/ws-ticket` (`sessionAuth.ts:194-204`) and puts that ticket in the address as `?ticket=`. The cloud ticket goes out in the first `auth` message. Offline the first call fails, so kds-web opens no socket at all today. Phase 1 therefore keeps the board on polling (`useBoardSync`) and needs no kds-web change. Phase 2 needs the gateway to answer `POST /api/backend/auth/ws-ticket` itself (a local `gwl_` ticket when the cloud is unreachable) and to accept it in the `auth` message, without changing kds-web.
- Bump while the cloud works: #321 (and this plan now) queue always; the proxy-when-online variant from my first draft is dropped, not blocked by code.
- `licence` hold (decided by the orchestrator): a 200 answer with `licence` is a HOLD in the worker, the event stays queued and is applied once the licence is renewed; not "ignored" plus audit. Chat 6 aligns #321.
- `occurredAt` ahead of the clock (decided): both apply. The gateway clamps with the trusted clock; the cloud applies "now" and audits `clock_skew` over 60 s.
- Mirror endpoints `/sync/kds/mirror` and `/sync/kds/boards` are #321's proposals; a question for chat 9 (it is in the #314 thread). Written as proposals until answered.
- Rejected-item retention (30 days), route list and error codes were taken from #321 as written; to be confirmed with chat 9 before any code.
