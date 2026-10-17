#!/bin/sh
# NAS half of the staging deploy. Runs ON the NAS host as claude-ci, from the
# source tree deploy.sh just unpacked:
#
#   sh /volume1/ci/pos/src/infrastructure/nas/remote-deploy.sh <sha> [nas-host]
#
# Keeping this logic in a file on the NAS (instead of in ssh one-liners) means
# no `$` has to survive two shells: deploy.sh only passes two plain words.
#
# Nothing started here may exit (Container Manager mails "stopped unexpectedly"
# for every stopped container): builds run via `docker exec` in the long-running
# pos-builder-claude (builder-compose.yml), the seed runs via `docker exec` in
# pos-cloud-api-claude, and the only `docker build`s are COPY-only Dockerfiles.
set -eu

SHA="${1:?usage: remote-deploy.sh <sha> [nas-host]}"
NAS_HOST="${2:-192.168.1.199}"
ROOT=/volume1/ci/pos
DOCKER=/usr/local/bin/docker
HERE="$ROOT/src/infrastructure/nas"
ENV_FILE="$ROOT/staging.env"
export NAS_HOST
export BUILD_COMMIT="$SHA"
BUILD_TIMESTAMP="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
export BUILD_TIMESTAMP

compose() { "$DOCKER" compose -f "$HERE/docker-compose.yml" --env-file "$ENV_FILE" "$@"; }
psql_q() { "$DOCKER" exec pos-postgres-claude psql -U postgres -d ugostiteljski_pos -tAc "$1"; }
# Builds run in pos-builder-claude (builder-compose.yml explains why not the
# shared ci-runner-claude: a native compile needs a toolchain it lacks).
runner() {
  "$DOCKER" exec -w /ci/pos/src \
    -e NAS_HOST="$NAS_HOST" -e TENANT_ID="${TENANT_ID:-}" -e LOCATION_ID="${LOCATION_ID:-}" \
    pos-builder-claude "$@"
}
build_image() {
  # DOCKER_BUILDKIT=0: there is no buildx on the NAS; say so instead of relying
  # on the fallback warning.
  DOCKER_BUILDKIT=0 "$DOCKER" build -q -f "$HERE/$1" -t "$2:staging" -t "$2:$SHA" "$3"
}

# Started once and then left running; `up -d` is a no-op when nothing changed.
echo "==> build container (pos-builder-claude)"
mkdir -p /volume1/ci/pnpm-store
CI_UID="$(id -u)" CI_GID="$(id -g)" \
  "$DOCKER" compose -f "$HERE/builder-compose.yml" up -d --wait

echo "==> secrets (created once, then never changed)"
runner node infrastructure/nas/gen-secrets.js /ci/pos/staging.env
chmod 600 "$ENV_FILE"

echo "==> backend build in pos-builder-claude"
runner sh infrastructure/nas/build.sh backend
build_image Dockerfile.node pos-api-claude "$ROOT/stage/api"

# The frontends need the seeded demo tenant and location ids at BUILD time
# (VITE_*/NEXT_PUBLIC_* are inlined), so the database and cloud-api come up
# first. --wait returns only once cloud-api's healthcheck is green, i.e. every
# migration has been applied.
echo "==> postgres, redis, cloud-api (migrations run at cloud-api start)"
compose up -d --wait postgres redis cloud-api

# Seed only a database that has no licensed demo tenant yet: the seed is
# idempotent, but a staging database people work in should not be touched on
# every deploy. "Licensed" because a database seeded before migration 0038 has
# the demo tenant but no local licence row, and LicenceGuard would refuse every
# login (402) -- the seed writes that row (and flags the tenant is_demo).
if [ "$(psql_q "select count(*) from tenants t join tenant_licence_state l on l.tenant_id = t.id where t.slug = 'demo' and l.status = 'active'")" = "0" ]; then
  echo "==> no licensed demo tenant: seeding demo data"
  "$DOCKER" exec -w /app/cloud-api pos-cloud-api-claude node dist/database/seed.js
fi
TENANT_ID="$(psql_q "select id from tenants where slug = 'demo'")"
LOCATION_ID="$(psql_q "select id from locations where tenant_id = '$TENANT_ID' and code = 'LOC1'")"
if [ -z "$TENANT_ID" ] || [ -z "$LOCATION_ID" ]; then
  echo "demo tenant/location not found after seeding (tenant='$TENANT_ID' location='$LOCATION_ID')" >&2
  exit 1
fi
export TENANT_ID LOCATION_ID
echo "    demo tenant $TENANT_ID, location $LOCATION_ID"

echo "==> frontend build in pos-builder-claude"
runner sh infrastructure/nas/build.sh frontends
build_image Dockerfile.node pos-next-claude "$ROOT/stage/next"
build_image Dockerfile.spa pos-spa-claude "$ROOT/stage/spa"

echo "==> whole stack up"
compose up -d --remove-orphans --wait

# Keep the image just deployed plus the two newest older commit tags per
# repository, as rollback targets. Only pos-*-claude tags are touched — never
# :staging, never another repository, never `image prune -a`. A failed removal
# must not fail a deploy that already succeeded.
echo "==> removing old pos-*-claude images (3 newest kept)"
for repo in pos-api-claude pos-next-claude pos-spa-claude; do
  "$DOCKER" images "$repo" --format '{{.Tag}}' \
    | grep -v -x -e staging -e '<none>' -e "$SHA" \
    | tail -n +3 \
    | while read -r tag; do "$DOCKER" rmi "$repo:$tag" >/dev/null && echo "    removed $repo:$tag"; done
done || true

"$DOCKER" ps -a --filter label=com.docker.compose.project=claude-pos --format '{{.Names}}\t{{.Status}}\t{{.Ports}}'
echo "==> claude-pos $SHA deployed"
