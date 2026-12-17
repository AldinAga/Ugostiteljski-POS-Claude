#!/usr/bin/env bash
# Restore drill for the OFFSITE copy. Runs on the OWNER'S machine (or any machine with docker,
# rclone and age), NEVER on the NAS: it needs the private age key.
#
#   AGE_IDENTITY_FILE=/path/to/key.txt OFFSITE_REMOTE=b2pos:pos-backup/prod offsite-restore-check.sh
#
# Steps: download the newest object (or OBJECT=<name>), check its sha256, decrypt with the private
# key you pass in (the key is only read, never copied), restore into a throwaway
# postgres:16-alpine container with a unique name, run infrastructure/backup/restore-drill-checks.sql,
# and compare the row count of every key table with the counts recorded when the backup was made.
# The container and all decrypted files are removed on exit, success or not.
# Exit 0 only when every check passed; exit 1 otherwise.
#
# Overrides, for tests only: DOCKER, RCLONE, AGE, SHA256SUM, CHECKS_SQL, PG_IMAGE.
set -euo pipefail
umask 077

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DOCKER="${DOCKER:-docker}"
RCLONE="${RCLONE:-rclone}"
AGE="${AGE:-age}"
SHA256SUM="${SHA256SUM:-sha256sum}"
CHECKS_SQL="${CHECKS_SQL:-$HERE/../backup/restore-drill-checks.sql}"
PG_IMAGE="${PG_IMAGE:-postgres:16-alpine}"
OBJ_RE='^pos-[0-9]{8}T[0-9]{6}Z\.sql\.gz\.age$'

die() { echo "   restore-check: FAILED: $*" >&2; exit 1; }

REMOTE="${OFFSITE_REMOTE:-}"
case "$REMOTE" in *:*) ;; *) die "OFFSITE_REMOTE must look like <rclone-remote>:<bucket>/<path>" ;; esac
REMOTE="${REMOTE%/}"
IDENT="${AGE_IDENTITY_FILE:-}"
[ -n "$IDENT" ] && [ -s "$IDENT" ] || die "AGE_IDENTITY_FILE must point to the private age key"
[ -s "$CHECKS_SQL" ] || die "$CHECKS_SQL not found"
for c in "$DOCKER" "$RCLONE" "$AGE" "$SHA256SUM"; do command -v "$c" >/dev/null || die "$c not found"; done

NAME="pos-offsite-check-$$-$(date +%s)"
TMP="$(mktemp -d)"
cleanup() { "$DOCKER" rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$TMP"; }
trap cleanup EXIT

OBJ="${OBJECT:-}"
if [ -z "$OBJ" ]; then
  OBJ="$("$RCLONE" lsf "$REMOTE" --files-only | grep -E "$OBJ_RE" | sort | tail -n 1 || true)"
fi
printf '%s' "$OBJ" | grep -qE "$OBJ_RE" || die "no backup object found on $REMOTE"
echo "   restore-check: using $OBJ"

for f in "$OBJ" "$OBJ.sha256" "$OBJ.counts"; do
  "$RCLONE" copyto "$REMOTE/$f" "$TMP/$f" || die "download of $f failed"
done
( cd "$TMP" && "$SHA256SUM" -c "$OBJ.sha256" >/dev/null ) || die "sha256 mismatch: the downloaded object is damaged"
grep -q '^tenants ' "$TMP/$OBJ.counts" || die "counts file has no tenants line"

"$AGE" -d -i "$IDENT" -o "$TMP/dump.sql.gz" "$TMP/$OBJ" || die "decryption failed (wrong private key?)"
gzip -t "$TMP/dump.sql.gz" || die "decrypted file is not valid gzip"

# No published port: the scratch database is reachable only through docker exec.
"$DOCKER" run -d --name "$NAME" -e POSTGRES_PASSWORD=drill -e POSTGRES_DB=drill "$PG_IMAGE" >/dev/null || die "could not start $PG_IMAGE"
ready=0
for _ in $(seq 1 60); do
  # The image starts a temporary server first; wait for the real one.
  # Into a variable, not `| grep -q`: grep exits early and pipefail would turn the SIGPIPE into "not ready".
  logs="$("$DOCKER" logs "$NAME" 2>&1 || true)"
  if [[ "$logs" == *'init process complete; ready for start up'* ]] \
    && "$DOCKER" exec "$NAME" pg_isready -U postgres -d drill >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
[ "$ready" = 1 ] || die "scratch postgres did not become ready in 60 s"
PSQL=("$DOCKER" exec -i "$NAME" psql -U postgres -d drill -v ON_ERROR_STOP=1 -q)

# The dump sets owners (ALTER ... OWNER TO <app user>); create those roles in the scratch server.
for role in $(gzip -dc "$TMP/dump.sql.gz" | grep -oE '^ALTER .* OWNER TO [A-Za-z0-9_]+;' | sed -E 's/.* OWNER TO ([A-Za-z0-9_]+);/\1/' | sort -u); do
  [ "$role" = postgres ] && continue
  "${PSQL[@]}" -c "CREATE ROLE $role SUPERUSER" < /dev/null || die "could not create role $role"
done

gzip -dc "$TMP/dump.sql.gz" | "${PSQL[@]}" >/dev/null || die "psql restore failed"
"${PSQL[@]}" < "$CHECKS_SQL" >/dev/null || die "restore-drill-checks.sql failed"

bad=0
while read -r table expected; do
  case "$table" in *[!a-z0-9_]* | '') die "bad table name in counts file" ;; esac
  actual="$("$DOCKER" exec "$NAME" psql -U postgres -d drill -tAc "SELECT count(*) FROM public.$table" | tr -d '[:space:]')"
  if [ "$actual" = "$expected" ]; then
    echo "   restore-check: $table $actual rows, matches the backup"
  else
    echo "   restore-check: $table has $actual rows, the backup recorded $expected" >&2; bad=1
  fi
done < "$TMP/$OBJ.counts"
[ "$bad" = 0 ] || die "row counts differ from the backup"
echo "   restore-check: OK ($OBJ restored and verified; scratch container removed)"
