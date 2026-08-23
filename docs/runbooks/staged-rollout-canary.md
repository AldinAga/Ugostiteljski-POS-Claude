# Staged Rollout / Canary Runbook

**Status:** Draft, written against the real code/config in this session and
**not yet rehearsed as a live drill** — no staging/production environment,
load balancer, or second cloud-api replica exists in this sandbox (see
`docs/runbooks/production-deployment.md` for this project's honesty-first
convention, which this document follows). Everything below is a concrete,
executable procedure against real files in this repo (Caddyfile syntax,
real metric names, real endpoints) — what has **not** been done is running
it against live infrastructure. Treat the first real canary rollout as the
actual first test of this procedure, and expect to correct it.

**Relationship to other runbooks — read this first, do not duplicate:**

- `docs/runbooks/incident-bad-release-rollback.md` is the honest **today**
  story: no staged rollout exists yet, rollback means "redeploy the
  previous image tag, full stop." That document explicitly says "if that
  changes later, update this document rather than pretending it already
  works that way" — **this is that update.** Once the procedure below is
  actually in use, add a cross-reference from that document's §2 pointing
  here as the preferred path, and keep the "redeploy previous tag" fallback
  documented for when staged rollout itself is unavailable (e.g. only one
  environment/replica exists, or the canary infrastructure below hasn't
  been provisioned yet).
- `docs/runbooks/production-deployment.md` §1.2/§1.3 is the source of truth
  for what metrics actually exist (`GET /api/v1/metrics` on cloud-api,
  `GET /metrics` on each Site Gateway) — this document only adds _how to
  read them during a staged rollout_, not new metrics.
- `.github/workflows/release.yml` builds, signs, and SBOMs the images this
  runbook rolls out. That workflow does not deploy anything — this runbook
  is the human decision procedure for what happens to a released image
  after it exists in the registry.

---

## 0. Why this repo needs two different staged-rollout procedures, not one

This is a multi-tenant platform with **two structurally different
deployable units**, and "canary" means something different for each. Do
not conflate them:

|                        | `cloud-api` / `cloud-worker`                                                                                                         | `site-gateway`                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Deployment topology    | One shared fleet, all tenants (`deployment-topology.md` §2.2: cloud-api is a "replicable modular monolith")                          | One instance **per restaurant location**, running on that restaurant's own LAN hardware   |
| Data store             | One shared PostgreSQL database, tenant-isolated by `tenant_id` column + `TenancyGuard` (ADR-0011) — **not** a separate DB per tenant | One local SQLite file per location (`apps/site-gateway`)                                  |
| What "canary" can mean | Route a subset of **requests** (by tenant) to a canary replica pool while everyone else stays on stable                              | Deploy the new build to one **physical location** first, literally the unit of deployment |
| Natural canary unit    | A designated pilot tenant (or small tenant %), not a whole environment                                                               | A designated pilot restaurant                                                             |

Both procedures share the same shape (pick a small blast radius → watch
real metrics → promote or roll back), but the mechanics differ because one
is "split traffic within one fleet" and the other is "deploy to one physical
box before the rest." Sections 1 and 2 cover each.

---

## 1. Canary rollout for `cloud-api` / `cloud-worker` (canary-tenant, shared fleet)

### 1.1 The mechanism: header-based traffic split at the reverse proxy

There is no service mesh, feature-flag service, or weighted-routing
Kubernetes/orchestrator config in this repo (per `production-deployment.md`
§2, TLS termination and the "any container runtime" stance). The one piece
of routing infrastructure this repo already recommends is **Caddy** in
front of cloud-api (`docs/runbooks/production-deployment.md` §2). Caddy can
do request-level routing on a header, which is exactly what's needed: every
authenticated request already carries `x-tenant-id`
(`apps/cloud-api/src/common/guards/tenancy.guard.ts` resolves tenant in
priority order `request.tenantId` → `x-tenant-id` header → query param →
route param → body field; `apps/pos-web/src/api/client.ts` sets this header
from `appConfig.tenant.defaultTenantId` on every request today).

**Security note, so this isn't misread as a new trust boundary:** routing
on `x-tenant-id` at the proxy layer is a **traffic-split decision only** —
it decides which _code version_ answers the request, not which _tenant's
data_ the request can see. `TenancyGuard` (ADR-0011) still runs inside
whichever cloud-api replica answers and still enforces the real
authorization/tenant-scoping decision independent of which pool the proxy
picked. A spoofed or mismatched header at the proxy layer can, at worst,
send a request to the wrong _version_ of cloud-api (an availability/testing
concern, which is the whole point of canarying carefully) — it cannot grant
access to another tenant's data, because that enforcement happens
downstream of routing, inside the app, per-request, regardless of which
pool served it.

### 1.2 Prerequisites (provision once, reuse every release)

1. Run **two** cloud-api replica pools behind Caddy: `cloud-api-stable`
   (the current production image tag) and `cloud-api-canary` (the new
   release candidate tag from `release.yml`). Same for `cloud-worker` if
   the release touches shared business logic (see
   `incident-bad-release-rollback.md` §2.1 point 5 for why cloud-api/
   cloud-worker version-skew is a real risk — keep them paired per pool).
2. Maintain a short, explicit list of **canary tenant IDs** — start with
   **one** low-traffic, consenting pilot tenant (ideally an internal/staff
   test tenant or a restaurant that has explicitly opted in to early
   releases), not a random production tenant. Expand this list only after
   promotion (§1.4).
3. Both pools point at the **same** Postgres/Redis — this is a code-version
   canary, not a data-isolation canary. This means any migration shipped
   with the canary must already satisfy the expand/contract discipline in
   `production-deployment.md` §5 (the stable pool's old code must still
   work against the post-migration schema) — a canary does not relax that
   requirement, it depends on it.

### 1.3 Caddyfile — canary routing by tenant

```caddyfile
api.yourdomain.tld {
        encode gzip

        # Canary tenants (start with exactly one pilot tenant ID here,
        # expand only after a clean soak period — see §1.4/§1.5).
        @canary_tenant header X-Tenant-Id "t_pilot_restaurant_001"

        handle @canary_tenant {
                reverse_proxy cloud-api-canary:3000 {
                        header_up Host {host}
                        header_up X-Real-IP {remote}
                        header_up X-Forwarded-For {remote}
                        header_up X-Forwarded-Proto {scheme}
                }
        }

        handle /api/v1/health/* {
                reverse_proxy cloud-api-stable:3000
        }

        # /api/v1/metrics stays internal-only, same as the base
        # production-deployment.md §2 Caddyfile — do not expose it publicly.
        handle /api/v1/metrics {
                respond 404
        }

        handle {
                reverse_proxy cloud-api-stable:3000 {
                        header_up Host {host}
                        header_up X-Real-IP {remote}
                        header_up X-Forwarded-For {remote}
                        header_up X-Forwarded-Proto {scheme}
                }
        }
}
```

This is additive to the base Caddyfile in `production-deployment.md` §2,
not a replacement — outside of an active rollout, delete the
`@canary_tenant`/`handle @canary_tenant` block entirely and every request
hits `cloud-api-stable`, matching that document's baseline exactly.

**A percentage-based canary** (instead of/in addition to named tenants) can
use Caddy's `@canary_percent expression rand_int_range(request_id, 0, 99) < 5`
style header/matcher constructs for a true "N% of requests, any tenant" split
once the tenant-based canary above has proven the mechanism works — start
with a named pilot tenant first, since it gives a human a specific
restaurant to call if something breaks, which a random 5% slice does not.

### 1.4 Watch — real signals, real thresholds

Reuse `GET /api/v1/metrics` (`apps/cloud-api/src/modules/metrics/`, see
`production-deployment.md` §1.2) exactly as `incident-bad-release-rollback.md`
§1.2 describes for detecting a bad release — the difference here is you are
watching it **before** promoting to the whole fleet, not after full
exposure:

- `http_request_duration_seconds{status_code=~"5.."}` — compare the
  canary pool's error rate to the stable pool's over the same window. The
  metric is **not** labeled by tenant or by pool today (see the caveat in
  §1.6) — scrape each pool's `/api/v1/metrics` **separately** (one
  Prometheus target per pool, or two ad-hoc `curl`s during a manual soak)
  so the comparison is meaningful; a single merged scrape target cannot
  distinguish "the canary is unhealthy" from "the stable pool is unhealthy."
- `auth_failures_total{guard,reason}` — a spike isolated to the canary
  pool's scrape and correlated with the canary's deploy timestamp
  (`GET /api/v1/health/build-info` on the canary pool, per
  `incident-bad-release-rollback.md` §1.1) is a strong signal specific to
  the new code.
- `idempotency_key_replay_total` — a spike on the canary pool suggests
  clients are retrying failed requests against it more than baseline.
- Node process metrics (event loop lag, heap/RSS, GC pause) on the canary
  pool only — catches a memory leak or blocking bug before it reaches every
  tenant.
- Application logs for the pilot tenant specifically (grep/query by
  whatever the pilot tenant's `tenant_id` is, via the request-logging
  middleware's structured output) — with only one pilot tenant on the
  canary, log-level inspection is cheap and catches things a percentile
  metric would smooth over.

**Minimum soak window before promoting:** at least 30-60 minutes of the
pilot tenant's real usage pattern covering at least one full order
lifecycle (login → order create → send to kitchen → payment capture — the
same critical path `infrastructure/load-testing/pos-critical-path.js`
exercises synthetically). A canary that has only received a handful of
requests has not actually been tested; do not promote on elapsed time alone
if the pilot tenant simply hasn't been busy.

### 1.5 Promote or roll back

**Promote** (canary looks healthy):

1. Widen the canary tenant list gradually — one pilot tenant → a handful of
   consenting tenants → a percentage-based split (§1.3) → 100%.
2. At 100%, retag `cloud-api-stable` to the new image and remove the
   `cloud-api-canary` pool / delete the `@canary_tenant` Caddyfile block —
   the new version _is_ stable now, don't leave a permanent second pool
   running unnecessarily.
3. Update the recorded "last known good" build-info (see
   `incident-bad-release-rollback.md` §1.1) so a future rollback has a
   correct target.

**Roll back** (canary shows a real regression):

1. Remove the `@canary_tenant` block (or the percentage split) from the
   Caddyfile — every request, including the pilot tenant's, now goes back
   to `cloud-api-stable` immediately. This is faster than a full redeploy
   because `cloud-api-stable` was never touched.
2. Stop/scale down the `cloud-api-canary` pool.
3. If the canary had already written bad data (e.g. a buggy order/payment
   write for the pilot tenant), that is a data-remediation problem, not a
   routing problem — same caveat as
   `incident-bad-release-rollback.md` §2.3, scoped to just the pilot
   tenant's rows this time, which is one of the real benefits of having
   canaried by tenant rather than by traffic percentage: the blast radius
   of any bad write is one named, known tenant, not a random 5% of orders
   across the whole platform.
4. File the failure per §3 below before retrying.

### 1.6 Known gaps in this mechanism — do not overclaim

- **Metrics are not tenant- or pool-labeled today.** `MetricsService`
  (`apps/cloud-api/src/modules/metrics/metrics.service.ts`) has no
  `tenant_id` or `pool` label on any instrument. The per-pool comparison in
  §1.4 works only because the canary and stable pools are **separate
  processes with separate `/api/v1/metrics` scrape endpoints** — the
  isolation is at the infrastructure level (two containers, two scrape
  targets), not inside the metric data itself. If this canary mechanism
  becomes routine, adding a `pool` label (`stable`/`canary`) to the existing
  histograms/counters would let one shared Prometheus/Grafana view show
  both pools side by side instead of requiring two separate scrape
  configs — flagged here as a real, scoped follow-up, not done in this
  session.
- **`x-tenant-id` is client-supplied,** not derived from the JWT. Today's
  pos-web sets it from local config (`appConfig.tenant.defaultTenantId`),
  and `TenancyGuard` accepts it as one of several resolution sources. This
  is fine for canary _routing_ (§1.1's security note explains why) but
  means the Caddyfile matcher is matching on a value the client chose to
  send, not a cryptographically verified claim — do not repurpose this
  matcher for anything security-sensitive.
- **No load balancer/orchestrator config exists in this repo to actually
  run two pools of the same service** — `infrastructure/docker/
docker-compose.yml` runs exactly one `cloud-api` container. Standing up
  `cloud-api-stable` and `cloud-api-canary` as two named services (same
  image family, different tags) pointed at by the Caddyfile above is a
  real, small Compose change but has not been written or tested in this
  session — do that before the first real canary attempt, not during an
  incident.

---

## 2. Staged rollout for `site-gateway` (canary-location, one instance per restaurant)

### 2.1 Why this one is simpler and different

Site Gateway is **already** deployed one-instance-per-restaurant (per
`production-deployment.md` §1.3: "Site Gateway is a per-restaurant local
service"). There is no shared fleet to split traffic within — the natural
canary unit is a **physical location**, and "rollout" already means
"deploy this location, then that one," one at a time, by construction. This
section is about doing that deliberately and in order, rather than
"whichever restaurant's owner happens to update first."

### 2.2 Prerequisites

- The central fleet view already exists:
  `GET /central/devices` and `GET /central/health/summary`
  (`apps/cloud-api/src/modules/devices/`, referenced in
  `docs/runbooks/incident-gateway-offline.md`) list every location's Site
  Gateway and its last heartbeat/health state — use this to pick and track
  the canary location(s) and to confirm the rest of the fleet stays healthy
  while the canary soaks.
- Each Site Gateway already exposes `GET /metrics`
  (`apps/site-gateway/src/components/metrics.service.ts`, see
  `production-deployment.md` §1.3) with real, location-local gauges:
  `outbox_pending_count`, `outbox_oldest_pending_age_seconds`,
  `print_jobs_by_status`, `fiscal_documents_by_status`. These are exactly
  the signals that matter for a Site Gateway release, because a bad
  Gateway release most often shows up as sync lag, stuck print jobs, or
  fiscal document failures — not as an HTTP 5xx rate (Site Gateway has no
  meaningful HTTP client load to speak of; it's a local service the POS
  terminal talks to on the restaurant's own LAN).
- Each Site Gateway also exposes `GET /live`, `/ready`, `/build-info` —
  confirm `/build-info` on the canary location after deploy, same
  discipline as cloud-api's build-info check.

### 2.3 Procedure

1. **Pick one canary location.** Prefer a location with an engaged,
   responsive owner/operator who can quickly confirm "does the POS/KDS
   still work" in person, and ideally lower nightly order volume than the
   platform's busiest locations (fewer orders at risk if something's
   wrong, but still real usage, unlike a synthetic test).
2. **Deploy the new `site-gateway` image/build to that one location only.**
   The exact mechanism (SSH + `docker compose pull && up -d`, a local
   update script, a remote management agent) is whatever the site's own
   deployment tooling is — this repo does not yet have a remote fleet
   push mechanism for Site Gateway; see the gap noted in
   `production-deployment.md` §1.1 about `InboxProcessor.enqueue()` never
   being called from the network today, which is the same underlying gap
   (no push channel to gateways yet).
3. **Watch that location's `GET /metrics` for at least one full service
   period** (a lunch or dinner shift, not just a few minutes — Site
   Gateway bugs often show up as slow degradation, e.g. `outbox_pending_count`
   creeping up over hours, not an instant spike):
   - `outbox_pending_count` / `outbox_oldest_pending_age_seconds` rising
     and not draining — the new build is failing to sync to cloud.
   - `print_jobs_by_status{status="failed_terminal"}` increasing — a
     printing regression.
   - `fiscal_documents_by_status{status="failed_terminal"}` increasing — a
     fiscalization regression (see `production-deployment.md` §4's
     existing fiscalization caveats; this canary does not change the fact
     that `FISCAL_PROVIDER=http` is not production-certified — if that
     provider is ever enabled, its own certification gates apply on top of
     this rollout procedure, not instead of it).
   - Confirm via `GET /central/devices` that the canary location still
     shows a fresh heartbeat throughout — a Gateway that silently stopped
     heartbeating is a worse signal than one reporting bad metrics, because
     it means visibility itself broke.
4. **Promote in small waves**, not all-at-once: canary location → a
   handful more (5-10%) → the rest. Re-check `/metrics` and
   `/central/health/summary` after each wave before starting the next.
5. **Roll back a single location** by redeploying its previous
   `site-gateway` image/build — this is strictly _simpler_ than the
   cloud-api case, because rolling back one location's Gateway has zero
   effect on any other location; there's no shared-fleet blast radius to
   reason about, and no traffic-routing config to revert (there was never
   any traffic-split in the first place, just a deploy order).

### 2.4 Known gaps — do not overclaim

- No remote/centralized push mechanism exists to deploy a new Site Gateway
  build to a location without physical/remote-admin access to that
  location's hardware — see §2.3 point 2. A staged rollout today is staged
  by **deploy order** (which location's owner/operator you contact first),
  not by an orchestrator's automated wave scheduling.
- `GET /central/devices` / `GET /central/health/summary` report heartbeat
  and online/offline state; they do not currently re-export the
  Gateway-local metrics gauges (`outbox_pending_count` etc.) up to
  cloud-api for a single central dashboard — `production-deployment.md`
  §1.3 already flags this as a natural, not-yet-built follow-up ("If/when a
  device-heartbeat mechanism lands... reporting these same values up to
  cloud-api... is a natural follow-up"). Until then, watching a canary
  location's metrics means reaching that location's `/metrics` endpoint
  directly (VPN/Tailscale/local network), not a single central pane.

---

## 3. Post-rollout / post-incident

Same discipline as `incident-bad-release-rollback.md` §3 — record, for
every staged rollout (successful or rolled back):

- The canary unit chosen (tenant ID(s) or location(s)).
- The soak duration actually observed before promote/rollback.
- Which specific metric (if any) triggered a rollback decision, and its
  value at the time.
- Whether the "known gaps" in §1.6/§2.4 mattered this time (e.g. did the
  lack of a `pool` label on cloud-api metrics slow down diagnosis?) — this
  is the evidence base for eventually prioritizing those follow-ups.

---

## 4. References

- `docs/runbooks/incident-bad-release-rollback.md` — the pre-canary
  fallback rollback procedure; still the right playbook when staged
  rollout infrastructure itself is unavailable.
- `docs/runbooks/production-deployment.md` §1.2/§1.3 — the real metrics
  this runbook watches; §2 — the base Caddyfile this runbook extends; §5 —
  migration expand/contract discipline, which canary rollout depends on
  (both pools share one database).
- `docs/runbooks/incident-gateway-offline.md` — the device heartbeat/fleet
  view (`GET /central/devices`, `GET /central/health/summary`) this
  runbook's §2 reuses.
- `docs/adr/ADR-0011-tenant-isolation.md` — why routing on `x-tenant-id` is
  safe as a traffic-split signal (TenancyGuard enforces the real boundary
  downstream, independent of which pool routed the request).
- `apps/cloud-api/src/common/guards/tenancy.guard.ts` — tenant resolution
  order (`x-tenant-id` header among the sources).
- `apps/cloud-api/src/modules/metrics/metrics.service.ts` — the real
  (unlabeled-by-tenant/pool) Prometheus instruments referenced in §1.4/§1.6.
- `apps/site-gateway/src/components/metrics.service.ts` — the real
  per-location gauges referenced in §2.2/§2.3.
- `.github/workflows/release.yml` — builds, signs (cosign keyless), and
  SBOMs (syft + buildx attestation) the images this runbook rolls out.
- `infrastructure/load-testing/pos-critical-path.js` — the synthetic
  critical path referenced as the minimum thing a canary soak should cover
  organically before promoting.
