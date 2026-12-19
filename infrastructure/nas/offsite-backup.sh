#!/usr/bin/env bash
# Runs ON THE NAS (cron / Synology Task Scheduler, daily). Sends an encrypted copy of the database
# dump to a remote OUTSIDE the NAS, because backup-db.sh keeps its dumps on the same disk it protects.
#
#   offsite-backup.sh
#
# Steps: pick the newest $BACKUP_DIR/*.sql.gz (or FRESH=1: take a new dump first through
# backup-db.sh), check it, encrypt it with `age` for a PUBLIC key, write a sha256 of the encrypted
# file and a row count of the key tables, upload with `rclone`, verify the upload, then prune the
# remote to 14 daily / 8 weekly / 12 monthly objects.
#
# The private key never touches the NAS. A recipients file that contains an AGE-SECRET-KEY line is
# refused. Nothing but object names and sizes is printed.
#
# Safe by default: unless OFFSITE_ENABLE=1 this is a dry run. It encrypts into a private temp
# directory (so key, dump and tools are really exercised), prints what it WOULD upload or delete,
# deletes the temp files, and never runs rclone. DRY_RUN=1 forces a dry run even with
# OFFSITE_ENABLE=1.
#
# Environment:
#   OFFSITE_REMOTE         rclone path, e.g. b2pos:pos-backup/prod   (required when live)
#   AGE_RECIPIENT_FILE     file with the age public key(s)           (or AGE_RECIPIENT=age1...)
#   OFFSITE_ENABLE         1 = really upload
#   DRY_RUN                1 = never upload (default 1 until OFFSITE_ENABLE=1)
#   FRESH                  1 = take a new dump with backup-db.sh instead of reusing the newest one
#   BACKUP_DIR             default /volume1/ci/pos/backup
#   KEEP_DAILY/KEEP_WEEKLY/KEEP_MONTHLY   default 14 / 8 / 12
#   COUNT_TABLES           tables whose row count is recorded
#
# Overrides, for tests only: AGE, RCLONE, SHA256SUM, BACKUP_DB_SCRIPT, OFFSITE_NOW.
set -euo pipefail
umask 077

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKUP_DIR="${BACKUP_DIR:-/volume1/ci/pos/backup}"
AGE="${AGE:-age}"
RCLONE="${RCLONE:-rclone}"
SHA256SUM="${SHA256SUM:-sha256sum}"
BACKUP_DB_SCRIPT="${BACKUP_DB_SCRIPT:-$HERE/backup-db.sh}"
KEEP_DAILY="${KEEP_DAILY:-14}"
KEEP_WEEKLY="${KEEP_WEEKLY:-8}"
KEEP_MONTHLY="${KEEP_MONTHLY:-12}"
COUNT_TABLES="${COUNT_TABLES:-tenants locations orders order_items payments employees products}"
OBJ_RE='^pos-[0-9]{8}T[0-9]{6}Z\.sql\.gz\.age$'

die() { echo "   offsite: $*" >&2; exit 1; }

# Only an explicit OFFSITE_ENABLE=1 leaves dry-run mode.
if [ "${OFFSITE_ENABLE:-0}" = "1" ] && [ "${DRY_RUN:-0}" != "1" ]; then DRY=0; else DRY=1; fi
if [ "$DRY" = 1 ]; then echo "   offsite: DRY RUN, nothing leaves this machine (set OFFSITE_ENABLE=1 to upload)"; fi

REMOTE="${OFFSITE_REMOTE:-}"
if [ "$DRY" = 0 ]; then
  case "$REMOTE" in *:*) ;; *) die "OFFSITE_REMOTE must look like <rclone-remote>:<bucket>/<path>" ;; esac
  command -v "$RCLONE" >/dev/null || die "rclone not found"
fi
command -v "$AGE" >/dev/null || die "age not found"
command -v "$SHA256SUM" >/dev/null || die "sha256sum not found"
REMOTE="${REMOTE%/}"

[ -d "$BACKUP_DIR" ] || die "$BACKUP_DIR does not exist"
WORK="$BACKUP_DIR/.offsite-work"
LOCK="$BACKUP_DIR/.offsite.lock"
mkdir "$LOCK" 2>/dev/null || die "another run holds $LOCK (remove it if no run is active)"
cleanup() { rm -rf "$WORK"; rmdir "$LOCK" 2>/dev/null || true; }
trap cleanup EXIT
rm -rf "$WORK"; mkdir -m 700 "$WORK"

# Recipient: public key only.
if [ -n "${AGE_RECIPIENT_FILE:-}" ]; then
  RFILE="$AGE_RECIPIENT_FILE"
elif [ -n "${AGE_RECIPIENT:-}" ]; then
  RFILE="$WORK/recipients.txt"; printf '%s\n' "$AGE_RECIPIENT" > "$RFILE"
else
  die "set AGE_RECIPIENT_FILE or AGE_RECIPIENT (public key)"
fi
[ -s "$RFILE" ] || die "recipients file $RFILE is missing or empty"
if grep -q 'AGE-SECRET-KEY' "$RFILE"; then die "$RFILE contains a PRIVATE key; only the public key (age1...) belongs on the NAS"; fi
grep -qE '^(age1|ssh-)' "$RFILE" || die "$RFILE has no public key line (age1... or ssh-...)"

# Source dump.
if [ "${FRESH:-0}" = "1" ]; then
  bash "$BACKUP_DB_SCRIPT" "$(printf '%x' "$(date +%s)")" || die "backup-db.sh failed"
fi
# shellcheck disable=SC2012
DUMP="$(ls -1t "$BACKUP_DIR"/*.sql.gz 2>/dev/null | head -n 1 || true)"
[ -n "$DUMP" ] && [ -s "$DUMP" ] || die "no dump in $BACKUP_DIR"
gzip -t "$DUMP" || die "$DUMP is not a valid gzip file"
gzip -dc "$DUMP" | awk '/^-- PostgreSQL database dump$/ { h = 1 } /^-- PostgreSQL database dump complete$/ { t = 1 } END { exit !(h && t) }' \
  || die "$DUMP is empty or incomplete"

TS="${OFFSITE_NOW:-$(date -u +%Y%m%dT%H%M%SZ)}"
OBJ="pos-$TS.sql.gz.age"
printf '%s' "$OBJ" | grep -qE "$OBJ_RE" || die "bad object name $OBJ"

"$AGE" -R "$RFILE" -o "$WORK/$OBJ" "$DUMP" || die "age failed"
[ -s "$WORK/$OBJ" ] || die "age produced an empty file"
( cd "$WORK" && "$SHA256SUM" "$OBJ" > "$OBJ.sha256" ) || die "sha256 failed"

# Row counts of the key tables, read from the COPY blocks of the dump itself: exact for this very
# dump, no database access. offsite-restore-check.sh compares them with the restored database.
gzip -dc "$DUMP" | awk -v tables="$COUNT_TABLES" '
  BEGIN { n = split(tables, t, " "); for (i = 1; i <= n; i++) want["public." t[i]] = 1 }
  cur == "" && /^COPY / { if ($2 in want) { cur = $2; seen[cur] = 1; cnt[cur] = 0 } next }
  /^\\\.$/ { cur = ""; next }
  cur != "" { cnt[cur]++ }
  END { for (i = 1; i <= n; i++) { k = "public." t[i]; if (k in seen) print t[i], cnt[k] } }' > "$WORK/$OBJ.counts"
grep -q '^tenants ' "$WORK/$OBJ.counts" || die "dump has no tenants table data section; not a POS dump"

SIZE="$(wc -c < "$WORK/$OBJ" | tr -d ' ')"
echo "   offsite: $OBJ encrypted ($SIZE bytes), $(cut -d' ' -f1 "$WORK/$OBJ.sha256" | cut -c1-12)... sha256, counts: $(tr '\n' ';' < "$WORK/$OBJ.counts")"

# Prune rule. Input: object names newest first. Output: the names to DELETE. Keeps the newest object
# of each of the last KEEP_DAILY days, KEEP_WEEKLY ISO weeks, KEEP_MONTHLY months that have one.
select_delete() {
  awk -v D="$KEEP_DAILY" -v W="$KEEP_WEEKLY" -v M="$KEEP_MONTHLY" '
    function dn(y, m, d,  era, yoe, doy, doe) {
      y -= (m <= 2); era = int(y / 400); yoe = y - era * 400
      doy = int((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1
      doe = yoe * 365 + int(yoe / 4) - int(yoe / 100) + doy
      return era * 146097 + doe - 719468
    }
    { day = substr($0, 5, 8); mon = substr($0, 5, 6)
      wk = int((dn(substr($0, 5, 4) + 0, substr($0, 9, 2) + 0, substr($0, 11, 2) + 0) + 3) / 7)
      keep = 0
      if (!(day in sd) && nd < D) { sd[day] = 1; nd++; keep = 1 }
      if (!(wk in sw) && nw < W)  { sw[wk] = 1; nw++; keep = 1 }
      if (!(mon in sm) && nm < M) { sm[mon] = 1; nm++; keep = 1 }
      if (!keep) print }'
}

if [ "$DRY" = 1 ]; then
  echo "   offsite: would upload $OBJ, $OBJ.sha256, $OBJ.counts to ${REMOTE:-<OFFSITE_REMOTE not set>}"
  echo "   offsite: would then prune the remote to $KEEP_DAILY daily / $KEEP_WEEKLY weekly / $KEEP_MONTHLY monthly"
  echo "   offsite: dry run finished, temp files removed"
  exit 0
fi

# Sidecars first, the object last: an object on the remote is always complete.
for f in "$OBJ.sha256" "$OBJ.counts" "$OBJ"; do
  "$RCLONE" copyto "$WORK/$f" "$REMOTE/$f" || die "upload of $f failed"
done
REMOTE_SIZE="$("$RCLONE" lsf --format sp --separator ';' "$REMOTE" --files-only 2>/dev/null | awk -F';' -v o="$OBJ" '$2 == o { print $1 }')"
[ "$REMOTE_SIZE" = "$SIZE" ] || die "remote shows size '$REMOTE_SIZE' for $OBJ, expected $SIZE; upload not trusted"
echo "   offsite: uploaded $OBJ ($SIZE bytes) to $REMOTE"

# Prune. Refuses to run when the listing does not contain the object just uploaded.
LIST="$("$RCLONE" lsf "$REMOTE" --files-only | grep -E "$OBJ_RE" | sort -r || true)"
printf '%s\n' "$LIST" | grep -qx "$OBJ" || die "remote listing lacks $OBJ; prune skipped"
RC=0
for old in $(printf '%s\n' "$LIST" | select_delete); do
  if "$RCLONE" deletefile "$REMOTE/$old"; then
    # Sidecars may already be gone; that is not an error.
    "$RCLONE" deletefile "$REMOTE/$old.sha256" 2>/dev/null || true
    "$RCLONE" deletefile "$REMOTE/$old.counts" 2>/dev/null || true
    echo "   offsite: pruned $old"
  else
    echo "   offsite: could not delete $old" >&2; RC=1
  fi
done
exit "$RC"
