# Production Deployment Runbook

> **Superseded in part (phase 2, migration 0038).** POS no longer has its own central admin
> (`central-admin-web`, `/central/*`), plans, subscriptions or licence signing
> (`ENTITLEMENT_*`, `CENTRAL_JWT_*`, `SUBSCRIPTION_WEBHOOK_SECRET`). Restaurants, modules and
> licences come from Centralni admin (`CENTRAL_ADMIN_URL`, `CENTRAL_ADMIN_SERVICE_TOKEN`;
> `tenant_licence_state`, `LicenceGuard`); the site gateway verifies Centralni admin's licence
> offline. Sections below that describe the removed pieces are historical.

**Status:** Draft, covers the state of the system as of 2026-08-17.
**Provider-neutral:** per `docs/architecture/deployment-topology.md` §2.1,
this runbook targets "any container runtime + managed PostgreSQL/Redis/S3".
It deliberately does not name AWS/GCP/Azure/Hetzner/etc. — the cloud
provider is locked by a future ADR (ADR-0014 references this), not by this
document.

This is an honesty-first runbook. Sections below are split into what is
actually built and testable today, and what is a known, unclosed gap. Do
not read "pre-flight checklist" items as "certified" — several are
explicitly marked dev-only or untested against real external systems.

---

## 1. Required secrets/credentials before first deploy

None of these have safe production defaults. cloud-api's own code falls
back to insecure hardcoded dev secrets for `JWT_SECRET` and
`CENTRAL_JWT_SECRET` if the env var is unset (see
`apps/cloud-api/src/modules/auth/auth.module.ts` and
`.../central-auth/central-auth.module.ts`) — that fallback exists so local
dev doesn't hard-fail, **it must never reach production**. There is
currently no startup guard that refuses to boot in `APP_ENV=production`
with the dev fallback active; add one before first real deploy, or at
minimum alert on it.

| Variable                                                                                                                                                                                | Purpose                                                                                                                                                                                                    | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `JWT_SECRET`                                                                                                                                                                            | Signs tenant-facing (POS/admin-web) access tokens                                                                                                                                                          | Generate with `openssl rand -base64 48`. Rotating it invalidates all live sessions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `CENTRAL_JWT_SECRET`                                                                                                                                                                    | Signs central-admin (operator console) tokens                                                                                                                                                              | Must be a **different** value from `JWT_SECRET` — deliberately separate token spaces so a leaked tenant token can never be replayed as a central-admin token.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `ENTITLEMENT_PRIVATE_KEY` / `ENTITLEMENT_KEY_ID`                                                                                                                                        | Ed25519 keypair cloud-api uses to sign subscription/module entitlement tokens that Site Gateway and other verifiers check offline                                                                          | See §1.1 below — this needs a real generation + storage + rotation plan, not the dev keypair.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `DATABASE_URL`                                                                                                                                                                          | Postgres connection string (`postgresql://user:pass@host:5432/db`)                                                                                                                                         | Point at the managed Postgres instance. `apps/cloud-api/drizzle.config.ts` and CI both use `ugostiteljski_pos` as the DB name convention — keep that consistent unless there's a reason not to.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `REDIS_URL`                                                                                                                                                                             | Redis connection string for BullMQ queues / cache                                                                                                                                                          | Managed Redis. Not source-of-truth — safe to lose and rebuild queue state, per `deployment-topology.md` §2.3.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `PUBLIC_BASE_URL`                                                                                                                                                                       | Public HTTPS origin cloud-api reports about itself                                                                                                                                                         | Used in generated links; should match the TLS-terminated public hostname (§2).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `OBJECT_STORAGE_ENDPOINT` / `OBJECT_STORAGE_REGION` / `OBJECT_STORAGE_BUCKET` / `OBJECT_STORAGE_ACCESS_KEY_ID` / `OBJECT_STORAGE_SECRET_ACCESS_KEY` / `OBJECT_STORAGE_FORCE_PATH_STYLE` | S3-compatible object storage credentials, referenced in `docs/architecture/deployment-topology.md` §2.1 as a required cloud dependency (tenant branding/logo assets today; receipt/document exports later) | **Resolved this session** — wired into `apps/cloud-api/src/config/config.schema.ts` (`objectStorage` section) and consumed by `apps/cloud-api/src/modules/storage/object-storage.service.ts` via `@aws-sdk/client-s3`. The section is optional as a whole (cloud-api still boots without it, matching the `redis.enabled` pattern), but **all six vars are required together** the moment any one of them is set — leaving one out fails config validation at boot rather than silently half-working. Works against any S3-compatible endpoint (AWS S3, MinIO, Backblaze B2, DigitalOcean Spaces, Cloudflare R2); set `OBJECT_STORAGE_FORCE_PATH_STYLE=true` for MinIO and most non-AWS providers. Production must set real values before `POST /tenants/:id/branding/logo` (the first real consumer) will work — without them that endpoint returns `503 Service Unavailable` instead of crashing at startup. |
| `NEXT_PUBLIC_API_URL` (admin-web, central-admin-web)                                                                                                                                    | Browser-facing cloud API base URL, baked in at **build time**                                                                                                                                              | Must be the public HTTPS origin (e.g. `https://api.yourdomain.tld/api/v1`), never a Docker-internal hostname — see §2 and §3.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `VITE_API_BASE_URL` (pos-web, kds-web)                                                                                                                                                  | Same as above, Vite's build-time equivalent                                                                                                                                                                | pos-web additionally needs `VITE_GATEWAY_BASE_URL`, which points at the **local** Site Gateway on the restaurant LAN, not the cloud — do not confuse the two.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                                                                                                                                                           | OTLP/HTTP collector origin (e.g. `https://otel-collector.internal:4318`) for OpenTelemetry trace export                                                                                                    | **Optional.** Unset in dev/CI is a deliberate, clean no-op — see §1.2 below. Not a secret by itself, but the collector endpoint is usually internal-network-only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

### 1.1 Entitlement signing key — dev vs. production

This session's dev setup generates a throwaway Ed25519 keypair with:

```js
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
```

(`apps/cloud-api/src/modules/subscription/crypto/ed25519.service.ts`). That
is fine for local dev/test — it is not fine for production, because:

- It is not stored anywhere durable; restarting the dev container with a
  fresh env means a fresh key, silently invalidating every previously
  issued entitlement token.
- There is no rotation plan, no key ID scheme beyond the placeholder
  `dev-key-1`, and no revocation path.

For production:

1. Generate the keypair **once**, outside of application code, using the
   same primitive (`node -e "..."` one-liner in
   `infrastructure/docker/.env.example`, or an equivalent offline script) —
   not by letting cloud-api generate it implicitly at boot.
2. Store the private key in the platform's secrets manager (whatever the
   chosen container runtime provides — this is intentionally
   provider-neutral per §2.1 of `deployment-topology.md`), never in an env
   file committed to the image or repo.
3. Distribute the **public** key to every verifier (Site Gateway
   instances, any offline entitlement check) via the existing
   `ENTITLEMENT_PUBLIC_KEY` config path already present in
   `apps/site-gateway/.env.example`.
4. Assign a real `ENTITLEMENT_KEY_ID` (not `dev-key-1`) for the initial
   production keypair. It does not need to come from the rotation endpoint
   below for the very first key — it only needs to be registered as an
   active row in `entitlement_public_keys` (matching the value of
   `ENTITLEMENT_KEY_ID`) so `EntitlementService.verifySnapshot()` can find
   it.
5. **Rotation is now implemented** (`docs/architecture/entitlement-architecture.md`
   §4, "Key Rotation"), operator-driven via `/central/entitlement-keys`
   (`apps/cloud-api/src/modules/central-admin/central-entitlement-key.{service,controller}.ts`,
   guarded by `CentralAuthGuard` like every other `/central/*` resource —
   this is an operator action, never reachable by a tenant or tenant
   employee). The exact procedure, matching the architecture doc's 30-day
   overlap guidance:

   1. **Generate**: `POST /central/entitlement-keys/rotate` with a central
      admin bearer token. Generates a real Ed25519 keypair
      (`Ed25519Service.generateKeyPair()`), inserts the **public** half into
      `entitlement_public_keys` as an active trust-store row under a new
      `key_id` (scheme: `entk_<unix-ms>_<4 random hex bytes>` — sortable by
      generation time, collision-free without a DB round-trip), and returns
      `{ keyId, publicKey, privateKey, algorithm, warning }` in the HTTP
      response **exactly once**. The private key is never written to the
      database, never logged, and cannot be recovered if this response is
      lost — copy it out immediately.
   2. **Deploy the new signing key**: set `ENTITLEMENT_PRIVATE_KEY` to the
      returned `privateKey` and `ENTITLEMENT_KEY_ID` to the returned
      `keyId` in the secrets manager, then roll out cloud-api. From this
      point, newly-issued entitlement snapshots
      (`EntitlementService.issueSnapshot()`) are signed with the new key.
      The old key is still active in the trust store, so
      `EntitlementService.verifySnapshot()` still accepts
      previously-issued, not-yet-refreshed tokens signed with it — this is
      the overlap window.
   3. **Distribute the public key**: verifiers (Site Gateway instances)
      pick up the new active key automatically. Site Gateway's
      `EntitlementCacheService` already polls the cloud API on a REST-pull
      cadence for entitlement snapshots
      (`GET /entitlements/current/:tenantId`); `GET /entitlements/trust-keys`
      (`EntitlementController.listTrustKeys()`,
      `EntitlementService.listActivePublicKeys()`) rides that same
      already-working REST-pull mechanism to list every currently-active
      public key, so a gateway can refresh its local trust store on the
      same cadence. **Caveat**: as of this session, Site Gateway's
      `EntitlementCacheService` still verifies against a single static
      `ENTITLEMENT_PUBLIC_KEY` env var rather than consuming
      `/entitlements/trust-keys` into a multi-key local trust store — that
      gateway-side wiring is a tracked follow-up, not yet done (see the
      key-rotation session's report for why it was scoped out: it's a
      genuinely separate, larger change to `apps/site-gateway`, not a
      "minimal, clearly scoped" addition). Until that follow-up lands,
      treat the overlap window as informational at the cloud-api level
      only — a single gateway's `ENTITLEMENT_PUBLIC_KEY` still has to be
      updated by redeploying that gateway with the new key once you're
      ready to cut it over. The architecture doc's design intent (push via
      "Cloud sync inbox", `entitlement.revision`/`entitlement.snapshot`
      message types in `apps/site-gateway/src/components/inbox-processor.ts`)
      is likewise designed but not wired to any network source today —
      nothing in this codebase currently calls `InboxProcessor.enqueue()`
      from the network, so `/entitlements/trust-keys` (REST pull, matching
      the pattern that already works for snapshots) was chosen over
      inventing a push channel that would sit unused like the existing one.
   4. **Wait out the overlap window** — architecture doc guidance is ~30
      days — while both keys stay active, monitoring that gateways have
      picked up the new key (once the gateway-side consumer above is
      built; until then, this step is "redeploy every gateway with the new
      `ENTITLEMENT_PUBLIC_KEY`").
   5. **Retire the old key**: `POST /central/entitlement-keys/:keyId/retire`
      sets `isActive = false` and `rotatedAt = now()` on the old key.
      `CentralEntitlementKeyService.retire()` refuses this call (409) if
      `keyId` matches the **currently-configured** `ENTITLEMENT_KEY_ID` —
      i.e. you cannot retire the key cloud-api is presently signing with,
      only a key you've already rotated away from.
   6. `GET /central/entitlement-keys` lists every key (id, key_id,
      algorithm, isActive, rotatedAt, createdAt) at any point for an audit
      trail — it never returns key material, public or private; the public
      key is only ever exposed via `/entitlements/trust-keys` (intended for
      machine verifiers) and the private key only ever appears once, in the
      `rotate()` response.

   Unit tests: `apps/cloud-api/src/modules/central-admin/central-entitlement-key.service.spec.ts`
   (rotate/retire logic, refusal to retire the current signing key, proof
   the private key is never persisted) and
   `apps/cloud-api/src/modules/subscription/entitlement-key-distribution.spec.ts`
   (end-to-end: a key generated by `rotate()` reaches
   `listActivePublicKeys()` and verifies a signature made with it, proving
   the distribution path actually works).

### 1.2 Observability — Prometheus metrics + OpenTelemetry tracing

Closes the gap previously flagged against `deployment-topology.md` §2.1
("monitoring (OpenTelemetry, Prometheus, Grafana)"), which listed
observability as a required cloud dependency while zero instrumentation
existed in `apps/cloud-api`.

**Prometheus (`prom-client`):**

- `GET /api/v1/metrics` — Prometheus text-exposition format, always on, no
  env var needed. Implemented in `apps/cloud-api/src/modules/metrics/`.
- Includes: an `http_request_duration_seconds` histogram (labeled
  `method`/`route`/`status_code`, recorded for every request via
  `MetricsMiddleware`, including auth rejections and 404s — see the
  comment in `metrics.middleware.ts` for why that's a middleware and not an
  interceptor); an `idempotency_key_replay_total` counter (incremented in
  `IdempotencyInterceptor` whenever a cached response is served — retry/
  double-click rate); an `auth_failures_total` counter labeled `guard`/
  `reason` (incremented in `JwtAuthGuard` and `CentralAuthGuard`, useful
  operationally and as an early brute-force signal); and Node.js default
  process metrics (`collectDefaultMetrics()` — event loop lag, heap/RSS,
  GC pause duration).
- **Port/path decision:** `/api/v1/metrics` shares cloud-api's normal port
  and `/api/v1` prefix and uses the same `@SkipAuth()`/`@SkipTenancy()`
  pattern as the health endpoints — it does **not** get a dedicated port
  the way `apps/cloud-worker`'s `HEALTH_PORT` does. cloud-worker needs its
  own listener because it has no other HTTP surface at all; cloud-api
  already runs one NestJS server and already documents not opening a
  second port for a secondary concern (the KDS WebSocket gateway shares
  the same port for the same reason — see `main.ts`). Standing up a truly
  separate listener would mean a second `http.Server` outside Nest's
  pipeline plus new published ports across `docker-compose.yml` and
  `Dockerfile.cloud-api`, for one extra route. Defense-in-depth is instead
  achieved at the reverse-proxy layer: keep `/api/v1/metrics`, like
  `/api/v1/health/*`, reachable only from the internal network/scraper —
  see the Caddy/nginx examples in §2 below, which now exclude it from the
  public `reverse_proxy` block.

**OpenTelemetry tracing (`@opentelemetry/sdk-node` +
`@opentelemetry/auto-instrumentations-node`, OTLP/HTTP export):**

- Controlled entirely by `OTEL_EXPORTER_OTLP_ENDPOINT` (see §1 table). When
  unset, `apps/cloud-api/src/tracing.ts` never constructs or starts the SDK
  — a clean no-op verified by `apps/cloud-api/src/tracing.spec.ts`, so this
  does not affect local dev, CI, or an environment with no collector
  reachable.
- When set, exports to `${OTEL_EXPORTER_OTLP_ENDPOINT}/v1/traces` and
  auto-instruments `http`/`express`/`pg` (via
  `getNodeAutoInstrumentations()`, with the noisy `fs` instrumentation
  disabled).
- **Bootstrap gotcha:** OTel's auto-instrumentation patches modules via
  require-in-the-middle hooks installed when the SDK starts — those hooks
  only catch modules `require()`d _after_ the hook is installed. `src/
tracing.ts` is therefore imported as the literal first line of
  `main.ts`, before `AppModule` (and everything it transitively pulls in,
  including `pg`/`express`), so the SDK starts before those modules are
  first loaded. This is the standard documented Node/Nest OTel bootstrap
  pattern, not a project-specific workaround.
- **Correlation ID ↔ trace correlation:** `CorrelationIdMiddleware`
  attaches the per-request correlation ID (already generated for request
  logging) as a `correlation.id` span attribute via
  `trace.getActiveSpan()?.setAttribute(...)`, so a trace and its
  corresponding log lines can be cross-referenced by that ID. This is a
  best-effort, low-surgery addition (a couple of lines in the existing
  middleware) — it does not implement a full log-exporter/trace-context
  propagation pipeline, which would be a larger undertaking.
- No live OTLP collector exists in this environment, so real end-to-end
  export has not been verified here — only the no-op-when-unconfigured
  behavior and SDK construction were tested.

### 1.3 Site Gateway metrics — `GET /metrics` (per-location, not part of the cloud fleet scrape)

Closes the remaining gap flagged in `deployment-topology.md` §8 ("Sync lag
metrika", "Print queue status", "Fiscal provider status") — instrumentation
now exists in `apps/site-gateway/src/components/metrics.service.ts`.

- **Why local, not reported to cloud-api:** Site Gateway is a per-restaurant
  local service, not part of cloud-api's fleet (unlike cloud-api/cloud-worker,
  which run centrally and are already scraped by one Prometheus instance).
  There is currently no heartbeat/telemetry channel from Site Gateway to
  cloud-api that these values could ride along on, so the pragmatic choice —
  matching cloud-api's own `/api/v1/metrics` pattern — is a standard
  Prometheus "scrape the instance directly" endpoint exposed by Site Gateway
  itself, at `GET /metrics` alongside its existing `/live`/`/ready`/
  `/build-info` health endpoints. An operator who wants fleet-wide visibility
  points a Prometheus instance at each location's gateway (e.g. via a VPN/
  Tailscale mesh, or federation back to a central Prometheus) the same way
  they'd scrape cloud-api. If/when a device-heartbeat mechanism lands (see
  `apps/cloud-api/src/modules/devices/`), reporting these same values up to
  cloud-api as an additional labeled-by-gateway export is a natural follow-up
  for centralized fleet dashboards without a per-location Prometheus — but
  that is not implemented here.
- **Metrics exposed** (`prom-client`, plain module — Site Gateway is a
  plain Fastify app with no DI container, so this is a hand-instantiated
  class in `main.ts`, not an injectable):
  - `outbox_pending_count` (gauge) — rows in the local outbox not yet
    synced to cloud (`processed_at IS NULL`); the sync-lag headline number.
  - `outbox_oldest_pending_age_seconds` (gauge) — age of the oldest
    unsynced row, 0 if none pending; catches "a few rows stuck for hours"
    even when the pending count itself looks small.
  - `print_jobs_by_status` (gauge, labeled `status`) — one time series per
    `print_jobs.status` value (`queued|printing|printed|failed_retryable|
failed_terminal`).
  - `fiscal_documents_by_status` (gauge, labeled `status`) — one time
    series per `fiscal_documents.status` value (`pending|succeeded|
failed_retryable|failed_terminal`).
  - Node.js default process metrics (`collectDefaultMetrics()`), same as
    cloud-api.
- **Freshness model:** the domain gauges are recomputed from SQLite on
  every scrape (`MetricsService.refresh()`, called from `getMetricsText()`)
  rather than kept warm by a background poller — Prometheus already polls
  this endpoint on its own interval, so a second internal poll loop would
  just be redundant work between scrapes.
- The `outbox_pending_count`/`outbox_oldest_pending_age_seconds` gauges and
  the existing `GET /api/outbox/status` JSON endpoint both read from the
  same `getOutboxStatus()` helper
  (`apps/site-gateway/src/components/outbox-status.ts`), so the two can
  never drift out of sync with each other.
- No auth/network restriction is layered on `GET /metrics` at the
  application level (matching how cloud-api's `/api/v1/metrics` is
  unauthenticated at the app layer too) — if a location's gateway is
  reachable from more than its own trusted LAN, put it behind the same
  kind of reverse-proxy/firewall restriction described for cloud-api in §2
  below.
- Tested in `apps/site-gateway/src/components/metrics.service.test.ts`
  (gauge query-logic correctness against a real in-memory SQLite DB, same
  `makeDb()` convention as `print-queue.test.ts`) and
  `apps/site-gateway/src/api/metrics-routes.test.ts` (the route returns
  valid Prometheus text-exposition output).

---

## 2. TLS termination

Per `docs/architecture/deployment-topology.md` §2.1 ("TLS terminacija na
load balancer"), TLS is terminated in front of cloud-api, which itself
speaks plain HTTP inside the private network. This runbook recommends
**Caddy** for the reverse proxy because it gets automatic Let's Encrypt
certificate issuance/renewal with no extra moving parts — useful given the
provider-neutral requirement (no assumption about a specific cloud LB
product).

Example `Caddyfile`:

```caddyfile
api.yourdomain.tld {
        encode gzip

        reverse_proxy cloud-api:3000 {
                header_up Host {host}
                header_up X-Real-IP {remote}
                header_up X-Forwarded-For {remote}
                header_up X-Forwarded-Proto {scheme}
        }

        # Liveness/readiness probes should not be exposed publicly if the
        # LB/orchestrator can reach cloud-api directly on the private
        # network instead; if they must be public, keep them un-cached.
        handle /api/v1/health/* {
                reverse_proxy cloud-api:3000
        }

        # /api/v1/metrics (Prometheus scrape target, see §1.2) is
        # @SkipAuth()/@SkipTenancy() the same way health is, on the same
        # port/prefix by design — it must NOT be reachable from the public
        # internet. Block it here and scrape from inside the private
        # network (e.g. Prometheus reaching cloud-api:3000 directly,
        # bypassing this public vhost entirely) instead.
        handle /api/v1/metrics {
                respond 404
        }
}
```

Caddy auto-provisions and renews the certificate for `api.yourdomain.tld`
via Let's Encrypt's HTTP-01/TLS-ALPN-01 challenge as long as DNS points at
the host and ports 80/443 are reachable from the internet. If an nginx
reverse proxy is preferred instead, the equivalent is:

```nginx
server {
    listen 443 ssl http2;
    server_name api.yourdomain.tld;

    ssl_certificate     /etc/letsencrypt/live/api.yourdomain.tld/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/api.yourdomain.tld/privkey.pem;

    # Same reasoning as the Caddy example above: /metrics is not for the
    # public internet, scrape it from inside the private network instead.
    location = /api/v1/metrics {
        return 404;
    }

    location / {
        proxy_pass http://cloud-api:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
server {
    listen 80;
    server_name api.yourdomain.tld;
    return 301 https://$host$request_uri;
}
```

(with certbot or similar managing the certificate lifecycle for the nginx
case — Caddy handles this natively, which is why it's the recommendation.)

The Site Gateway outbound connection to cloud-api (§3.3/§5.3 of
`deployment-topology.md`) goes through this same TLS-terminated public
endpoint — Site Gateway is a client of the public HTTPS API, not something
that connects to an internal address.

---

## 3. NEXT*PUBLIC* / VITE\_ build-time URLs — production values

Same reasoning as the local Compose stack
(`infrastructure/docker/docker-compose.yml` comments), but pointed at the
real public origin instead of `localhost`:

| App               | Var                                 | Production value                                                                                                                                                                                             |
| ----------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| admin-web         | `NEXT_PUBLIC_API_URL`               | `https://api.yourdomain.tld/api/v1`                                                                                                                                                                          |
| central-admin-web | `NEXT_PUBLIC_API_URL`               | `https://api.yourdomain.tld/api/v1/central`                                                                                                                                                                  |
| pos-web           | `VITE_API_BASE_URL`                 | `https://api.yourdomain.tld/api/v1`                                                                                                                                                                          |
| pos-web           | `VITE_GATEWAY_BASE_URL`             | **Not** the cloud origin — this is the Site Gateway's LAN address at each restaurant (e.g. `http://192.168.x.x:3100` or a `.local` mDNS name), set per-deployment, not baked into a shared production image. |
| kds-web           | `VITE_API_BASE_URL` / `VITE_WS_URL` | `https://api.yourdomain.tld/api/v1` / `wss://api.yourdomain.tld/ws/kds`                                                                                                                                      |

These are **build-time** values — a change requires rebuilding and
redeploying the frontend image, not just restarting a container or
changing a runtime env var. Plan CI/CD accordingly: the frontend build
step needs the target environment's public API origin available before
`next build` / `vite build` runs.

---

## 4. Pre-flight checklist — what's real vs. what's a gap

### Built and covered by tests this session

- **JWT auth** — tenant-facing (`apps/cloud-api/src/modules/auth`) and
  separately-keyed central-admin auth
  (`apps/cloud-api/src/modules/central-auth`), each with its own secret
  and TTL.
- **RBAC** — enforced via guards, with an e2e spec
  (`apps/cloud-api/src/common/guards/rbac-enforcement.e2e-spec.ts`).
- **Subscription / module entitlement guards** — Ed25519-signed
  entitlement tokens (`apps/cloud-api/src/modules/subscription`),
  verifiable offline by Site Gateway.
- **Idempotency** — a dedicated interceptor/service with its own e2e spec
  (`apps/cloud-api/src/common/idempotency`), used across mutation
  endpoints including payments.
- **Health endpoints** — `GET /api/v1/health/live`,
  `/api/v1/health/ready` (includes a live DB `SELECT 1` check),
  `/api/v1/health/build-info`
  (`apps/cloud-api/src/modules/health/health.controller.ts`) — matches the
  `/live`, `/ready`, `/build-info` convention required by
  `deployment-topology.md` §8.
- **CI migration validation** — the `migrations` job in
  `.github/workflows/ci.yml` runs `pnpm --filter @pos/cloud-api db:migrate`
  against a fresh `postgres:16-alpine` service container on every PR, so
  migration history is proven forward-compatible before merge (see §5).
- **Observability — Prometheus metrics, real (not a stub)** —
  `GET /api/v1/health/live` sibling `GET /api/v1/metrics`
  (`apps/cloud-api/src/modules/metrics/`) returns real `prom-client`
  text-exposition output, tested in `metrics.service.spec.ts`/
  `metrics.controller.spec.ts`/`metrics.middleware.spec.ts`. See §1.2.
- **Observability — OpenTelemetry tracing, opt-in via env var** —
  `apps/cloud-api/src/tracing.ts`, no-op-when-unconfigured behavior tested
  in `tracing.spec.ts`. Real OTLP export to a live collector has **not**
  been verified in this environment (none available) — see §1.2.
- **Observability — Site Gateway `GET /metrics`, real (not a stub)** —
  `apps/site-gateway/src/components/metrics.service.ts` returns real
  `prom-client` text-exposition output covering sync lag, print queue
  status, and fiscal provider status (`deployment-topology.md` §8), tested
  in `metrics.service.test.ts`/`metrics-routes.test.ts`. This is a
  per-gateway local scrape target, not part of the cloud fleet's
  `/api/v1/metrics` — see §1.3.

### Explicit, documented gaps — do not overclaim these

- **Fiscalization is NOT production-certified.**
  `docs/superpowers/specs/2026-08-17-fiscalization-design.md` states this
  directly: "No real PFR/ESIR device, tax certificate, or `RS...` TIN is
  available in this environment." The `HttpFiscalizationProvider` design
  targets the _documented shape_ of the Serbian eFiskalizacija PFR API
  (verified against public integrator docs) but **has never been run
  against a real Poreska uprava sandbox or a real L-PFR/V-PFR device**.
  Going live legally requires a certified L-PFR/V-PFR product, business
  fiscalization registration, and a real API key issued to that specific
  device. Do not enable `FISCAL_PROVIDER=http` in any real restaurant
  deployment until that hardware/registration/testing chain exists — the
  default `MockFiscalizationProvider` is deterministic and dev-only by
  design.
- **No real payment provider integration.**
  `apps/cloud-api/src/modules/payments/payment.service.ts` records payment
  methods and captures against orders in the database (cash/card as
  internal bookkeeping), but there is no Stripe/PSP/card-terminal
  integration wired in. Anything calling itself a "card payment" today is
  a manual/recorded capture, not a live authorization against a real
  processor.
- **`@pos/money` — resolved this session, no longer a gap.** It
  previously failed Rollup/Vite production bundling (CJS named-export
  interop issue); fixed by emitting real ESM (`"type": "module"` +
  explicit `.js` import extensions under `NodeNext`). `apps/pos-web`
  now imports it directly instead of a local workaround. Verified with
  a real `pnpm --filter @pos/pos-web build` (production `vite build`,
  not just typecheck) — succeeds cleanly.
- **S3 / object storage — resolved this session, no longer a gap.**
  `apps/cloud-api/src/config/config.schema.ts` now has an optional
  `objectStorage` section (`OBJECT_STORAGE_*` env vars, see §1 above), and
  `apps/cloud-api/src/modules/storage/object-storage.service.ts` provides
  real `uploadObject`/`getSignedDownloadUrl`/`deleteObject` methods against
  it via `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` (works
  against any S3-compatible endpoint, not just AWS). First real consumer:
  `POST /tenants/:id/branding/logo`
  (`apps/cloud-api/src/modules/tenant/tenant.controller.ts`) uploads a
  multipart logo file and stores the resulting object key/URL on the
  tenant's `branding` jsonb column. Not yet wired to anything beyond tenant
  branding — receipt/document exports mentioned in
  `docs/architecture/system-context.md` still need their own consumer code
  when that feature is built, but the storage layer itself is real and
  unit-tested (`object-storage.service.spec.ts`).
- **No load/security-hardening review performed here.** Rate limiting,
  brute-force protection, and the LAN-isolation requirements in
  `deployment-topology.md` §5 are architectural requirements, not things
  verified as implemented in this session — check current state
  separately before production traffic.
- **No actual `docker build`/`docker compose up` has been run.** No
  Docker daemon is available in this environment. Several individual
  pieces the Dockerfiles depend on WERE independently verified without
  Docker: `docker-compose.yml`'s YAML parses correctly; a real
  `pnpm --filter <pkg> --prod deploy /out` produces exactly the
  `/out/{dist,node_modules,package.json}` layout the cloud-api/
  cloud-worker/site-gateway Dockerfiles assume; admin-web and
  central-admin-web's Next builds compile and generate all pages
  successfully under `output: 'standalone'` (only failing at a
  confirmed Windows-host-only symlink step, irrelevant inside a Linux
  container); pos-web/kds-web's real Vite builds emit `assets/` exactly
  as `nginx-spa.conf` assumes. What remains genuinely unverified is the
  full container build + orchestration itself — run `docker compose
config` and a real `docker compose up` in an environment with Docker
  before treating this as deploy-ready.
- **Release engineering (Phase 8 gap) — resolved this session, with the
  same "structurally reviewed, not live-executed" honesty caveat as
  everything else in this list.** `.github/workflows/release.yml` (new)
  builds `cloud-api`/`site-gateway`/`cloud-worker` images from the real
  Dockerfiles above on annotated release tags (`vX.Y.Z`), pushes to GHCR,
  signs every image keylessly with cosign (GitHub Actions OIDC, no key
  material to manage), and generates a real SBOM two ways (buildx's native
  `sbom: true` attestation, plus a standalone syft SPDX file attached to
  the GitHub Release). Its `verify-tag` job refuses to release a commit
  that isn't reachable from `master`, i.e. that skipped `ci.yml`'s
  `ci-gate`. YAML-validated to parse correctly (`js-yaml`); action
  versions/refs and image/Dockerfile paths were checked against this
  repo's real files. **Never run** — no GitHub Actions runner, GHCR
  credential, or Docker daemon exists in this sandbox, so the actual
  build/push/sign/attest sequence is unverified beyond structural review.
  `docs/runbooks/staged-rollout-canary.md` (new) is the companion
  human-decision runbook for what to do with a released image: canary-
  tenant traffic-split for cloud-api/cloud-worker (via a header-matching
  Caddyfile block added to §2's base config) and canary-location deploy
  order for site-gateway (using the existing per-location deployment model
  and the real `/metrics`/`/central/devices` endpoints from §1.2/§1.3).
  That runbook is explicit about what infrastructure it still needs
  provisioned (a second cloud-api pool) before it can be exercised for
  real — see its §1.6/§2.4.

---

## 5. Migration on deploy

Migrations are managed with `drizzle-kit` against
`apps/cloud-api/drizzle.config.ts` (schema at
`apps/cloud-api/src/database/schema/index.ts`, migrations output to
`apps/cloud-api/src/database/migrations`). The relevant scripts (from
`apps/cloud-api/package.json`):

```bash
pnpm --filter @pos/cloud-api db:generate   # generate a new migration from schema changes
pnpm --filter @pos/cloud-api db:migrate    # apply pending migrations
pnpm --filter @pos/cloud-api db:push       # push schema directly (dev convenience, not for prod)
pnpm --filter @pos/cloud-api db:studio     # drizzle-kit studio UI
pnpm --filter @pos/cloud-api db:seed       # seed data (see src/database/seed.ts)
```

CI already validates this: the `migrations` job in
`.github/workflows/ci.yml` spins up a fresh `postgres:16-alpine` service
container (`POSTGRES_USER=postgres`, `POSTGRES_PASSWORD=postgres`,
`POSTGRES_DB=ugostiteljski_pos` — the same convention used throughout this
runbook and the Compose stack) and runs
`pnpm --filter @pos/cloud-api db:migrate` against it before any release
candidate is considered mergeable.

**Deploy-time procedure:**

1. Build the release image (`infrastructure/docker/Dockerfile.cloud-api`).
2. Before routing traffic to the new version, run
   `pnpm --filter @pos/cloud-api db:migrate` with `DATABASE_URL` pointed at
   the production database — either as a one-off job/task in whatever
   container runtime is chosen, or as an init container/pre-deploy step.
   Do this from a single controlled run, not from every replica's startup,
   to avoid concurrent migration races.
3. Only after migration succeeds, roll cloud-api and cloud-worker replicas
   to the new image (rolling update, since cloud-api is a "replicable"
   modular monolith per `deployment-topology.md` §2.2).
4. Keep migrations backward-compatible with the currently-running previous
   version during a rolling deploy (additive changes; avoid dropping
   columns/tables in the same deploy that also removes the code that reads
   them) — standard expand/contract discipline. This is a process
   recommendation; there is no automated enforcement of it yet.

---

## 6. Backup i Disaster Recovery

Closes `docs/architecture/deployment-topology.md` §7. Two independent
mechanisms, one per tier — do not conflate them:

### 6.1 Cloud (Postgres)

- `infrastructure/backup/backup-postgres.sh` — `pg_dump -Fc` (compressed,
  parallel-restorable), gpg-encrypted by default, uploaded to S3-compatible
  object storage, with both local and remote lifecycle retention
  (`BACKUP_RETENTION_DAYS`, default 30). Run on a schedule (cron/systemd
  timer/CI scheduled job) — this script does not schedule itself.
- Reuses the **same** `OBJECT_STORAGE_*` env vars as
  `apps/cloud-api/src/modules/storage/object-storage.service.ts` (see §1
  above and `infrastructure/docker/.env.example`), so one set of object
  storage credentials serves both tenant asset storage and DB backups. The
  encryption credential (`GPG_RECIPIENT` or `GPG_PASSPHRASE_FILE`) is
  deliberately a **separate** credential from `OBJECT_STORAGE_*` — object
  storage access and backup-decryption access are different privilege
  levels (whoever can read the bucket should not automatically be able to
  decrypt every backup in it), so they are provisioned and rotated
  independently. See the script's own header comment for the full
  rationale (why `pg_dump -Fc`, why `gpg`, why the `aws` CLI).
- `infrastructure/backup/restore-postgres.sh` — inverse operation.
  **Refuses to run without `--confirm-target=<db-name>` matching the real
  target database name** — this is intentional friction against the
  single most dangerous failure mode (a copy-pasted restore command
  pointed at production). See the script's header comment.
- `docs/runbooks/backup-restore-drill.md` — the periodic restore test
  required by `deployment-topology.md` §7.1. **Weekly** cadence (see that
  document's §2 for the full rationale) — restores the latest backup into
  a throwaway Postgres instance and runs sanity queries (row counts,
  migration state, referential integrity) before trusting any backup.
- Point-in-time recovery and native object-storage backup (tenant
  logos/images) are explicitly **not** owned by this script — they depend
  on whichever managed Postgres/S3-compatible provider is locked in by
  ADR-0014 and that provider's own PITR / bucket versioning features. See
  the header comments in `backup-postgres.sh` and
  `docs/runbooks/backup-restore-drill.md` §6 for the full scope
  boundary.

| Variable                | Purpose                                                                               | Notes                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `BACKUP_DIR`            | Local staging directory for dumps before upload                                       | Defaults to `/tmp/pos-postgres-backups`; only needs disk space for one dump at a time.                                                 |
| `BACKUP_RETENTION_DAYS` | Lifecycle retention window (local + remote)                                           | Default 30. Can be complemented by the object storage provider's own native bucket lifecycle rule where supported — see script header. |
| `BACKUP_S3_PREFIX`      | Object key prefix under `OBJECT_STORAGE_BUCKET`                                       | Default `postgres-backups/`.                                                                                                           |
| `GPG_RECIPIENT`         | Asymmetric encryption recipient (public key already in the backup host's gpg keyring) | Recommended for automated jobs — no decryption secret needs to live on the backup host itself.                                         |
| `GPG_PASSPHRASE_FILE`   | Symmetric encryption passphrase file, alternative to `GPG_RECIPIENT`                  | Simpler for small setups; the passphrase file must be provisioned securely (e.g. a secrets mount), never committed.                    |

### 6.2 Local (Site Gateway)

- `apps/site-gateway/src/components/snapshot-worker.ts` — periodic
  point-in-time copy of the Gateway's local SQLite database via
  better-sqlite3's `db.backup()` (SQLite's Online Backup API — safe
  against a live WAL-mode database; deliberately **not** a raw file copy,
  see the worker's header comment for why that would be unsafe). Wired
  into the Gateway's lifecycle in `apps/site-gateway/src/main.ts`
  alongside `outboxWorker`/`printQueue`/`fiscalService`.
- Configuration: `SNAPSHOT_DIR` (recommend a different disk/volume than
  the live DB — not enforced by the worker, an operator deployment
  choice), `SNAPSHOT_INTERVAL_MS` (default 6h), `SNAPSHOT_RETENTION_COUNT`
  (default 14, oldest pruned first). See
  `apps/site-gateway/.env.example`.
- `docs/runbooks/local-recovery-procedure.md` — what is and is not
  automatically recoverable if a Gateway's disk fails. **Read this before
  promising a restaurant owner their data is "backed up"** — already-synced
  data is safe (it's in Postgres), but any outbox rows not yet delivered to
  the cloud at the moment of a disk failure are only as recoverable as the
  most recent local snapshot, and can be genuinely lost if both the live
  disk and the snapshot volume are lost together (e.g. `SNAPSHOT_DIR` left
  at its same-disk default). That document is intentionally not reassuring
  where the honest answer is "not automatically recoverable."

---

## 7. References

- `docs/architecture/deployment-topology.md` — cloud/Site Gateway/POS/KDS
  topology, environments, backup/DR, observability requirements.
- `infrastructure/backup/backup-postgres.sh` / `restore-postgres.sh` —
  cloud DB backup/restore scripts referenced in §6.1.
- `docs/runbooks/backup-restore-drill.md` /
  `docs/runbooks/local-recovery-procedure.md` — backup/DR runbooks
  referenced in §6.
- `docs/runbooks/incident-cloud-api-outage.md` — cloud tier down/degraded:
  detection via the health/metrics endpoints in §1.2 above, what's still
  functional at each restaurant while cloud is down, rollback/restart
  guidance against the Docker image referenced in §5.
- `docs/runbooks/incident-gateway-offline.md` — the inverse incident: one
  restaurant's Site Gateway shows `OFFLINE` in the central fleet view while
  cloud-api itself is healthy. Central/support perspective, using the
  device heartbeat mechanism (`POST /devices/:id/heartbeat`,
  `GET /central/health/summary`, `GET /central/devices`).
- `docs/runbooks/incident-bad-release-rollback.md` — a newly-deployed
  cloud-api version has a real bug: fast detection via the same
  metrics/alerting as §1.2/§1.3, and the honest rollback procedure given
  today's actual deployment mechanism (redeploy the previous image tag —
  no staged-rollout/canary/blue-green exists yet). References this
  document's §5 for migration expand/contract discipline rather than
  duplicating it.
- `infrastructure/load-testing/` — a k6 load test (`pos-critical-path.js`)
  exercising employee PIN login → order create → add item → send to
  kitchen → capture payment against a local, seeded cloud-api instance,
  plus a README covering how the global/per-endpoint rate limits mentioned
  in this document interact with it. Written and reviewed but **not
  executed** in this environment (no live cloud-api/Postgres instance
  available here) — see that directory's README for exactly what was and
  wasn't verified.
- `docs/architecture/system-context.md` — system boundaries.
- `docs/superpowers/specs/2026-08-17-fiscalization-design.md` — honest
  fiscalization status and design.
- `infrastructure/docker/docker-compose.yml` /
  `infrastructure/docker/.env.example` — local dev stack this runbook's
  production guidance is derived from.
- `.github/workflows/ci.yml` — CI stages, including the `migrations` job
  referenced in §5.
- `.github/workflows/release.yml` — tag-gated release pipeline: builds,
  signs (cosign keyless), and SBOMs (syft + buildx attestation) the
  cloud-api/site-gateway/cloud-worker images. See §4's release engineering
  entry above for what is and is not verified.
- `docs/runbooks/staged-rollout-canary.md` — canary-tenant rollout for
  cloud-api/cloud-worker and canary-location rollout for site-gateway; the
  procedure `docs/runbooks/incident-bad-release-rollback.md` now points to
  as the preferred path once its infrastructure prerequisites exist.
