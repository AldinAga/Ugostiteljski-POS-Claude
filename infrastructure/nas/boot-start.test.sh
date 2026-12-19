#!/usr/bin/env bash
# Test for boot-start.sh with a fake docker. Run: bash infrastructure/nas/boot-start.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
pass=0; fail=0
ok() { echo "ok   $1"; pass=$((pass + 1)); }
no() { echo "FAIL $1"; fail=$((fail + 1)); }

# Fake docker. State per container in $T/<name>.state (running|exited); a container listed in
# $T/never is never started; a name in $T/slow needs two `start` calls.
cat > "$T/docker" <<'EOF'
#!/usr/bin/env bash
T="$(dirname "$0")"
cmd="$1"; shift
case "$cmd" in
  inspect)
    fmt=""; [ "$1" = "--format" ] && { fmt="$2"; shift 2; }
    n="$1"
    [ -f "$T/$n.state" ] || exit 1
    case "$fmt" in
      *State.Status*) cat "$T/$n.state" ;;
      *Health*) [ -f "$T/$n.health" ] && cat "$T/$n.health" ;;
      *) echo "{}" ;;
    esac ;;
  start)
    n="$1"; echo "$n" >> "$T/starts.log"
    grep -qx "$n" "$T/never" 2>/dev/null && exit 0
    if grep -qx "$n" "$T/slow" 2>/dev/null && [ "$(grep -cx "$n" "$T/starts.log")" -lt 2 ]; then exit 0; fi
    echo running > "$T/$n.state" ;;
esac
EOF
chmod +x "$T/docker"

mk() { for n in "$@"; do echo exited > "$T/$n.state"; done; }
NAMES="postgres-claude admin-api-claude admin-web-claude admin-worker-claude pos-postgres-claude pos-redis-claude pos-cloud-api-claude pos-cloud-worker-claude pos-site-gateway-claude pos-admin-web-claude pos-pos-web-claude pos-kds-web-claude pos-guest-web-claude pos-owner-mobile-web-claude"
run() { DOCKER="$T/docker" BOOT_WAIT_SECS=2 BOOT_SLEEP=1 BOOT_RETRIES=2 bash "$HERE/boot-start.sh" "$@" 2>"$T/err"; }

# 1. everything down: started in the documented order, exit 0
mk $NAMES; : > "$T/starts.log"
run >"$T/out"; rc=$?
[ "$rc" = 0 ] && ok "all down: exit 0" || no "all down: exit $rc"
[ "$(tr '\n' ' ' < "$T/starts.log" | sed 's/ $//')" = "$NAMES" ] && ok "start order" || no "start order: $(tr '\n' ' ' < "$T/starts.log")"

# 2. already running containers are not started again
: > "$T/starts.log"
run >"$T/out"; rc=$?
[ "$rc" = 0 ] && [ ! -s "$T/starts.log" ] && ok "running containers left alone" || no "restarted running containers"

# 3. unhealthy container is waited on and reported
mk $NAMES; echo starting > "$T/pos-redis-claude.health"
run >"$T/out"; rc=$?
[ "$rc" = 1 ] && grep -q "pos-redis-claude FAILED" "$T/err" && ok "never healthy: exit 1 and named" || no "never healthy: rc=$rc"
rm -f "$T/pos-redis-claude.health"

# 4. a container that needs a second start succeeds on retry
mk $NAMES; echo admin-api-claude > "$T/slow"; : > "$T/starts.log"
run >"$T/out"; rc=$?
[ "$rc" = 0 ] && ok "retry succeeds" || no "retry: rc=$rc"
rm -f "$T/slow"

# 5. a container missing on this NAS is skipped, not a failure
rm -f "$T/pos-guest-web-claude.state"
run >"$T/out"; rc=$?
[ "$rc" = 0 ] && grep -q "pos-guest-web-claude does not exist" "$T/err" && ok "missing container skipped" || no "missing container: rc=$rc"

# 6. a container that never starts: one failure, others still started
mk $NAMES; echo admin-web-claude > "$T/never"; : > "$T/starts.log"
run >"$T/out"; rc=$?
[ "$rc" = 1 ] && grep -qx "pos-kds-web-claude" "$T/starts.log" && ok "one failure does not stop the rest" || no "continue after failure: rc=$rc"

echo "$pass passed, $fail failed"
[ "$fail" = 0 ]
