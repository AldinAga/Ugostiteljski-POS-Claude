#!/bin/sh
# Builds the staging artefacts INSIDE pos-builder-claude (never on the NAS host,
# never in a throwaway container) and lays out the three image build contexts
# under /ci/pos/stage/. Called by remote-deploy.sh via `docker exec`:
#
#   build.sh backend      install, build cloud-api/cloud-worker/site-gateway,
#                         `pnpm deploy` each into stage/api, plus the gateway's own
#                         pos-web/kds-web bundles (/kasa/, /kuhinja/). Needs NAS_HOST.
#   build.sh frontends    build admin-web (stage/next) and
#                         pos-web, kds-web, guest-web, owner-mobile web export
#                         (stage/spa). Needs NAS_HOST, TENANT_ID, LOCATION_ID.
#
# Why build here and not in Dockerfiles: Synology's Container Manager mails
# "stopped unexpectedly" for every container that exits, and the legacy builder
# (the NAS has no buildx) runs every Dockerfile RUN step in a temporary
# container. The Dockerfiles in this directory therefore only COPY what this
# script produced. The builder is node:20-bookworm, the same glibc as the
# node:20-bookworm-slim runtime image, so native addons (argon2,
# better-sqlite3) compiled here load there.
set -eu

PHASE="${1:?usage: build.sh backend|frontends}"
SRC=/ci/pos/src
STAGE=/ci/pos/stage

# Without root, corepack cannot install pnpm into /usr/local/bin (see the Admin
# Panel's deploy.sh); packageManager pins pnpm@9.6.0.
mkdir -p /tmp/bin
corepack enable --install-directory /tmp/bin
export PATH="/tmp/bin:$PATH"
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
# The root `prepare` script runs `husky install`; the archive has no .git.
export HUSKY=0
export CI=1
export NEXT_TELEMETRY_DISABLED=1

cd "$SRC"

# pnpm 9.6's deploy mis-resolves a target that is a sibling of the workspace:
# deploying to /ci/pos/stage/... from /ci/pos/src died with
# "EACCES: mkdir '/stage'" (it re-based "../stage" on /). A target under /tmp
# works, so deploy there and copy the result — pnpm's symlinks are relative,
# so the copied tree stays intact.
pnpm_deploy() {
  pkg="$1"
  name="$2"
  rm -rf "/tmp/pos-deploy/$name"
  mkdir -p /tmp/pos-deploy
  pnpm --filter "$pkg" --prod deploy "/tmp/pos-deploy/$name"
  cp -a "/tmp/pos-deploy/$name" "$STAGE/api/app/$name"
  rm -rf "/tmp/pos-deploy/$name"
}

backend() {
  # The whole workspace in one install: the frontends phase reuses it, and the
  # shared store (/ci/pnpm-store) makes repeat deploys mostly hard links.
  pnpm install --frozen-lockfile

  pnpm --filter "@ugostiteljski-pos/cloud-api..." \
    --filter "@pos/cloud-worker..." \
    --filter "@ugostiteljski-pos/site-gateway..." run build

  rm -rf "$STAGE/api"
  # runtime/ becomes /var/lib/pos in the image, owned by the `node` user, so the
  # named volumes mounted on its subdirectories inherit a writable owner.
  mkdir -p "$STAGE/api/runtime/data" "$STAGE/api/runtime/uploads" "$STAGE/api/app"

  # `pnpm deploy` resolves workspace:* into real files and re-runs native
  # install scripts for the target, exactly as infrastructure/docker/Dockerfile.*
  # does in its build stage.
  pnpm_deploy @ugostiteljski-pos/cloud-api cloud-api
  cp -r apps/cloud-api/src/database/migrations "$STAGE/api/app/cloud-api/migrations"
  cp infrastructure/docker/migrate.js "$STAGE/api/app/cloud-api/migrate.js"

  pnpm_deploy @pos/cloud-worker cloud-worker

  pnpm_deploy @ugostiteljski-pos/site-gateway site-gateway
  # tsc does not copy non-TS assets; runMigrations() reads schema.sql next to
  # dist/database/migrate.js at boot.
  cp apps/site-gateway/src/database/schema.sql "$STAGE/api/app/site-gateway/dist/database/schema.sql"
  # Copy the font assets explicitly so deploy's package-file filter cannot drop them.
  mkdir -p "$STAGE/api/app/site-gateway/dist/assets/fonts"
  cp -a "apps/site-gateway/src/assets/fonts/." "$STAGE/api/app/site-gateway/dist/assets/fonts/"

  # The till and the kitchen screen as the gateway serves them at /kasa/ and /kuhinja/
  # (infrastructure/docker/Dockerfile.site-gateway does the same). VITE_SERVED_BY_GATEWAY=1 sets
  # the base path and sends every cloud call through the gateway proxy; VITE_START_PAGE_URL is
  # the cloud start page a paired device hands its gateway address to. Built here, in the backend
  # phase, because these bundles go into pos-api-claude with the gateway; they need no seeded ids.
  # The frontends phase rebuilds the same two apps for 18081/18082 afterwards, so copy now.
  : "${NAS_HOST:?NAS_HOST must be set}"
  env VITE_SERVED_BY_GATEWAY=1 \
    VITE_START_PAGE_URL="http://$NAS_HOST:13001/uredjaj" \
    VITE_GUEST_WEB_URL="http://$NAS_HOST:13005" \
    pnpm --filter "@pos/pos-web..." --filter "@pos/kds-web..." run build
  mkdir -p "$STAGE/api/app/site-gateway/web"
  cp -a apps/pos-web/dist "$STAGE/api/app/site-gateway/web/pos"
  cp -a apps/kds-web/dist "$STAGE/api/app/site-gateway/web/kds"
  # A gateway build carries the start page URL and the /kasa/ base; fail the deploy here rather
  # than ship a bundle that silently has neither.
  grep -q '/kasa/' "$STAGE/api/app/site-gateway/web/pos/index.html"
  grep -q '/kuhinja/' "$STAGE/api/app/site-gateway/web/kds/index.html"
  grep -rqF "http://$NAS_HOST:13001/uredjaj" "$STAGE/api/app/site-gateway/web/pos/assets"
  grep -rqF "http://$NAS_HOST:13001/uredjaj" "$STAGE/api/app/site-gateway/web/kds/assets"
}

# Next standalone output mirrors the monorepo layout (server.js ends up under
# apps/<app>/), and .next/static + public/ are not part of the trace. Each app
# keeps its own root because both standalone trees carry a root node_modules.
stage_next() {
  app="$1"
  dest="$STAGE/next/app/$app"
  mkdir -p "$dest"
  cp -a "apps/$app/.next/standalone/." "$dest/"
  mkdir -p "$dest/apps/$app/.next"
  cp -a "apps/$app/.next/static" "$dest/apps/$app/.next/static"
  mkdir -p "$dest/apps/$app/public"
  if [ -d "apps/$app/public" ]; then cp -a "apps/$app/public/." "$dest/apps/$app/public/"; fi
}

# One nginx image serves all four SPAs. Each gets its own copy of the shared
# nginx-spa.conf with its own document root; the proxy identity stays a
# ${PROXY_IDENTITY} placeholder that the stock nginx entrypoint fills from the
# container's environment at start (empty for guest-web and owner-mobile-web,
# which blanks the header exactly as their original Dockerfiles do).
stage_spa() {
  app="$1"
  dist="$2"
  conf="${3:-infrastructure/docker/nginx-spa.conf}"
  mkdir -p "$STAGE/spa/html/$app" "$STAGE/spa/templates/$app"
  cp -a "$dist/." "$STAGE/spa/html/$app/"
  sed "s#root /usr/share/nginx/html;#root /usr/share/nginx/$app;#" \
    "$conf" > "$STAGE/spa/templates/$app/default.conf.template"
  grep -q "root /usr/share/nginx/$app;" "$STAGE/spa/templates/$app/default.conf.template"
}

frontends() {
  : "${NAS_HOST:?NAS_HOST must be set}"
  : "${TENANT_ID:?TENANT_ID must be set (seeded demo tenant)}"
  : "${LOCATION_ID:?LOCATION_ID must be set (seeded demo location)}"
  api="http://$NAS_HOST:13000/api/v1"

  rm -rf "$STAGE/next" "$STAGE/spa"
  mkdir -p "$STAGE/next/runtime"

  # Values mirror infrastructure/docker/Dockerfile.admin-web's ARG defaults.
  # CLOUD_API_INTERNAL_URL is frozen into routes-manifest.json by `next build`.
  env NEXT_PUBLIC_API_URL="$api" \
    CLOUD_API_INTERNAL_URL=http://cloud-api:3000 \
    NEXT_PUBLIC_APP_NAME="Ugostiteljski POS - Admin" \
    NEXT_PUBLIC_AUTH_PROVIDER=local \
    NEXT_PUBLIC_ENABLE_ANALYTICS=false \
    NEXT_PUBLIC_ENABLE_MULTI_TENANT=true \
    pnpm --filter "@pos/admin-web..." run build
  stage_next admin-web

  env VITE_API_BASE_URL="$api" \
    VITE_GATEWAY_BASE_URL="http://$NAS_HOST:13100" \
    VITE_WS_AUTH_MODE=message \
    VITE_DEFAULT_TENANT_ID="$TENANT_ID" \
    VITE_GUEST_WEB_URL="http://$NAS_HOST:13005" \
    pnpm --filter "@pos/pos-web..." run build
  stage_spa pos-web apps/pos-web/dist

  env VITE_API_BASE_URL="$api" \
    VITE_WS_URL="ws://$NAS_HOST:13000/ws/kds" \
    VITE_WS_AUTH_MODE=message \
    VITE_KDS_LOCATION_ID="$LOCATION_ID" \
    pnpm --filter "@pos/kds-web..." run build
  stage_spa kds-web apps/kds-web/dist

  pnpm --filter "@pos/guest-web..." run build
  stage_spa guest-web apps/guest-web/dist

  # Same invocation as Dockerfile.owner-mobile-web: the CLI is run with node
  # directly, because through the npm shim a missing dependency shows up as a
  # silent hang at "Starting Metro Bundler".
  rm -rf apps/owner-mobile/dist-web
  (cd apps/owner-mobile && env EXPO_PUBLIC_API_URL=/api/backend EXPO_NO_TELEMETRY=1 \
    node node_modules/expo/bin/cli export --platform web --output-dir dist-web)
  node apps/owner-mobile/scripts/check-web-dist.mjs apps/owner-mobile/dist-web/index.html
  stage_spa owner-mobile-web apps/owner-mobile/dist-web infrastructure/docker/nginx-spa-owner.conf
}

case "$PHASE" in
  backend) backend ;;
  frontends) frontends ;;
  *) echo "unknown phase: $PHASE" >&2; exit 2 ;;
esac
echo "build.sh $PHASE: done"
