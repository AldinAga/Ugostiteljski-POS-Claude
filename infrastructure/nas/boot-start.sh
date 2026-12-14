#!/usr/bin/env bash
# Runs ON THE NAS as a DSM Task Scheduler "Boot-up" task (user root or claude-ci with docker access).
# Brings the staging stack up in dependency order after a NAS restart and waits for each step.
#
# Why this exists: after the restart on 2026-12-12 (all containers stopped at 09:02:12) the pos-*
# containers and admin-worker came back by themselves, but postgres-claude, admin-api-claude and
# admin-web-claude (Centralni admin) did not, although every one has restart: unless-stopped. The
# gateway then ran hard-locked (no_trusted_keys) for two days. The Docker log was not readable, so
# the cause of that miss is not proven; this script does not depend on it. It starts everything
# itself, in order, retries, and exits 1 with one line per container that never became healthy.
#
#   boot-start.sh
#
# Order: Centralni admin (postgres -> api -> web -> worker), then POS (postgres, redis -> cloud-api ->
# cloud-worker -> site-gateway -> the web apps). Plain `docker start`: containers, networks and volumes
# are not recreated, so nothing here needs staging.env or a rebuild.
# Overrides, for tests only: DOCKER, BOOT_WAIT_SECS (per container, default 120), BOOT_RETRIES (default 3), BOOT_SLEEP.
set -uo pipefail

DOCKER="${DOCKER:-/usr/local/bin/docker}"
WAIT="${BOOT_WAIT_SECS:-120}"
RETRIES="${BOOT_RETRIES:-3}"
SLEEP="${BOOT_SLEEP:-5}"

ORDER="
postgres-claude
admin-api-claude
admin-web-claude
admin-worker-claude
pos-postgres-claude
pos-redis-claude
pos-cloud-api-claude
pos-cloud-worker-claude
pos-site-gateway-claude
pos-admin-web-claude
pos-pos-web-claude
pos-kds-web-claude
pos-guest-web-claude
pos-owner-mobile-web-claude
"

failed=0

# "healthy" when the container has a healthcheck, "running" when it has none.
is_ready() {
  local st h
  st="$("$DOCKER" inspect --format '{{.State.Status}}' "$1" 2>/dev/null)" || return 1
  [ "$st" = "running" ] || return 1
  h="$("$DOCKER" inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$1" 2>/dev/null)"
  [ -z "$h" ] || [ "$h" = "healthy" ]
}

exists() { "$DOCKER" inspect "$1" >/dev/null 2>&1; }

start_one() {
  local name="$1" attempt waited
  if ! exists "$name"; then
    echo "boot-start: $name does not exist on this NAS, skipped" >&2
    return 0
  fi
  for attempt in $(seq 1 "$RETRIES"); do
    is_ready "$name" || "$DOCKER" start "$name" >/dev/null 2>&1
    waited=0
    while [ "$waited" -lt "$WAIT" ]; do
      if is_ready "$name"; then
        echo "boot-start: $name ready"
        return 0
      fi
      sleep "$SLEEP"
      waited=$((waited + SLEEP))
    done
    echo "boot-start: $name not ready after ${WAIT}s (attempt $attempt of $RETRIES)" >&2
  done
  echo "boot-start: $name FAILED" >&2
  return 1
}

for c in $ORDER; do
  start_one "$c" || failed=$((failed + 1))
done

if [ "$failed" -gt 0 ]; then
  echo "boot-start: $failed container(s) did not come up" >&2
  exit 1
fi
echo "boot-start: staging stack is up"
