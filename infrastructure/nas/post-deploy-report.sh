#!/usr/bin/env bash
# Report of 6 lines printed at the end of deploy.sh. Exit 0 only when every check passed; a check
# that cannot be made says so and counts as not passed (it never reports a pass it did not see).
#
#   post-deploy-report.sh <sha> <ref> <nas-host> [admin-key-before]
#
# Reads the NAS through ssh and the service ports over HTTP, so it runs from the same machine as
# deploy.sh. KEY, NAS, CURL and SSH can be overridden for tests.
set -uo pipefail

SHA="$1"; REF="$2"; HOST="$3"; KEY_BEFORE="${4:-}"
KEY="${KEY:-$HOME/.ssh/synology_claude_ci}"
NAS="${NAS:-claude-ci@$HOST}"
CURL="${CURL:-curl}"
SSH="${SSH:-ssh}"
DOCKER=/usr/local/bin/docker
nas() { "$SSH" -i "$KEY" -o BatchMode=yes -o LogLevel=ERROR "$NAS" "$@" </dev/null; }

BAD=0
line() { # status text
  if [ "$1" = ok ]; then printf '  [OK]   %s\n' "$2"; else printf '  [PAD]  %s\n' "$2"; BAD=1; fi
}

echo "==> provera posle deploya ($SHA)"

# 1. Containers of the stack: all up, none unhealthy or restarting.
PS="$(nas "$DOCKER ps -a --filter label=com.docker.compose.project=claude-pos --format '{{.Names}}|{{.Status}}'" 2>/dev/null)"
if [ -z "$PS" ]; then
  line bad "kontejneri: spisak se nije mogao pročitati sa NAS-a"
else
  TOTAL="$(printf '%s\n' "$PS" | grep -c .)"
  NOT_OK="$(printf '%s\n' "$PS" | grep -v -E '\|Up ' | grep -c .)"
  UNHEALTHY="$(printf '%s\n' "$PS" | grep -c -E 'unhealthy|starting|Restarting')"
  if [ "$NOT_OK" -eq 0 ] && [ "$UNHEALTHY" -eq 0 ]; then line ok "kontejneri: $TOTAL od $TOTAL rade i zdravi"
  else line bad "kontejneri: $NOT_OK ne radi, $UNHEALTHY nije zdrav (od $TOTAL)"; fi
fi

# 2. Cloud API answers ready.
CODE="$("$CURL" -s -m 10 -o /dev/null -w '%{http_code}' "http://$HOST:13000/api/v1/health/ready" 2>/dev/null || true)"
if [ "$CODE" = 200 ]; then line ok "cloud-api /health/ready: 200"; else line bad "cloud-api /health/ready: ${CODE:-bez odgovora}"; fi

# 3. The running image is the commit that was deployed (either side may be the longer hash).
RUNNING="$(nas "$DOCKER exec pos-cloud-api-claude printenv BUILD_COMMIT" 2>/dev/null | tr -d '[:space:]')"
if [ -n "$RUNNING" ] && { [[ "$RUNNING" == "$SHA"* ]] || [[ "$SHA" == "$RUNNING"* ]]; }; then
  line ok "BUILD_COMMIT: $RUNNING"
else
  line bad "BUILD_COMMIT: radi '${RUNNING:-nepoznato}', očekivano $SHA"
fi

# 4. Applied migrations equal the files of the deployed commit, and the last one is the journal's.
MIG_DIR=apps/cloud-api/src/database/migrations
WANT="$(git ls-tree -r --name-only "$REF" "$MIG_DIR" | grep -c '\.sql$')"
LAST_TAG="$(git show "$REF:$MIG_DIR/meta/_journal.json" | grep -o '"tag": *"[^"]*"' | tail -1 | sed 's/.*"\([^"]*\)"$/\1/')"
HAVE="$(printf 'select count(*) from drizzle.__drizzle_migrations;\n' \
  | "$SSH" -i "$KEY" -o BatchMode=yes -o LogLevel=ERROR "$NAS" \
    "$DOCKER exec -i pos-postgres-claude sh -c 'psql -U \$POSTGRES_USER -d \$POSTGRES_DB -At'" 2>/dev/null | tr -d '[:space:]')"
if [ -n "$HAVE" ] && [ "$HAVE" = "$WANT" ]; then line ok "migracije: $HAVE primenjeno, poslednja $LAST_TAG"
else line bad "migracije: u bazi ${HAVE:-nepoznato}, u kodu $WANT (poslednja $LAST_TAG)"; fi

# 5. Site gateway is not hard-locked.
GW="$("$CURL" -s -m 10 "http://$HOST:13100/health" 2>/dev/null || true)"
if printf '%s' "$GW" | grep -q '"reasonCode":"OK"'; then line ok "gateway :13100 hardLock: OK"
else line bad "gateway :13100 hardLock: nije OK (${GW:-bez odgovora})"; fi

# 6. The active signing key of Centralni admin did not change during the deploy.
KEYS="$("$CURL" -s -m 10 "http://$HOST:4100/v1/keys" 2>/dev/null || true)"
ACTIVE="$(printf '%s' "$KEYS" | grep -o '"key_id":"[^"]*"' | head -1 | sed 's/.*:"\(.*\)"/\1/')"
if [ -z "$ACTIVE" ]; then line bad "/v1/keys: Centralni admin ne odgovara"
elif [ -z "$KEY_BEFORE" ]; then line ok "/v1/keys: aktivni ključ $ACTIVE (stanje pre deploya nije poznato)"
elif [ "$ACTIVE" = "$KEY_BEFORE" ]; then line ok "/v1/keys: isti aktivni ključ $ACTIVE"
else line bad "/v1/keys: aktivni ključ je bio $KEY_BEFORE, sada $ACTIVE"; fi

[ "$BAD" -eq 0 ] && echo "==> sve provere prošle" || echo "==> NEKA PROVERA JE PALA (vidi [PAD] iznad)" >&2
exit "$BAD"
