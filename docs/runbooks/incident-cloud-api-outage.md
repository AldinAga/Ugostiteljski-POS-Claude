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
smenu.") — but the honest picture as of this session is **partial**, not
complete, local-first coverage. Per
`docs/superpowers/specs/2026-08-18-offline-order-creation.md` (the only
offline-POS slice built so far):

**Still functional locally, cloud down or not:**

- **Opening a new order / seating a table.** `apps/pos-web/src/stores/
  cart.ts`'s `ensureOrder()` calls `gatewayClient.post('/orders', ...)` —
  Site Gateway (`localhost:3100` on the restaurant LAN), not cloud-api. This
  writes to the Gateway's local SQLite (`local_orders` table) and queues an
  `order.created.offline` outbox event. The order exists and is usable
  locally immediately, with no cloud round-trip.
- **Printing** (via the Gateway's existing print queue) and **local
  fiscal adapter** where configured — these were already local-first before
  this session's offline-order-creation slice, per
  `docs/architecture/system-context.md` §3.1.
- **KDS display for already-sent tickets** — WebSocket delta transport
  between POS/KDS and the Gateway (`system-context.md` §5.4) does not
  depend on cloud.

**NOT functional locally — still requires cloud (this is the real gap, be
precise about it, not reassuring):**

- **Adding items to an order, or sending an order to the kitchen.**
  `cart.ts`'s `addProduct`, `removeItem`, and `sendToKitchen` all still call
  `apiClient` (cloud-api) directly, unchanged by the offline-order-creation
  slice — see that spec's §8 "Deferred": *"Offline add-item /
  send-to-kitchen ... an order created locally while WAN is down cannot
  have items added to it until WAN returns — table can be opened, but the
  tab stays empty until connectivity is back."* This is the single biggest
  practical limitation today: a server can walk up to a table and "open" it
  during a cloud outage, but cannot actually ring in what the guest ordered
  until the WAN comes back.
- **Payment capture.** Also unchanged/cloud-direct per the same spec's §8:
  *"Offline payments. Payment capture is unchanged (cloud-direct); closing
  a check requires WAN regardless of this slice."* `PaymentController.
  capturePayment()` (`apps/cloud-api/src/modules/payments/
  payment.controller.ts`) is a cloud-api-only endpoint with no Gateway-local
  equivalent. **A restaurant cannot close out and collect payment on any
  check while cloud is down**, full stop — this has not changed as of this
  session.
- **Cash shift open/close**, **catalog/product lookups the device hasn't
  already cached in-session**, and **cross-device visibility of a locally
  created order** (a second POS/KDS at the same site can't see an order
  created locally on another device until it syncs) — all explicitly listed
  as deferred in the same spec.

**The one sentence that matters for a restaurant owner during this
incident:** during a cloud outage, staff can seat guests and open tabs, but
cannot ring in orders, send them to the kitchen, or take payment — this is
materially better than a fully cloud-dependent POS (nothing was possible
before this slice) but is not yet "the restaurant keeps operating normally
offline." Do not promise more than that.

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
in `docs/runbooks/incident-gateway-offline.md` §3. What does **not**
recover automatically: any order that was opened locally during the outage
but never had items added or was never paid (see §2 above) is exactly where
staff left it — the outage recovering does not retroactively let a server
"catch up" the tab; they still have to walk through add-item/send/payment
now that cloud is back, same as they would have during normal operation.

---

## 4. References

- `apps/cloud-api/src/modules/health/health.controller.ts` — `/live`,
  `/ready`, `/build-info`.
- `apps/cloud-api/src/modules/metrics/` — `/api/v1/metrics`.
- `infrastructure/monitoring/prometheus/alerts.yml` — alerting rules
  (partially aspirational, see §1.2 caveat).
- `docs/superpowers/specs/2026-08-18-offline-order-creation.md` — the real,
  current scope of Site Gateway's offline capability, including its
  explicit "Deferred" section.
- `apps/pos-web/src/stores/cart.ts` — which calls go to `gatewayClient`
  (local) vs. `apiClient` (cloud) today.
- `apps/site-gateway/src/components/outbox-worker.ts` — automatic drain on
  reconnect.
- `infrastructure/docker/Dockerfile.cloud-api` — build/healthcheck.
- `docs/runbooks/incident-gateway-offline.md` — the inverse scenario (one
  location unreachable, cloud otherwise healthy).
- `docs/runbooks/incident-bad-release-rollback.md` — if the outage is
  caused by a bad deploy rather than infrastructure failure.
- `docs/runbooks/production-deployment.md` §1.2 — full observability
  design and its own honest caveats.
