# Docker images — Ugostiteljski POS

Per `docs/architecture/deployment-topology.md`: the cloud side (Cloud API,
Cloud Worker) and the browser-served static/PWA apps (POS, KDS, admin,
central admin) are containerized. Site Gateway is an OS service by design
and is intentionally **not** containerized the same way in production — its
Dockerfile exists only so a developer can run a full local chain for
integration testing (see the `full-stack-dev` Compose profile).

## Which Dockerfile is for which service

| Dockerfile                     | Service                                                                                          | Runtime              | Port                                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------------ | -------------------- | ---------------------------------------------------------------------------------------------------- |
| `Dockerfile.cloud-api`         | `apps/cloud-api` — NestJS API                                                                    | Node 20              | 3000                                                                                                 |
| `Dockerfile.cloud-worker`      | `apps/cloud-worker` — BullMQ background job worker                                               | Node 20              | 8081 (health only)                                                                                   |
| `Dockerfile.admin-web`         | `apps/admin-web` — location-level admin (Next.js 14)                                             | Node 20 (standalone) | 3000                                                                                                 |
| `Dockerfile.central-admin-web` | `apps/central-admin-web` — Central Subscription Platform admin (Next.js 14)                      | Node 20 (standalone) | 3000                                                                                                 |
| `Dockerfile.pos-web`           | `apps/pos-web` — POS Touch PWA (Vite SPA)                                                        | nginx:alpine         | 80                                                                                                   |
| `Dockerfile.kds-web`           | `apps/kds-web` — Kitchen Display PWA (Vite SPA)                                                  | nginx:alpine         | 80                                                                                                   |
| `Dockerfile.site-gateway`      | `apps/site-gateway`                                                                              | Node 20              | 3100 — dev/test only, real deployments run it as an OS service at the restaurant, not in a container |
| `nginx-spa.conf`               | shared by `Dockerfile.pos-web` / `Dockerfile.kds-web`                                            | —                    | SPA fallback (routes everything to `index.html`)                                                     |
| `docker-compose.yml`           | wires all of the above into a local "cloud" stack (+ optional `full-stack-dev`/`tools` profiles) | —                    | see `.env.example` in this directory                                                                 |

## Build context: REPO ROOT, always

Every Dockerfile above **must** be built with the repo root as build
context, never the app directory, because every app depends on workspace
packages under `packages/*` that pnpm resolves via `pnpm-workspace.yaml` +
`pnpm-lock.yaml` at the repo root:

```bash
# from the repo root (D:\Claude\Ugostiteljski POS\repo)
docker build -f infrastructure/docker/Dockerfile.cloud-worker -t ugpos/cloud-worker .
docker build -f infrastructure/docker/Dockerfile.pos-web       -t ugpos/pos-web .
docker build -f infrastructure/docker/Dockerfile.kds-web       -t ugpos/kds-web .
docker build -f infrastructure/docker/Dockerfile.admin-web \
  --build-arg NEXT_PUBLIC_API_URL=https://api.example.com/api/v1 \
  -t ugpos/admin-web .
docker build -f infrastructure/docker/Dockerfile.central-admin-web \
  --build-arg NEXT_PUBLIC_API_URL=https://api.example.com/api/v1/central \
  -t ugpos/central-admin-web .
```

Or via Compose, which already sets `context: ../..` (repo root, relative to
this directory) and wires the right `--build-arg`s for every service — see
`docker-compose.yml` and `.env.example` in this directory:

```bash
cp infrastructure/docker/.env.example infrastructure/docker/.env
docker compose -f infrastructure/docker/docker-compose.yml --env-file infrastructure/docker/.env up -d
```

### Why every Dockerfile also has a root `/.dockerignore` AND an explicit `rm -rf`

A root-level `.dockerignore` (`/.dockerignore`, sibling of
`pnpm-workspace.yaml`) strips `node_modules`, `dist`, `.next`, `.turbo`,
coverage, and secrets from what gets sent to the Docker daemon as build
context — `infrastructure/docker/.dockerignore` (the older, pre-existing
one in this directory) only takes effect if the build context is this
directory, which it never is now that every build uses the repo root.

Every Dockerfile's build stage also does `COPY . .` followed by an explicit
`RUN rm -rf node_modules apps/*/node_modules apps/*/dist ...` as
belt-and-braces cleanup, in case the root `.dockerignore` is ever
missing/misconfigured — the already-installed per-app `node_modules`
folders in this repo are huge and Windows-host-specific, and must never end
up baked into (or even transiently present during `pnpm install` inside)
the Linux image.

### Build pattern (all Node-based Dockerfiles: cloud-api, cloud-worker, admin-web, central-admin-web, site-gateway, pos-web, kds-web)

1. **`base`** — `node:20-alpine` + `corepack enable && corepack prepare pnpm@9.6.0`, with `PNPM_HOME`/store-dir configured.
2. **`fetch`** — copies only `pnpm-lock.yaml` and runs `pnpm fetch`, populating pnpm's content-addressable store. This layer is cache-keyed on the lockfile alone, so it survives app source changes.
3. **`build`** — copies the whole repo (`COPY . .`), strips stale host artifacts, runs `pnpm install --offline --frozen-lockfile` (offline because the fetch stage already primed the store), then `pnpm --filter "<pkg>..." run build` (topological: builds the target's workspace-package dependencies first, then the target itself).
   - **cloud-api / cloud-worker / site-gateway**: finish with `pnpm --filter <pkg> --prod deploy /out`, producing a pruned, symlink-free, production-only bundle (`pnpm deploy`: https://pnpm.io/cli/deploy) that the production stage copies wholesale.
   - **admin-web / central-admin-web**: `next build` (with `output: 'standalone'`) directly produces `.next/standalone` + `.next/static`, which already contain a minimal traced `node_modules` — no `pnpm deploy` step needed.
   - **pos-web / kds-web**: `vite build` produces a plain static `dist/` — no `node_modules` at all needed in the production stage.
4. **`production`** — a fresh minimal base (`node:20-alpine` for server processes, `nginx:1.27-alpine` for the two static SPAs) with only the built artifacts copied in, running as a non-root `ugpos` user (server images) or the stock nginx image's own non-root worker user (nginx images — the master process itself must stay root to bind port 80).

## Workspace package dependencies per service

Traced from each `apps/*/package.json` (`workspace:*` entries), including
one level of transitive workspace deps (e.g. `@pos/ui-web` pulls in
`@pos/money`, which pulls in `@pos/contracts`):

- **cloud-worker** (`@pos/cloud-worker`): `@pos/contracts`,
  `@pos/event-contracts` (→ `@pos/contracts`), `@pos/logging`, `@pos/config`
- **pos-web** (`@pos/pos-web`): `@pos/api-client` (→ `@pos/contracts`),
  `@pos/contracts`, `@pos/logging`, `@pos/money` (→ `@pos/contracts`),
  `@pos/ui-web` (→ `@pos/money`)
- **kds-web** (`@pos/kds-web`): none — only third-party deps
  (react, axios, react-router-dom, zustand)
- **admin-web** (`@pos/admin-web`): `@pos/api-client` (→ `@pos/contracts`),
  `@pos/contracts`, `@pos/logging`, `@pos/ui-web` (→ `@pos/money`, so
  `@pos/money` is required transitively even though it's not a direct dep)
- **central-admin-web** (`@pos/central-admin-web`): `@pos/contracts`,
  `@pos/entitlement-contracts`, `@pos/api-client` (→ `@pos/contracts`),
  `@pos/ui-web` (→ `@pos/money`), `@pos/logging`

Because the build stage now does a full `COPY . .` + full
`pnpm install` (rather than copying a hand-picked subset of manifests),
these dependency lists matter for the `pnpm --filter "<pkg>..." run build`
step's topological ordering, not for which files get copied — but they're
the definitive list of what must build successfully before each app can.

## Environment variables per service

### cloud-api (not modified in this change — documented for completeness)

Build-time: none (server-rendered NestJS, no client bundle to inline vars into).

Runtime (see `apps/cloud-api/.env.example`, `apps/cloud-api/src/config/config.schema.ts`, and this directory's `.env.example`):

| Var                                                                       | Purpose                                                                                | Notes                                                                                                                                                        |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DATABASE_URL`                                                            | Postgres connection string                                                             | required                                                                                                                                                     |
| `REDIS_URL`                                                               | Redis connection string                                                                | optional, enables Redis-backed features when set                                                                                                             |
| `APP_ENV`, `LOG_LEVEL`, `PUBLIC_BASE_URL`, `PORT`                         | app/env config                                                                         | `PORT` defaults to 3000                                                                                                                                      |
| `JWT_SECRET`, `JWT_ACCESS_TTL_SECONDS`                                    | tenant-scoped auth token signing                                                       | **must** be set in any real deployment — falls back to an insecure dev default otherwise (see `apps/cloud-api/src/modules/auth/auth.module.ts`)              |
| `CENTRAL_JWT_SECRET`, `CENTRAL_JWT_TTL_SECONDS`                           | Central Admin auth token signing (deliberately a _different_ secret from `JWT_SECRET`) | same "must set in production" caveat (see `apps/cloud-api/src/modules/central-auth/central-auth.module.ts`)                                                  |
| `ENTITLEMENT_PRIVATE_KEY`, `ENTITLEMENT_KEY_ID`, `ENTITLEMENT_KEY_PUBLIC` | Ed25519 entitlement/license signing key material                                       | required for the entitlement/subscription module to sign valid tokens; cloud-worker needs the same private key/key id to produce tokens cloud-api can verify |
| `BUILD_VERSION`, `BUILD_COMMIT`, `BUILD_TIMESTAMP`                        | surfaced on `/api/v1/health/build-info`                                                | optional, informational                                                                                                                                      |

### cloud-worker

Build-time: none.

Runtime (see `apps/cloud-worker/.env.example`):

| Var                                                                                                         | Purpose                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`, `REDIS_DB` (or `REDIS_URL` if wired via `docker-compose.yml`) | BullMQ Redis connection                                                                                                                       |
| `WORKER_CONCURRENCY`, `WORKER_MAX_ATTEMPTS`, `WORKER_BACKOFF_MS`, `WORKER_BACKOFF_MAX_MS`                   | job processing tuning                                                                                                                         |
| `QUEUE_PREFIX`, `DEAD_LETTER_QUEUE_MAX_SIZE`                                                                | queue naming/limits                                                                                                                           |
| `HEALTH_PORT`                                                                                               | health/readiness HTTP server port, default `8081` (`/healthz`, `/readyz`) — must match `EXPOSE`/`HEALTHCHECK` in the Dockerfile if overridden |
| `ENTITLEMENT_PRIVATE_KEY`, `ENTITLEMENT_KEY_ID`                                                             | shared with cloud-api so entitlement recomputation jobs produce verifiable tokens                                                             |
| `LOG_LEVEL`, `LOG_PRETTY`, `NODE_ENV`                                                                       | logging/env                                                                                                                                   |

### admin-web / central-admin-web

**IMPORTANT:** Next.js inlines every `NEXT_PUBLIC_*` variable into the
client JS bundle **at build time** — they are not read from the container
environment at runtime. This means:

- `NEXT_PUBLIC_API_URL` (and the other `NEXT_PUBLIC_*` flags below) must be
  passed as `--build-arg` when running `docker build` (or as Compose
  `build.args`, as `docker-compose.yml` already does), matching the target
  environment (staging vs. production point at different API URLs).
- **A single image cannot serve both staging and production** the way a
  typical "build once, promote everywhere" pipeline would — you must build
  a separate image per environment.
- Also note (see `docker-compose.yml`'s comments): the value must be a
  URL the **browser** can reach, not a Docker-internal service name — the
  bundle runs client-side, so `http://cloud-api:3000` will not resolve
  outside the Docker network.
- Both Dockerfiles declare `ARG`s with the current `.env.example` defaults
  baked in as fallbacks so an un-parameterized `docker build` still
  produces a working (dev-pointing) image.

Runtime-only vars (read from `process.env` inside Next's server, not
inlined into the client bundle) can be passed normally via
`docker run -e` / your orchestrator's secret mechanism:

| App               | Build-time (`--build-arg`, see `.env.example`)                                                                                                                                                               | Runtime-only  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------- |
| admin-web         | `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_APP_NAME`, `NEXT_PUBLIC_AUTH_PROVIDER`, `NEXT_PUBLIC_ENABLE_ANALYTICS`, `NEXT_PUBLIC_ENABLE_MULTI_TENANT`                                                                | `AUTH_SECRET` |
| central-admin-web | `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_APP_NAME`, `NEXT_PUBLIC_USE_MOCK_API`, `NEXT_PUBLIC_AUTH_PROVIDER`, `NEXT_PUBLIC_ENABLE_TENANT_MANAGEMENT`, `NEXT_PUBLIC_ENABLE_ANALYTICS`, `NEXT_PUBLIC_ENABLE_BILLING` | `AUTH_SECRET` |

Both `next.config.js` files were updated to set `output: 'standalone'`
(not previously configured) — required for the minimal
`.next/standalone` + `.next/static` + `public/` Docker pattern used here.

### pos-web / kds-web

Vite inlines every `VITE_*` variable into the static bundle **at build
time**, same caveat as `NEXT_PUBLIC_*` above — one image per environment.
Both Dockerfiles declare full `ARG`/`ENV` sets for every var in their
`.env.example` (`docker-compose.yml` only overrides the two most important
ones per app; the rest fall back to their `.env.example` defaults).

| App     | Build-time vars (see `.env.example`)                                                                                                                                                                                                                                                                                      |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| pos-web | `VITE_API_BASE_URL`, `VITE_API_TIMEOUT`, `VITE_GATEWAY_BASE_URL`, `VITE_GATEWAY_TIMEOUT`, `VITE_DEFAULT_TENANT_ID`, `VITE_DEFAULT_TAX_LABEL`, `VITE_APP_NAME`, `VITE_APP_VERSION`, `VITE_ENABLE_OFFLINE_MODE`, `VITE_ENABLE_DEBUG_MODE`, `VITE_DEFAULT_THEME`, `VITE_BRAND_NAME`                                          |
| kds-web | `VITE_API_BASE_URL`, `VITE_API_TIMEOUT`, `VITE_WS_URL`, `VITE_WS_RECONNECT_INTERVAL`, `VITE_WS_MAX_RECONNECT_ATTEMPTS`, `VITE_AUTH_PROVIDER`, `VITE_AUTH_TOKEN_KEY`, `VITE_KDS_STATION_ID`, `VITE_KDS_LOCATION_ID`, `VITE_KDS_AUTO_REFRESH_INTERVAL`, `VITE_KDS_SOUND_ENABLED`, `VITE_ENABLE_PWA`, `VITE_ENABLE_DEVTOOLS` |

These are pure static SPAs served by nginx at runtime — there is no
runtime-only env var category for them (nginx just serves whatever the
build stage produced; the only nginx-level behavior is the SPA fallback in
`nginx-spa.conf`, which also exposes a `/healthz` endpoint used by each
image's `HEALTHCHECK`).

## Verification status

**None of the Dockerfiles in this directory (including the ones authored
in this change: `Dockerfile.cloud-worker`, `Dockerfile.pos-web`,
`Dockerfile.kds-web`, `Dockerfile.admin-web`, `Dockerfile.central-admin-web`)
have been verified with an actual `docker build` run.** No Docker daemon
was available in the environment these files were authored in. Every
`COPY` source path was checked against the real repo tree with
`Read`/`Glob`, and every workspace-package dependency was traced by
grepping each `package.json` for `workspace:*`, but structural/manual
review is not a substitute for a real build. Before relying on these in
CI/CD or production, run an actual `docker build` (or
`docker compose build`) for each and fix whatever pnpm/Next/Vite
version-specific issues surface — in particular:

- confirm `pnpm deploy`'s exact output layout for `cloud-worker` on pnpm 9.6.0;
- confirm Next's standalone trace picks up the expected `packages/*`
  workspace deps for `admin-web`/`central-admin-web`, and that the
  `apps/<name>/server.js` path assumption holds for this Next/pnpm
  version combination;
- confirm the `nginx-spa.conf` `/assets/` cache-control path matches
  Vite's actual output directory naming for `pos-web`/`kds-web` (Vite's
  default is `assets/`, but this hasn't been checked against each app's
  `vite.config.ts` `build.assetsDir` option).
