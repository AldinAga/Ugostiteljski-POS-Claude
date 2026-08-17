# Production Deployment Runbook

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

| Variable | Purpose | Notes |
|---|---|---|
| `JWT_SECRET` | Signs tenant-facing (POS/admin-web) access tokens | Generate with `openssl rand -base64 48`. Rotating it invalidates all live sessions. |
| `CENTRAL_JWT_SECRET` | Signs central-admin (operator console) tokens | Must be a **different** value from `JWT_SECRET` — deliberately separate token spaces so a leaked tenant token can never be replayed as a central-admin token. |
| `ENTITLEMENT_PRIVATE_KEY` / `ENTITLEMENT_KEY_ID` | Ed25519 keypair cloud-api uses to sign subscription/module entitlement tokens that Site Gateway and other verifiers check offline | See §1.1 below — this needs a real generation + storage + rotation plan, not the dev keypair. |
| `DATABASE_URL` | Postgres connection string (`postgresql://user:pass@host:5432/db`) | Point at the managed Postgres instance. `apps/cloud-api/drizzle.config.ts` and CI both use `ugostiteljski_pos` as the DB name convention — keep that consistent unless there's a reason not to. |
| `REDIS_URL` | Redis connection string for BullMQ queues / cache | Managed Redis. Not source-of-truth — safe to lose and rebuild queue state, per `deployment-topology.md` §2.3. |
| `PUBLIC_BASE_URL` | Public HTTPS origin cloud-api reports about itself | Used in generated links; should match the TLS-terminated public hostname (§2). |
| `OBJECT_STORAGE_ENDPOINT` / `OBJECT_STORAGE_REGION` / `OBJECT_STORAGE_BUCKET` / `OBJECT_STORAGE_ACCESS_KEY_ID` / `OBJECT_STORAGE_SECRET_ACCESS_KEY` / `OBJECT_STORAGE_FORCE_PATH_STYLE` | S3-compatible object storage credentials, referenced in `docs/architecture/deployment-topology.md` §2.1 as a required cloud dependency (tenant branding/logo assets today; receipt/document exports later) | **Resolved this session** — wired into `apps/cloud-api/src/config/config.schema.ts` (`objectStorage` section) and consumed by `apps/cloud-api/src/modules/storage/object-storage.service.ts` via `@aws-sdk/client-s3`. The section is optional as a whole (cloud-api still boots without it, matching the `redis.enabled` pattern), but **all six vars are required together** the moment any one of them is set — leaving one out fails config validation at boot rather than silently half-working. Works against any S3-compatible endpoint (AWS S3, MinIO, Backblaze B2, DigitalOcean Spaces, Cloudflare R2); set `OBJECT_STORAGE_FORCE_PATH_STYLE=true` for MinIO and most non-AWS providers. Production must set real values before `POST /tenants/:id/branding/logo` (the first real consumer) will work — without them that endpoint returns `503 Service Unavailable` instead of crashing at startup. |
| `NEXT_PUBLIC_API_URL` (admin-web, central-admin-web) | Browser-facing cloud API base URL, baked in at **build time** | Must be the public HTTPS origin (e.g. `https://api.yourdomain.tld/api/v1`), never a Docker-internal hostname — see §2 and §3. |
| `VITE_API_BASE_URL` (pos-web, kds-web) | Same as above, Vite's build-time equivalent | pos-web additionally needs `VITE_GATEWAY_BASE_URL`, which points at the **local** Site Gateway on the restaurant LAN, not the cloud — do not confuse the two. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP/HTTP collector origin (e.g. `https://otel-collector.internal:4318`) for OpenTelemetry trace export | **Optional.** Unset in dev/CI is a deliberate, clean no-op — see §1.2 below. Not a secret by itself, but the collector endpoint is usually internal-network-only. |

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
4. Assign a real `ENTITLEMENT_KEY_ID` (not `dev-key-1`) and document a
   rotation procedure: issue a new keypair under a new key ID, have
   cloud-api sign new entitlement tokens with it while still accepting
   verification against the previous key ID until all outstanding
   tokens/verifiers have rolled over, then retire the old key ID.
5. This rotation procedure is **not implemented or tested yet** — it is a
   design requirement, not a shipped feature. Track it before relying on
   entitlement enforcement in a real multi-tenant production environment.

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
  only catch modules `require()`d *after* the hook is installed. `src/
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

## 3. NEXT_PUBLIC_ / VITE_ build-time URLs — production values

Same reasoning as the local Compose stack
(`infrastructure/docker/docker-compose.yml` comments), but pointed at the
real public origin instead of `localhost`:

| App | Var | Production value |
|---|---|---|
| admin-web | `NEXT_PUBLIC_API_URL` | `https://api.yourdomain.tld/api/v1` |
| central-admin-web | `NEXT_PUBLIC_API_URL` | `https://api.yourdomain.tld/api/v1/central` |
| pos-web | `VITE_API_BASE_URL` | `https://api.yourdomain.tld/api/v1` |
| pos-web | `VITE_GATEWAY_BASE_URL` | **Not** the cloud origin — this is the Site Gateway's LAN address at each restaurant (e.g. `http://192.168.x.x:3100` or a `.local` mDNS name), set per-deployment, not baked into a shared production image. |
| kds-web | `VITE_API_BASE_URL` / `VITE_WS_URL` | `https://api.yourdomain.tld/api/v1` / `wss://api.yourdomain.tld/ws/kds` |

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

### Explicit, documented gaps — do not overclaim these

- **Fiscalization is NOT production-certified.**
  `docs/superpowers/specs/2026-08-17-fiscalization-design.md` states this
  directly: "No real PFR/ESIR device, tax certificate, or `RS...` TIN is
  available in this environment." The `HttpFiscalizationProvider` design
  targets the *documented shape* of the Serbian eFiskalizacija PFR API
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

## 6. References

- `docs/architecture/deployment-topology.md` — cloud/Site Gateway/POS/KDS
  topology, environments, backup/DR, observability requirements.
- `docs/architecture/system-context.md` — system boundaries.
- `docs/superpowers/specs/2026-08-17-fiscalization-design.md` — honest
  fiscalization status and design.
- `infrastructure/docker/docker-compose.yml` /
  `infrastructure/docker/.env.example` — local dev stack this runbook's
  production guidance is derived from.
- `.github/workflows/ci.yml` — CI stages, including the `migrations` job
  referenced in §5.
