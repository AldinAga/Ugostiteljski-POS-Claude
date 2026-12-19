#!/usr/bin/env bash
# Runs ON THE NAS from DSM Task Scheduler every 5 minutes (see docs/deploy/staging-watch.md).
# Checks the staging stack and prints one line per problem, "<key>: <text>". Exit 0 = all fine,
# exit 1 = at least one problem. Read-only: it never starts, stops or restarts anything.
#
#   1. every pos-*-claude container runs, is not "unhealthy", and did not restart since the last run
#   2. HTTP health URLs answer 2xx/3xx within 5 s
#   3. free space on /volume1 (warn below 15 %, critical below 8 %)
#   4. newest /volume1/ci/pos/backup/*.sql.gz is younger than 24 h
#
# A problem is announced once, when its key first appears (and once more when everything is fine
# again). The keys of the last run live in $STATE_DIR/watch.keys. Announcing means: a line in
# $WATCH_LOG, and a POST to $WATCH_NOTIFY_URL (ntfy.sh style) when that variable is set. When the
# POST fails the state is not saved, so the next run tries again.
#
# Overrides, for tests only: DOCKER, CURL, DF, STAT, NOW, BACKUP_DIR, STATE_DIR, WATCH_LOG,
# WATCH_HOST, WATCH_URLS, WATCH_BACKUP_MAX_HOURS, WATCH_DISK_PATH.
set -uo pipefail

DOCKER="${DOCKER:-/usr/local/bin/docker}"
CURL="${CURL:-curl}"
DF="${DF:-df}"
STAT="${STAT:-stat}"
NOW="${NOW:-$(date +%s)}"
BACKUP_DIR="${BACKUP_DIR:-/volume1/ci/pos/backup}"
STATE_DIR="${STATE_DIR:-/volume1/ci/pos}"
WATCH_LOG="${WATCH_LOG:-/volume1/ci/pos/watch.log}"
WATCH_HOST="${WATCH_HOST:-192.168.1.199}"
WATCH_DISK_PATH="${WATCH_DISK_PATH:-/volume1}"
WATCH_BACKUP_MAX_HOURS="${WATCH_BACKUP_MAX_HOURS:-24}"
# Secret ntfy topic lives on the NAS only, never in the repo; an already exported value wins.
if [ -z "${WATCH_NOTIFY_URL:-}" ] && [ -r "${WATCH_ENV:-/volume1/ci/pos/watch.env}" ]; then
  . "${WATCH_ENV:-/volume1/ci/pos/watch.env}"
fi
WATCH_NOTIFY_URL="${WATCH_NOTIFY_URL:-}"
WATCH_URLS="${WATCH_URLS:-13000/api/v1/health/live 13100/admin 13100/kasa/ 13100/kuhinja/ 13001 13005 13006 18081 18082 4100/v1/keys}"

KEYS_FILE="$STATE_DIR/watch.keys"
RESTARTS_FILE="$STATE_DIR/watch.restarts"
PROBLEMS="$(mktemp)"
NEW_RESTARTS="$(mktemp)"
trap 'rm -f "$PROBLEMS" "$NEW_RESTARTS"' EXIT
mkdir -p "$STATE_DIR" 2>/dev/null

problem() { printf '%s: %s\n' "$1" "$2" >> "$PROBLEMS"; }

# 1. containers
NAMES="$("$DOCKER" ps -a --format '{{.Names}}' 2>/dev/null | grep -E '^(pos-.*-claude|postgres-claude|admin-(api|web|worker)-claude)$' || true)"
if [ -z "$NAMES" ]; then
  problem "docker" "no pos-*-claude containers found (docker not answering, or the stack is gone)"
fi
for c in $NAMES; do
  read -r status health restarts < <("$DOCKER" inspect -f \
    '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.RestartCount}}' "$c" 2>/dev/null)
  if [ -z "${status:-}" ]; then problem "container:$c" "docker inspect failed"; continue; fi
  [ "$status" != "running" ] && problem "container:$c" "status is $status"
  [ "$health" = "unhealthy" ] && problem "health:$c" "healthcheck is unhealthy"
  echo "$c $restarts" >> "$NEW_RESTARTS"
  # No baseline on the first run: nothing to compare with, so no alarm.
  prev="$(awk -v n="$c" '$1 == n { print $2 }' "$RESTARTS_FILE" 2>/dev/null)"
  if [ -n "$prev" ] && [ "$restarts" -gt "$prev" ]; then
    problem "restart:$c" "restarted $((restarts - prev)) time(s) since the last check (RestartCount $prev -> $restarts)"
  fi
done

# 2. HTTP
for u in $WATCH_URLS; do
  code="$("$CURL" -s -o /dev/null -m 5 -w '%{http_code}' "http://$WATCH_HOST:$u" 2>/dev/null || true)"
  case "$code" in
    2?? | 3??) ;;
    *) problem "http:$u" "http://$WATCH_HOST:$u answered ${code:-nothing} (000 = no connection or timeout)" ;;
  esac
done

# 3. disk
used="$("$DF" -P "$WATCH_DISK_PATH" 2>/dev/null | awk 'NR == 2 { gsub("%", "", $5); print $5 }')"
if [ -z "$used" ]; then
  problem "disk" "cannot read free space of $WATCH_DISK_PATH"
else
  free=$((100 - used))
  if [ "$free" -lt 8 ]; then problem "disk" "$WATCH_DISK_PATH has $free% free (critical, below 8%)"
  elif [ "$free" -lt 15 ]; then problem "disk" "$WATCH_DISK_PATH has $free% free (warning, below 15%)"
  fi
fi

# 4. backup
newest="$(ls -1t "$BACKUP_DIR"/*.sql.gz 2>/dev/null | head -n 1)"
if [ -z "$newest" ]; then
  problem "backup" "no *.sql.gz in $BACKUP_DIR"
else
  mtime="$("$STAT" -c %Y "$newest" 2>/dev/null)"
  if [ -z "$mtime" ]; then
    problem "backup" "cannot read the age of $newest"
  elif [ $(((NOW - mtime) / 3600)) -ge "$WATCH_BACKUP_MAX_HOURS" ]; then
    problem "backup" "newest backup $(basename "$newest") is $(((NOW - mtime) / 3600)) h old (limit $WATCH_BACKUP_MAX_HOURS h)"
  fi
fi

# Output, announcing, state.
cat "$PROBLEMS"
CUR_KEYS="$(sed 's/: .*//' "$PROBLEMS" | sort -u)"
OLD_KEYS="$(cat "$KEYS_FILE" 2>/dev/null || true)"
NEW="$(comm -13 <(printf '%s\n' "$OLD_KEYS") <(printf '%s\n' "$CUR_KEYS") | grep -v '^$' || true)"

announce=""
if [ -n "$NEW" ]; then
  announce="$(grep -F -f <(printf '%s\n' "$NEW" | sed 's/$/: /') "$PROBLEMS")"
  title="POS staging: $(printf '%s\n' "$NEW" | grep -c .) new problem(s)"
elif [ -z "$CUR_KEYS" ] && [ -n "$OLD_KEYS" ]; then
  announce="all checks pass again"
  title="POS staging: recovered"
fi

if [ -n "$announce" ]; then
  if [ -n "$WATCH_NOTIFY_URL" ] && ! "$CURL" -fsS -m 10 -H "Title: $title" -d "$announce" "$WATCH_NOTIFY_URL" > /dev/null 2>&1; then
    echo "watch: notification POST failed, will retry next run" >&2
    exit 1
  fi
  { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$title"; printf '%s\n' "$announce" | sed 's/^/    /'; } >> "$WATCH_LOG"
  tail -n 2000 "$WATCH_LOG" > "$WATCH_LOG.tmp" && mv -f "$WATCH_LOG.tmp" "$WATCH_LOG"
fi

printf '%s\n' "$CUR_KEYS" | grep -v '^$' > "$KEYS_FILE" || : > "$KEYS_FILE"
[ -s "$NEW_RESTARTS" ] && cp "$NEW_RESTARTS" "$RESTARTS_FILE"
[ -s "$PROBLEMS" ] && exit 1
exit 0
