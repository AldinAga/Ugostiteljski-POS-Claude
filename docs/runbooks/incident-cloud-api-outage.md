# Incident: Cloud API Down or Degraded

**Status:** Draft, written against the real code in this session and not yet
rehearsed as a live drill (no staging/production cloud-api instance exists
in this environment — see `docs/runbooks/production-deployment.md` for the
project's honesty-first convention). Treat this as a strong first draft to
walk for real once a staging environment exists, not a certified runbook.

**Scope:** the cloud tier (`apps/cloud-api`, `apps/cloud-worker`,
Postgres/Redis) is down, unreachable, or returning errors/high latency.
This is the opposite vantage point from
`docs/runbooks/incident-gateway-offline.md` (one restaurant's Site Gateway
unreachable from the cloud side) — here the cloud itself is the thing that's
broken, and the question is what every restaurant on the platform can and
cannot still do.

---

## 1. How an operator detects this

### 1.1 Health endpoints

`apps/cloud-api/src/modules/health/health.controller.ts` exposes three
routes, all `@SkipAuth()` `@SkipTenancy()` (no token/tenant header needed):

- `GET /api/v1/health/live` — process is running. Always returns
  `{ status: 'ok' }` if the Node process can answer HTTP at all; does not
  check the database. A failure here means the process itself is
  down/unresponsive (crashed, OOM-killed, deadlocked event loop) — not a
  degraded dependency.
- `GET /api/v1/health/ready` — runs a live `SELECT 1` against Postgres
  (`this.pool.query('SELECT 1')`, see the controller) and returns
  `{ status: 'ok' | 'degraded', checks: { database: 'ok' | 'error' |
  'not_configured' } }`. This is the one that actually distinguishes "the
  process is up but can't reach its database" from a real outage. Wire this
  into the load balancer's readiness probe if it isn't already (per
  `docs/architecture/deployment-topology.md` §8).
- `GET /api/v1/health/build-info` — version/commit/timestamp/`appEnv`.
  Useful for confirming which build is actually running during an incident
  (see `docs/runbooks/incident-bad-release-rollback.md`), not a health
  signal by itself.

### 1.2 Metrics

`GET /api/v1/metrics` (Prometheus text-exposition, `prom-client`, see
`apps/cloud-api/src/modules/metrics/` and
`docs/runbooks/production-deployment.md` §1.2) is the second real signal:

- `http_request_duration_seconds` (histogram, labeled
  `method`/`route`/`status_code`) — a spike in `5xx`-labeled series or in
  the histogram's high buckets is the "degraded, not fully down" case:
  cloud-api answers, but slowly or with errors.
- `auth_failures_total` (labeled `guard`/`reason`) — a sudden spike here
  can indicate the database or JWT config is unreachable/misconfigured
  rather than an actual brute-force attempt; check `/health/ready` first
  before assuming attack traffic.
- Node process metrics (event loop lag, heap/RSS, GC pause) from
  `collectDefaultMetrics()` — useful for "is the process itself starved",
  distinct from the DB-down case `/health/ready` already isolates.
- `infrastructure/monitoring/prometheus/alerts.yml` already has generic
  rules that would fire during this incident: `ServiceDown` (`up{system=
  "ugpos"} == 0`), `HighRequestLatency` (p95 > 1s for 5m over
  `http_request_duration_seconds_bucket`), `HighErrorRate` (5xx ratio > 5%
  for 5m), `PostgresConnectionsExhausted`, `HealthCheckFailing`
  (`ugpos_health_status == 0`). **Caveat, be honest about it:** these rules
  are written against metric names cloud-api's real Prometheus output
  mostly matches (`http_request_duration_seconds_bucket` is real, emitted
  by `MetricsMiddleware`), but a few referenced series
  (`up{system="ugpos"}`, `ugpos_health_status`,
  `container_cpu_usage_seconds_total`, `node_filesystem_*`,
  `pg_stat_database_numbackends`, `redis_memory_used_bytes`) are **not**
  emitted by cloud-api itself — they assume a Prometheus scrape config with
  the right `job`/`system` labels plus `node_exporter`, `postgres_exporter`,
  and `redis_exporter` sidecars, none of which are wired up in this repo.
  Treat `alerts.yml` as a starting template to complete once those
  exporters are deployed, not as proof the alerts already fire correctly
  today.

### 1.3 What a Site Gateway sees when cloud is unreachable

From the fleet side, `GET /central/health/summary`
(`apps/cloud-api/src/modules/central-admin/central-health.service.ts`,
central-admin auth required) reports `onlineGateways`/`offlineGateways`
derived from `devices.last_seen_at` — but if cloud-api itself is down, this
endpoint is unreachable too, so it cannot be the *first* signal during a
full cloud outage (it's the tool for the gateway-offline scenario in
`incident-gateway-offline.md`, not this one). During a full cloud outage,
external uptime monitoring hitting `/api/v1/health/live` from outside the
cloud network is the only signal that doesn't itself depend on cloud-api
being up.

---

## 2. What still works at each restaurant while cloud is down

This is the entire point of the Site Gateway architecture
(`docs/architecture/system-context.md` §3.1, §6: "Cloud ne sme biti
dependency za svaki račun. Cloud availability ne sme zaustaviti aktivnu
smenu.") — and as of slices 1-3 of
`docs/superpowers/specs/2026-08-18-offline-order-creation.md`, coverage is
now substantially wider than the original single-slice draft of this
runbook described. Per that spec's §1 scope line and §8/§10 ("Deferred"):
order CREATE (slice 1), add-item + send-to-kitchen (slice 2), and
cash-only payment capture (slice 3) are all local-first now. **Card
payments, cash-shift open/close, and catalog cache resolution remain the
real gaps** — see that spec's §8/§9/§10 for the full, current, honest list.

**Still functional locally, cloud down or not:**

- **Opening a new order / seating a table.** `apps/pos-web/src/stores/
  cart.ts`'s `ensureOrder()` calls `gatewayClient.post('/orders', ...)` —
  Site Gateway (`localhost:3100` on the restaurant LAN), not cloud-api. This
  writes to the Gateway's local SQLite (`local_orders` table) and queues an
  `order.created.offline` outbox event. The order exists and is usable
  locally immediately, with no cloud round-trip.
- **Adding items to an order, and sending an order to the kitchen (slice
  2).** `cart.ts`'s `addProduct` and `sendToKitchen` now call
  `gatewayClient`, not `apiClient`. `POST /orders/:localOrderId/items` and
  `POST /orders/:localOrderId/send-to-kitchen`
  (`apps/site-gateway/src/components/orders/order-routes.ts`,
  `local-order.service.ts`) write to a local `local_order_items` table plus
  an outbox row in the same Gateway SQLite transaction, same pattern as
  order CREATE. A server can now ring in a full order and fire it to the
  kitchen during a cloud outage — this was the single biggest gap the
  previous version of this section flagged, and it's closed as of slice 2.
- **Cash payment capture (slice 3, cash only).** `PaymentPage.tsx`'s
  `handlePay()` now calls `gatewayClient.post('/orders/:orderId/payments',
  ...)`, not `apiClient`. `POST /orders/:localOrderId/payments`
  (`order-routes.ts`) writes a `local_payments` row + outbox event locally
  and **rejects any `methodType` other than `'cash'` with 400** — this is
  the enforcement point, not a suggestion. Fiscal fail-closed behavior
  (`fiscal_compliance_mode = 'required'`) is unchanged and still blocks
  checkout the same way regardless of whether payment capture was
  cloud-direct or gateway-local. **A restaurant can now close out and
  collect a cash-paying check while cloud is down** — this is a change
  from the previous version of this runbook, which stated payment capture
  always required WAN; that was true only through slice 1.
- **Printing** (via the Gateway's existing print queue) and **local
  fiscal adapter** where configured — these were already local-first before
  the offline-order-creation slices, per
  `docs/architecture/system-context.md` §3.1.
- **KDS display for already-sent tickets** — WebSocket delta transport
  between POS/KDS and the Gateway (`system-context.md` §5.4) does not
  depend on cloud.

**NOT functional locally — still requires cloud (this is the real gap now,
be precise about it, not reassuring):**

- **Card/terminal payments.** Explicitly and permanently out of scope per
  spec §10: a card payment genuinely needs a live connection to a card
  terminal/payment gateway, so there is nothing meaningful to record
  offline for it. `PaymentPage.tsx` only ever submits `methodType: 'cash'`
  today (no card UI exists on that screen), so this matches what the POS
  actually offers. If a location takes card payments, those checks cannot
  be closed while cloud is down, full stop.
- **Cash shift open/close.** No local-first path exists (spec §8, §9 item
  3 — scheduled but not built).
- **Catalog/location resolution the device hasn't already cached
  in-session.** `cart.ts`'s `resolveLocationId()` still calls cloud-api's
  `GET /locations` — if a device has never resolved its location before
  WAN drops, it cannot create even a local order (spec §8). Once resolved
  once, it's cached for the session and survives a later outage.
- **Voiding/editing/removing an item before it's sent, and partial/split
  payments or refunds.** `cart.ts`'s `removeItem` remains cloud-direct
  (spec §8's slice-2 caveat), and `PaymentPage` doesn't build split-payment
  payloads even though `capturePayment`'s `allocations` field is passed
  through unmodified (spec §10's slice-3 caveat).
- **Cross-device visibility of a locally created order.** A second
  POS/KDS at the same site can't see an order created locally on another
  device until it syncs back down through cloud — there is no Gateway-local
  order list/broadcast yet (spec §8, §9 item 5).

**The one sentence that matters for a restaurant owner during this
incident:** as of slices 1-3, staff can seat guests, ring in the full
order, send it to the kitchen, and take cash payment entirely offline —
the only things that still genuinely require WAN are card/terminal
payments, opening or closing a cash shift, and a device's very first
catalog/location lookup. This is a materially different (and much better)
picture than the single-slice version of this document described; don't
undersell it, but don't oversell it either — voiding items, split
payments, and multi-device visibility of offline-created orders are still
gaps.

---

## 3. Rollback / restart guidance

### 3.1 Restarting cloud-api / cloud-worker

Both ship as Docker images built from `infrastructure/docker/
Dockerfile.cloud-api` (and the equivalent for cloud-worker, same pattern —
see that Dockerfile's header comment: build context **must** be the repo
root, not `apps/cloud-api`, because workspace packages
`@pos/entitlement-contracts`/`@pos/module-registry` only resolve through
pnpm workspace linking).

```bash
docker build -f infrastructure/docker/Dockerfile.cloud-api -t pos-cloud-api .
```

The image's `HEALTHCHECK` (baked into the Dockerfile) polls
`http://localhost:3000/api/v1/health/live` every 30s — a container
orchestrator that respects Docker healthchecks will not route traffic to a
container that hasn't passed this yet, and will flag/restart one that fails
it repeatedly. If the container is up but `/health/ready` reports
`database: 'error'`, restarting the container will not help — the problem
is Postgres reachability (network, credentials, Postgres itself down), fix
that first (see `docs/runbooks/backup-restore-drill.md` if it turns out to
be data corruption, not just connectivity).

There is **no staged rollout, blue-green, or canary mechanism built in this
repo today** — see `docs/runbooks/incident-bad-release-rollback.md` for the
full, honest treatment of what "rollback" actually means with the current
deployment mechanism (redeploying the previous image tag via
`docker-compose.yml`/whatever orchestrator is chosen, nothing fancier).
This document does not duplicate that — if the outage is caused by a
recently deployed bad version rather than an environmental failure
(Postgres/Redis/network), go there instead.

### 3.2 Order of restart if multiple services are down

Per `docs/architecture/system-context.md` §3.2/§3.3 and
`deployment-topology.md` §2.2 (cloud-api is a modular monolith, replicable;
cloud-worker is a separate background-job runtime), the dependency order is:

1. **Postgres** first — cloud-api's `/health/ready` and cloud-worker's own
   readiness both depend on it; nothing else is worth restarting until this
   is confirmed reachable (`pg_isready`, or the sanity queries in
   `docs/runbooks/backup-restore-drill.md` §4.3 if there's any doubt about
   data integrity after the incident).
2. **Redis** — not source-of-truth (`deployment-topology.md` §2.3: "nije
   source-of-truth"), safe to restart/lose queue state and rebuild; do this
   in parallel with Postgres, not blocking on it.
3. **cloud-api** replicas — once Postgres is confirmed reachable.
4. **cloud-worker** — after cloud-api, since it drains the same outbox/sync
   tables cloud-api writes to; starting it first against a still-recovering
   Postgres just means more retried jobs.

### 3.3 What recovers automatically once cloud comes back

Every Site Gateway at every restaurant is running its own `OutboxWorker`
(`apps/site-gateway/src/components/outbox-worker.ts`, default
`SYNC_POLL_INTERVAL_MS` = 1s) the entire time cloud was down, accumulating
undelivered `order.created.offline` events (and any other outbox rows —
fiscal, print-adjacent) in each Gateway's local SQLite. The moment cloud-api
is reachable again, **every Gateway drains its backlog automatically, no
manual per-location intervention needed** — this is the same mechanism
covered in more detail from the Gateway-down-from-cloud's-perspective view
in `docs/runbooks/incident-gateway-offline.md` §3. This now applies to
`order.created.offline`, `order.item_added.offline`,
`order.sent_to_kitchen.offline`, and `order.payment_recorded.offline`
outbox rows alike (slices 1-3), all delivered and applied idempotently on
the cloud side once reachable. What does **not** recover automatically:
anything genuinely blocked on WAN during the outage (see §2 above) —
opening/closing a cash shift, a card payment, or a device's first
location/catalog lookup — is exactly where staff left it; they still have
to complete that step now that cloud is back, same as they would have
during normal operation.

---

## 4. References

- `apps/cloud-api/src/modules/health/health.controller.ts` — `/live`,
  `/ready`, `/build-info`.
- `apps/cloud-api/src/modules/metrics/` — `/api/v1/metrics`.
- `infrastructure/monitoring/prometheus/alerts.yml` — alerting rules
  (partially aspirational, see §1.2 caveat).
- `docs/superpowers/specs/2026-08-18-offline-order-creation.md` — the real,
  current scope of Site Gateway's offline capability (slices 1-3: order
  create, add-item/send-to-kitchen, cash payment), including its explicit
  §8/§9/§10 "Deferred" sections for what's still not covered.
- `apps/pos-web/src/stores/cart.ts` and `apps/pos-web/src/routes/
  PaymentPage.tsx` — which calls go to `gatewayClient` (local) vs.
  `apiClient` (cloud) today.
- `apps/site-gateway/src/components/outbox-worker.ts` — automatic drain on
  reconnect.
- `infrastructure/docker/Dockerfile.cloud-api` — build/healthcheck.
- `docs/runbooks/incident-gateway-offline.md` — the inverse scenario (one
  location unreachable, cloud otherwise healthy).
- `docs/runbooks/incident-bad-release-rollback.md` — if the outage is
  caused by a bad deploy rather than infrastructure failure.
- `docs/runbooks/production-deployment.md` §1.2 — full observability
  design and its own honest caveats.
