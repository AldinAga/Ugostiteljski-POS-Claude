#!/usr/bin/env bash
# Test for the exit status of deploy.sh with a fake ssh. No NAS needed:
#   bash infrastructure/nas/deploy.test.sh
# Proves: success is 0, a failing remote step is non-zero with the step named in Serbian, an ssh
# failure (255) keeps 255, and the lock is released in every case.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
FAIL=0

# Fake ssh: logs the remote command, swallows stdin, and exits with the code a test asks for when
# the command mentions the word in $FAKE_FAIL_ON (default: never fails).
cat > "$T/ssh" <<'EOF'
#!/usr/bin/env bash
for last; do :; done
cat > /dev/null
echo "$last" >> "$FAKE_LOG"
if [ -n "${FAKE_FAIL_ON:-}" ] && [[ "$last" == *"$FAKE_FAIL_ON"* ]]; then exit "${FAKE_RC:-1}"; fi
exit 0
EOF
chmod +x "$T/ssh"
export PATH="$T:$PATH" FAKE_LOG="$T/ssh.log" SKIP_CI_GATE=1 HOME="$T"

run() { # name expected_rc fail_on fake_rc must_contain
  : > "$FAKE_LOG"
  FAKE_FAIL_ON="$3" FAKE_RC="${4:-1}" bash "$HERE/deploy.sh" HEAD > "$T/out" 2>&1
  rc=$?
  ok=1
  [ "$rc" -eq "$2" ] || ok=0
  [ -z "${5:-}" ] || grep -q -- "$5" "$T/out" || ok=0
  grep -q "rmdir" "$FAKE_LOG" || ok=0 # the lock must be released even after a failure
  if [ "$ok" = 1 ]; then echo "ok   $1 (rc=$rc)"; else echo "FAIL $1 (rc=$rc, expected $2)"; sed 's/^/     /' "$T/out" | tail -5; FAIL=1; fi
}

run "uspeh vraća 0" 0 "" 1
run "pad remote-deploy vraća kod koraka i imenuje korak" 7 "remote-deploy.sh" 7 "DEPLOY NIJE USPEO u koraku: deploy na NAS-u"
run "pad ssh-a (255) ostaje 255 uz objašnjenje" 255 "remote-deploy.sh" 255 "Kod 255"
run "pad slanja koda imenuje korak" 1 "tar -x" 1 "koraku: slanje izvornog koda"

# A passing run must not print the failure banner.
: > "$FAKE_LOG"; bash "$HERE/deploy.sh" HEAD > "$T/out" 2>&1
if grep -q "NIJE USPEO" "$T/out"; then echo "FAIL uspešan deploy ispisuje poruku o padu"; FAIL=1; else echo "ok   uspešan deploy nema poruku o padu"; fi

exit "$FAIL"
