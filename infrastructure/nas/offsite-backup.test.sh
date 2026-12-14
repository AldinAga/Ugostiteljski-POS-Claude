#!/usr/bin/env bash
# Tests for offsite-backup.sh and offsite-restore-check.sh with fake age, rclone and docker.
# Nothing here touches a network, a real database or a real key:
#   - fake rclone copies to/from a local directory and logs every call;
#   - fake age "encrypts" by prefixing a marker line and "decrypts" only with the matching key file;
#   - fake docker records calls and keeps the row counts of whatever COPY blocks it is fed.
# Run: bash infrastructure/nas/offsite-backup.test.sh      (exit 0 = all passed)
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
FAILS=0
pass() { echo "ok   - $1"; }
fail() { echo "FAIL - $1"; FAILS=$((FAILS + 1)); }
# On failure, show the last captured output so the cause is visible.
check() { if eval "$2"; then pass "$1"; else fail "$1"; printf '%s\n' "${out:-}" | sed 's/^/       | /'; fi; }

mkdir "$T/bin"
cat > "$T/bin/rclone" <<'EOF'
#!/usr/bin/env bash
echo "rclone $*" >> "$FAKE_LOG"
cmd="$1"; shift
case "$cmd" in
  copyto)
    [ "${FAKE_FAIL:-}" = copyto ] && exit 1
    case "$2" in
      fake:*) cp "$1" "$FAKE_REMOTE/$(basename "$2")" ;;
      *) [ -e "$FAKE_REMOTE/$(basename "$1")" ] || exit 1; cp "$FAKE_REMOTE/$(basename "$1")" "$2" ;;
    esac ;;
  lsf)
    case "$*" in
      *--format*) for f in "$FAKE_REMOTE"/*; do [ -e "$f" ] && echo "$(wc -c < "$f" | tr -d ' ');$(basename "$f")"; done ;;
      *) for f in "$FAKE_REMOTE"/*; do [ -e "$f" ] && basename "$f"; done ;;
    esac; exit 0 ;;
  deletefile)
    f="$FAKE_REMOTE/$(basename "$1")"; [ -e "$f" ] || exit 1; rm "$f" ;;
  *) exit 2 ;;
esac
EOF
cat > "$T/bin/age" <<'EOF'
#!/usr/bin/env bash
echo "age $*" >> "$FAKE_LOG"
mode=enc
while [ $# -gt 0 ]; do
  case "$1" in -d) mode=dec ;; -R|-i) shift; key="$1" ;; -o) shift; out="$1" ;; *) in="$1" ;; esac
  shift
done
if [ "$mode" = enc ]; then
  { echo FAKEAGE-ENCRYPTED; cat "$in"; } > "$out"
else
  head -n 1 "$in" | grep -q FAKEAGE-ENCRYPTED || exit 1
  [ "$(cat "$key")" = "AGE-SECRET-KEY-FAKE" ] || exit 1
  tail -n +2 "$in" > "$out"
fi
EOF
cat > "$T/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >> "$FAKE_LOG"
case "$1" in
  run|rm) exit 0 ;;
  logs) echo "PostgreSQL init process complete; ready for start up."; exit 0 ;;
  exec)
    shift; withstdin=0
    [ "$1" = -i ] && { withstdin=1; shift; }
    shift
    case "$1" in
      pg_isready) exit 0 ;;
      psql)
        case "$*" in
          *"count(*) FROM public."*) all="$*"; t="${all##*public.}"; cat "$FAKE_DB/$t" 2>/dev/null || echo 0; exit 0 ;;
        esac
        if [ "$withstdin" = 1 ]; then
          cat | awk -v dir="$FAKE_DB" '
            /^COPY public\./ { cur = $2; sub(/^public\./, "", cur); n[cur] = 0; next }
            /^\\\.$/ { cur = ""; next }
            cur != "" { n[cur]++ }
            END { for (t in n) print n[t] > (dir "/" t) }'
        fi
        exit 0 ;;
    esac ;;
esac
exit 0
EOF
cat > "$T/bin/fake-backup-db.sh" <<'EOF'
#!/usr/bin/env bash
echo "backup-db $*" >> "$FAKE_LOG"
cp "$FIXTURE_DUMP" "$BACKUP_DIR/$1.sql.gz"
EOF
chmod +x "$T"/bin/*

# A dump with the banner, owners, COPY blocks for tenants (2 rows) and orders (3 rows).
{
  printf '%s\n' '-- PostgreSQL database dump' 'SET statement_timeout = 0;'
  printf '%s\n' 'ALTER TABLE public.orders OWNER TO pos;'
  printf '%s\n' 'COPY public.tenants (id) FROM stdin;' 't1' 't2' '\.'
  printf '%s\n' 'COPY public.orders (id) FROM stdin;' 'o1' 'o2' 'o3' '\.'
  printf '%s\n' '-- PostgreSQL database dump complete'
} | gzip -c > "$T/fixture.sql.gz"

printf '%s\n' 'age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq' > "$T/recipient.pub"
printf '%s\n' 'AGE-SECRET-KEY-FAKE' > "$T/identity.key"

# fresh_env: new BACKUP_DIR, remote dir and log for each test.
fresh_env() {
  rm -rf "$T/b" "$T/remote" "$T/db"; mkdir -p "$T/b" "$T/remote" "$T/db"; : > "$T/log"
  cp "$T/fixture.sql.gz" "$T/b/abc123.sql.gz"
  export FAKE_LOG="$T/log" FAKE_REMOTE="$T/remote" FAKE_DB="$T/db" BACKUP_DIR="$T/b" FIXTURE_DUMP="$T/fixture.sql.gz"
  export AGE="$T/bin/age" RCLONE="$T/bin/rclone" DOCKER="$T/bin/docker"
  export AGE_RECIPIENT_FILE="$T/recipient.pub" OFFSITE_REMOTE="fake:bucket/pos"
  unset OFFSITE_ENABLE DRY_RUN FRESH FAKE_FAIL OBJECT OFFSITE_NOW
}
offsite() { bash "$HERE/offsite-backup.sh" 2>&1; }
restore_check() { AGE_IDENTITY_FILE="$T/identity.key" bash "$HERE/offsite-restore-check.sh" 2>&1; }

# 1. Default is a dry run: nothing is sent, no temp files stay.
fresh_env
out="$(offsite)"; rc=$?
check "default run exits 0" '[ $rc -eq 0 ]'
check "default run says DRY RUN" 'echo "$out" | grep -q "DRY RUN"'
check "default run never calls rclone" '! grep -q "^rclone" "$T/log"'
check "default run really encrypted (age was called)" 'grep -q "^age -R" "$T/log"'
check "default run leaves no temp files" '[ ! -e "$T/b/.offsite-work" ] && [ ! -e "$T/b/.offsite.lock" ]'

# 2. OFFSITE_ENABLE=1 with DRY_RUN=1 is still dry; DRY_RUN=0 without OFFSITE_ENABLE is still dry.
fresh_env
OFFSITE_ENABLE=1 DRY_RUN=1 offsite >/dev/null
check "DRY_RUN=1 beats OFFSITE_ENABLE=1" '! grep -q "^rclone" "$T/log"'
fresh_env
DRY_RUN=0 offsite >/dev/null
check "DRY_RUN=0 alone does not upload" '! grep -q "^rclone" "$T/log"'

# 3. A private key in the recipients file is refused.
fresh_env
printf '%s\n' 'AGE-SECRET-KEY-1ABCDEF' > "$T/bad.pub"
out="$(OFFSITE_ENABLE=1 AGE_RECIPIENT_FILE="$T/bad.pub" offsite)"; rc=$?
check "private key on the NAS is refused" '[ $rc -eq 1 ] && echo "$out" | grep -q PRIVATE'
check "private key refusal uploads nothing" '! grep -q "^rclone" "$T/log"'

# 4. Live run: three objects land on the remote, the object is encrypted, sidecars are right.
fresh_env
out="$(OFFSITE_ENABLE=1 OFFSITE_NOW=20261214T031500Z offsite)"; rc=$?
O=pos-20261214T031500Z.sql.gz.age
check "live run exits 0" '[ $rc -eq 0 ]'
check "object, sha256 and counts uploaded" '[ -s "$T/remote/$O" ] && [ -s "$T/remote/$O.sha256" ] && [ -s "$T/remote/$O.counts" ]'
check "uploaded object is not the plain dump" '! gzip -t "$T/remote/$O" 2>/dev/null'
check "counts file lists tenants 2 and orders 3" 'grep -qx "tenants 2" "$T/remote/$O.counts" && grep -qx "orders 3" "$T/remote/$O.counts"'
check "sha256 sidecar verifies the object" '(cd "$T/remote" && sha256sum -c "$O.sha256" >/dev/null)'
check "object is uploaded last" '[ "$(grep "^rclone copyto" "$T/log" | tail -n 1 | grep -c "$O fake")" -eq 1 ]'

# 5. The restore check round trip, then three ways to fail.
out="$(restore_check)"; rc=$?
check "restore-check passes on a good backup" '[ $rc -eq 0 ] && echo "$out" | grep -q "orders 3 rows, matches"'
check "restore-check removes its container" 'grep -q "^docker rm -f pos-offsite-check-" "$T/log"'
check "restore-check publishes no port" '! grep -E "^docker run" "$T/log" | grep -q -- " -p "'

cp "$T/remote/$O.counts" "$T/counts.good"
printf '%s\n' 'tenants 2' 'orders 4' > "$T/remote/$O.counts"
out="$(restore_check)"; rc=$?
check "restore-check fails when a row count differs" '[ $rc -eq 1 ] && echo "$out" | grep -q "orders has 3 rows"'
cp "$T/counts.good" "$T/remote/$O.counts"

printf 'x' >> "$T/remote/$O"
out="$(restore_check)"; rc=$?
check "restore-check fails on a damaged object (sha256)" '[ $rc -eq 1 ] && echo "$out" | grep -q "sha256 mismatch"'

fresh_env
OFFSITE_ENABLE=1 OFFSITE_NOW=20261214T031500Z offsite >/dev/null
printf '%s\n' 'AGE-SECRET-KEY-OTHER' > "$T/identity.wrong"
out="$(AGE_IDENTITY_FILE="$T/identity.wrong" bash "$HERE/offsite-restore-check.sh" 2>&1)"; rc=$?
check "restore-check fails with the wrong private key" '[ $rc -eq 1 ] && echo "$out" | grep -q "decryption failed"'
check "container removal still logged after a failure is not needed before it starts" '! grep -q "^docker run" "$T/log"'

fresh_env
out="$(restore_check)"; rc=$?
check "restore-check fails on an empty remote" '[ $rc -eq 1 ] && echo "$out" | grep -q "no backup object"'

# 6. Upload failure is an error, not a silent success.
fresh_env
FAKE_FAIL=copyto OFFSITE_ENABLE=1 offsite >/dev/null; rc=$?
check "failed upload exits 1" '[ $rc -eq 1 ]'

# 7. FRESH=1 takes a new dump through backup-db.sh first and uses it.
fresh_env
touch -d '2 days ago' "$T/b/abc123.sql.gz"
FRESH=1 BACKUP_DB_SCRIPT="$T/bin/fake-backup-db.sh" offsite >/dev/null; rc=$?
check "FRESH=1 calls backup-db.sh with a hex id" '[ $rc -eq 0 ] && grep -qE "^backup-db [0-9a-f]+$" "$T/log"'

# 8. Missing or broken dump stops the run.
fresh_env
rm "$T/b/abc123.sql.gz"
offsite >/dev/null; rc=$?
check "no dump exits 1" '[ $rc -eq 1 ]'
fresh_env
printf 'not gzip' > "$T/b/abc123.sql.gz"
offsite >/dev/null; rc=$?
check "corrupt dump exits 1" '[ $rc -eq 1 ]'

# 9. Retention. 40 daily objects 2026-11-04..2026-12-13 plus today's run on 2026-12-14 (a Monday).
#    Expected survivors, counted by hand: Dec 1..14 (14 daily), the last day of each older ISO
#    week Nov 8, 15, 22, 29 (weekly), Nov 30 (monthly) = 19. Foreign files stay.
fresh_env
d=$(date -d 2026-11-04 +%s)
for i in $(seq 0 39); do
  n="pos-$(date -d "@$((d + i * 86400))" +%Y%m%d)T031500Z.sql.gz.age"
  : > "$T/remote/$n"; : > "$T/remote/$n.sha256"; : > "$T/remote/$n.counts"
done
echo keep > "$T/remote/notes.txt"
OFFSITE_ENABLE=1 OFFSITE_NOW=20261214T031500Z offsite >/dev/null; rc=$?
objs="$(ls "$T/remote" | grep -cE '^pos-[0-9]{8}T[0-9]{6}Z\.sql\.gz\.age$')"
check "retention leaves exactly 19 objects" '[ $rc -eq 0 ] && [ "$objs" -eq 19 ]'
for keep in 20261214 20261201 20261130 20261129 20261122 20261115 20261108; do
  check "retention keeps $keep" '[ -e "$T/remote/pos-${keep}T031500Z.sql.gz.age" ]'
done
for gone in 20261128 20261120 20261109 20261104; do
  check "retention prunes $gone with its sidecars" '[ ! -e "$T/remote/pos-${gone}T031500Z.sql.gz.age" ] && [ ! -e "$T/remote/pos-${gone}T031500Z.sql.gz.age.sha256" ] && [ ! -e "$T/remote/pos-${gone}T031500Z.sql.gz.age.counts" ]'
done
check "retention leaves foreign files alone" '[ -e "$T/remote/notes.txt" ]'

# 10. Dry run never prunes.
fresh_env
: > "$T/remote/pos-20200101T000000Z.sql.gz.age"
offsite >/dev/null
check "dry run does not touch the remote" '[ -e "$T/remote/pos-20200101T000000Z.sql.gz.age" ] && ! grep -q "^rclone" "$T/log"'

echo
if [ "$FAILS" -eq 0 ]; then echo "all offsite-backup tests passed"; else echo "$FAILS test(s) failed"; exit 1; fi
