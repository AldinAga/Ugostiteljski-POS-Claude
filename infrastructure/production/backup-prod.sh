#!/bin/sh
# Nocni backup produkcione baze POS-a: pg_dump, sifrovanje age-om za javni kljuc, upload na Google Drive (rclone).
# Po uzoru na Admin Panel PR #84 (infra/production/backup/backup.sh), bez dela za potpisne kljuceve (POS ga nema)
# i sa mesecnim nivoom. NIJE POKRETAN nigde; napisan prema opisu i uzoru, test.sh ovde ga ne pokriva.
#   BACKUP_ENV=/volume1/docker/pos-prod/backup.env sh infrastructure/production/backup-prod.sh
# Pravila:
#  - NAS drzi samo JAVNI kljuc (AGE_RECIPIENTS_FILE). Privatni kljuc ova skripta nikad ne cita ni trazi.
#  - Plaintext dump nikad ne stoji na disku: pg_dump ide kroz cev pravo u age.
#  - Tajne (rclone config, kljucevi) nisu u argv ni u logu; rclone cita RCLONE_CONFIG iz okruzenja.
#  - Odbija rad ako je na /volume1 slobodno manje od MIN_FREE_PERCENT (podrazumevano 10).
#  - Cuvanje: 14 dnevnih, 8 nedeljnih (nedelja), 12 mesecnih (1. u mesecu), lokalno i na Drive-u.
#  - Izlazni kod 0 samo kad je sve uspelo, a neuspeh se nikad ne belezi kao uspeh.
set -eu
umask 077

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }
fail() { log "ERROR: $*" >&2; exit 1; }

BACKUP_ENV=${BACKUP_ENV:-/volume1/docker/pos-prod/backup.env}
[ -r "$BACKUP_ENV" ] || fail "config $BACKUP_ENV is not readable"
# shellcheck disable=SC1090
. "$BACKUP_ENV"
: "${PG_CONTAINER:?set PG_CONTAINER in backup.env}" "${PG_DB:?set PG_DB in backup.env}" "${PG_USER:?set PG_USER in backup.env}"
: "${AGE_RECIPIENTS_FILE:?set AGE_RECIPIENTS_FILE in backup.env}" "${RCLONE_REMOTE:?set RCLONE_REMOTE in backup.env}"
: "${BACKUP_DIR:?set BACKUP_DIR in backup.env}"
DOCKER=${DOCKER:-docker}; RCLONE=${RCLONE:-rclone}; AGE=${AGE:-age}
KEEP_DAILY=${KEEP_DAILY:-14}; KEEP_WEEKLY=${KEEP_WEEKLY:-8}; KEEP_MONTHLY=${KEEP_MONTHLY:-12}
MIN_FREE_PERCENT=${MIN_FREE_PERCENT:-10}; MIN_BACKUP_BYTES=${MIN_BACKUP_BYTES:-1000}
DF_PATH=${DF_PATH:-/volume1}
if [ -n "${RCLONE_CONFIG:-}" ]; then export RCLONE_CONFIG; fi
export RCLONE_ASK_PASSWORD=false

for v in "$KEEP_DAILY" "$KEEP_WEEKLY" "$KEEP_MONTHLY" "$MIN_FREE_PERCENT" "$MIN_BACKUP_BYTES"; do
  printf '%s' "$v" | grep -Eq '^[1-9][0-9]*$' || fail "KEEP_*, MIN_FREE_PERCENT and MIN_BACKUP_BYTES must be whole numbers >= 1"
done
# Bez ':' rclone tumaci remote kao lokalni folder: copy i check prolaze, a na Drive-u nema nicega.
case $RCLONE_REMOTE in *:*) ;; *) fail "RCLONE_REMOTE must look like <remote>:<folder> (for example gdrive:pos-prod-backup)" ;; esac
command -v "$AGE" > /dev/null 2>&1 || fail "age is not installed on this machine"

# Slobodno mesto: df -P daje procenat zauzetog; trazi se najmanje MIN_FREE_PERCENT slobodnog.
used=$(df -P "$DF_PATH" | awk 'NR==2 { gsub("%", "", $5); print $5 }')
case $used in '' | *[!0-9]*) fail "cannot read disk usage of $DF_PATH" ;; esac
free=$((100 - used))
[ "$free" -ge "$MIN_FREE_PERCENT" ] || fail "only ${free}% free on $DF_PATH, needs at least ${MIN_FREE_PERCENT}%"

[ -s "$AGE_RECIPIENTS_FILE" ] || fail "recipients file $AGE_RECIPIENTS_FILE is missing or empty"
if grep -i 'AGE-SECRET-KEY' "$AGE_RECIPIENTS_FILE" > /dev/null; then fail "a PRIVATE key is in $AGE_RECIPIENTS_FILE, remove it"; fi
mkdir -p "$BACKUP_DIR/daily" "$BACKUP_DIR/weekly" "$BACKUP_DIR/monthly"
TMP=$(mktemp -d "$BACKUP_DIR/.work.XXXXXX")
trap 'rc=$?; rm -rf "$TMP"; if [ "$rc" -ne 0 ]; then log "BACKUP FAILED (exit $rc)" >&2; fi; exit "$rc"' EXIT
trap 'exit 143' TERM
trap 'exit 130' INT HUP
tr -d '\r\t ' < "$AGE_RECIPIENTS_FILE" | grep -v '^#' | grep -v '^$' > "$TMP/rcpt" || true
[ -s "$TMP/rcpt" ] || fail "no age1... public recipient in $AGE_RECIPIENTS_FILE"
if grep -v '^age1[a-z0-9]*$' "$TMP/rcpt" > /dev/null; then fail "$AGE_RECIPIENTS_FILE may contain only age1... recipients (and # comment lines)"; fi

TS=$(date -u +%Y%m%dT%H%M%SZ)
NAME="pos-prod-$TS.dump.age"
dump() { "$DOCKER" exec "$PG_CONTAINER" pg_dump -U "$PG_USER" -Fc "$PG_DB"; }

# 1. Citljivost: pg_restore -l cita samo TOC iz cevi ("&& cat" cita ostatak, da pg_dump ne dobije SIGPIPE).
log "dump $PG_DB from $PG_CONTAINER"
( dump || : > "$TMP/dump_failed" ) | "$DOCKER" exec -i "$PG_CONTAINER" sh -c 'pg_restore -l && cat > /dev/null' > "$TMP/toc.txt" || fail "pg_restore cannot read the dump"
[ ! -e "$TMP/dump_failed" ] || fail "pg_dump failed"
for t in tenants employees orders; do
  grep "TABLE DATA public $t " "$TMP/toc.txt" > /dev/null || fail "dump has no TABLE DATA entry for $t"
done
# 2. Sifrovanje drugog pg_dump-a, opet kroz cev; na disku nastaje samo age fajl.
( dump || : > "$TMP/dump_failed2" ) | "$AGE" -R "$TMP/rcpt" -o "$TMP/$NAME" || fail "age failed on the dump"
[ ! -e "$TMP/dump_failed2" ] || fail "pg_dump failed during encryption"
[ "$(head -c 21 "$TMP/$NAME")" = "age-encryption.org/v1" ] || fail "$NAME is not an age file"
[ "$(wc -c < "$TMP/$NAME")" -gt "$MIN_BACKUP_BYTES" ] || fail "$NAME is suspiciously small (<= $MIN_BACKUP_BYTES bytes)"

# 3. Cuvanje: dnevni uvek, nedeljni nedeljom, mesecni 1. u mesecu (UTC).
( cd "$TMP" && sha256sum "$NAME" > "$NAME.sha256" )
mv "$TMP/$NAME" "$TMP/$NAME.sha256" "$BACKUP_DIR/daily/"
tiers=daily
if [ "$(date -u +%u)" = 7 ]; then tiers="$tiers weekly"; cp "$BACKUP_DIR/daily/$NAME" "$BACKUP_DIR/daily/$NAME.sha256" "$BACKUP_DIR/weekly/"; fi
if [ "$(date -u +%d)" = 01 ]; then tiers="$tiers monthly"; cp "$BACKUP_DIR/daily/$NAME" "$BACKUP_DIR/daily/$NAME.sha256" "$BACKUP_DIR/monthly/"; fi
for t in $tiers; do
  log "upload $NAME to $RCLONE_REMOTE/$t"
  "$RCLONE" copy "$BACKUP_DIR/$t" "$RCLONE_REMOTE/$t" --include "$NAME" --include "$NAME.sha256" || fail "upload of $NAME to $t failed"
  "$RCLONE" check "$BACKUP_DIR/$t" "$RCLONE_REMOTE/$t" --one-way --include "$NAME" --include "$NAME.sha256" || fail "remote copy of $NAME in $t differs from local"
done

# 4. Brisanje tek posle potvrdjenog uploada. Najnovija kopija nivoa se nikad ne brise (KEEP >= 1). Ime nosi UTC vreme,
# pa je sortiranje po imenu sortiranje po vremenu. Udaljeno brisanje samo ako je najnovija kopija vidljiva na Drive-u.
old_backups() { grep '^pos-prod-[0-9]\{8\}T[0-9]\{6\}Z\.dump\.age$' | sort -r | tail -n +"$(($1 + 1))"; }
for spec in daily:"$KEEP_DAILY" weekly:"$KEEP_WEEKLY" monthly:"$KEEP_MONTHLY"; do
  t=${spec%%:*}; keep=${spec##*:}
  newest=$(ls -1 "$BACKUP_DIR/$t" | grep '^pos-prod-[0-9]\{8\}T[0-9]\{6\}Z\.dump\.age$' | sort | tail -n 1 || true)
  [ -n "$newest" ] || continue
  ls -1 "$BACKUP_DIR/$t" | old_backups "$keep" | while read -r old; do
    log "prune local $t/$old"
    rm -f "$BACKUP_DIR/$t/$old" "$BACKUP_DIR/$t/$old.sha256"
  done
  listing=$({ "$RCLONE" lsf "$RCLONE_REMOTE/$t" --files-only 2> /dev/null || true; })
  if ! printf '%s\n' "$listing" | grep -Fx "$newest" > /dev/null; then
    log "warning: newest copy of $t is not visible on the remote, remote prune skipped" >&2
    continue
  fi
  printf '%s\n' "$listing" | old_backups "$keep" | while read -r old; do
    log "prune remote $t/$old"
    "$RCLONE" deletefile "$RCLONE_REMOTE/$t/$old" || log "warning: could not delete $t/$old" >&2
    "$RCLONE" deletefile "$RCLONE_REMOTE/$t/$old.sha256" || log "warning: could not delete $t/$old.sha256" >&2
  done
done
log "BACKUP OK $TS"
