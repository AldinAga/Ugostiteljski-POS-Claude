#!/usr/bin/env bash
# Test for staging-watch.sh with fake docker, curl and df. Runs anywhere with bash, no NAS needed:
#   bash infrastructure/nas/staging-watch.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
FAIL=0

cat > "$T/docker" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = ps ]; then awk '{ print $1 }' "$FAKE/containers"; exit 0; fi
if [ "$1" = inspect ]; then
  for last; do :; done
  awk -v n="$last" '$1 == n { print $2, $3, $4 }' "$FAKE/containers"; exit 0
fi
EOF
cat > "$T/curl" <<'EOF'
#!/usr/bin/env bash
for last; do :; done
case " $* " in
  *" -d "*) echo "$*" >> "$FAKE/notify.log"; [ -e "$FAKE/notify_fail" ] && exit 22; exit 0 ;;
esac
hp="${last#http://*:}"
awk -v p="$hp" '$1 == p { print $2; found = 1 } END { if (!found) print 200 }' "$FAKE/http"
EOF
cat > "$T/df" <<'EOF'
#!/usr/bin/env bash
echo "Filesystem 1024-blocks Used Available Capacity Mounted"
echo "x 100 $(cat "$FAKE/used") 0 $(cat "$FAKE/used")% /volume1"
EOF
chmod +x "$T/docker" "$T/curl" "$T/df"

export FAKE="$T/fake" DOCKER="$T/docker" CURL="$T/curl" DF="$T/df"
export WATCH_URLS="13000/api/v1/health/live 13100/kasa/ 18081"
export BACKUP_DIR="$T/backup" STATE_DIR="$T/state" WATCH_LOG="$T/watch.log"

reset() {
  rm -rf "$FAKE" "$BACKUP_DIR" "$STATE_DIR" "$WATCH_LOG" "$T/out"
  mkdir -p "$FAKE" "$BACKUP_DIR"
  printf 'pos-cloud-api-claude running healthy 0\npos-site-gateway-claude running healthy 0\n' > "$FAKE/containers"
  : > "$FAKE/http"
  echo 40 > "$FAKE/used"
  touch "$BACKUP_DIR/abc123.sql.gz"
  unset WATCH_NOTIFY_URL
}
run() { bash "$HERE/staging-watch.sh" > "$T/out" 2> "$T/err"; RC=$?; }
check() { # name, expected rc, grep pattern ('' = output must be empty)
  local ok=1
  [ "$RC" = "$2" ] || ok=0
  if [ -z "$3" ]; then [ ! -s "$T/out" ] || ok=0; else grep -q -- "$3" "$T/out" || ok=0; fi
  if [ "$ok" = 1 ]; then echo "ok   $1"; else echo "FAIL $1 (rc=$RC)"; cat "$T/out" "$T/err"; FAIL=1; fi
}

reset; run; check "all fine" 0 ""

reset; echo pos-site-gateway-claude exited healthy 0 | cat > /dev/null
printf 'pos-cloud-api-claude running healthy 0\npos-site-gateway-claude exited none 0\n' > "$FAKE/containers"
run; check "exited container" 1 "container:pos-site-gateway-claude: status is exited"

reset; printf 'pos-cloud-api-claude running unhealthy 0\n' > "$FAKE/containers"
run; check "unhealthy" 1 "health:pos-cloud-api-claude"

reset; run
printf 'pos-cloud-api-claude running healthy 0\npos-site-gateway-claude running none 4\n' > "$FAKE/containers"
run; check "restart counter grew" 1 "restart:pos-site-gateway-claude: restarted 4 time"
run; check "same count next run: no new restart" 0 ""

reset; printf '13100/kasa/ 503\n18081 000\n' > "$FAKE/http"
run; check "http 503" 1 "http:13100/kasa/"
grep -q "http:18081" "$T/out" && echo "ok   http no connection" || { echo "FAIL http 000"; FAIL=1; }

reset; echo 90 > "$FAKE/used"; run; check "disk 10 percent free = warning" 1 "disk: .*warning"
reset; echo 95 > "$FAKE/used"; run; check "disk 5 percent free = critical" 1 "disk: .*critical"
reset; echo 85 > "$FAKE/used"; run; check "disk exactly 15 percent free is fine" 0 ""

reset; touch -d '30 hours ago' "$BACKUP_DIR/abc123.sql.gz"; run; check "old backup" 1 "backup: .*30 h old"
reset; rm "$BACKUP_DIR/abc123.sql.gz"; run; check "no backup" 1 "backup: no"

# Announcing: once per key, retry on failed POST, recovery message.
reset; export WATCH_NOTIFY_URL="http://ntfy.test/topic"; echo 95 > "$FAKE/used"
run; run; run
[ "$(grep -c . "$FAKE/notify.log")" = 1 ] && echo "ok   same alarm announced once in 3 runs" || { echo "FAIL announce count"; FAIL=1; }
grep -q "disk" "$WATCH_LOG" && echo "ok   alarm written to log" || { echo "FAIL log"; FAIL=1; }
echo 40 > "$FAKE/used"; run
grep -q "recovered" "$FAKE/notify.log" && echo "ok   recovery announced" || { echo "FAIL recovery"; FAIL=1; }
echo 95 > "$FAKE/used"; run
[ "$(grep -c . "$FAKE/notify.log")" = 3 ] && echo "ok   alarm after recovery announced again" || { echo "FAIL re-alarm"; FAIL=1; }

reset; export WATCH_NOTIFY_URL="http://ntfy.test/topic"; echo 95 > "$FAKE/used"; touch "$FAKE/notify_fail"
run; rm "$FAKE/notify_fail"; run
[ "$(grep -c . "$FAKE/notify.log")" = 2 ] && echo "ok   failed POST is retried next run" || { echo "FAIL retry"; FAIL=1; }

reset; echo 95 > "$FAKE/used"; run   # no WATCH_NOTIFY_URL: log only
[ ! -e "$FAKE/notify.log" ] && grep -q disk "$WATCH_LOG" && echo "ok   no URL: log only, no POST" || { echo "FAIL log only"; FAIL=1; }

exit "$FAIL"
