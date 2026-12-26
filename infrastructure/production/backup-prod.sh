#!/bin/sh
# Nocni backup produkcije POS-a: tri age-sifrovane kopije za javni kljuc, upload na Google Drive (rclone).
#   1. baza:    jedan pg_dump -Fc kroz cev; tee ga istovremeno daje age-u (sifrovani fajl) i pg_restore -l (provera TOC-a
#               na toku, nad ISTIM bajtovima koji se sifruju). Plaintext dump ne dodiruje disk nigde;
#   2. tajne:   prod.env (i app.env ako je zadat), tar kroz cev u age;
#   3. uploads: tar volumena uploads (docker cp) kroz cev u age.
# Po uzoru na Admin Panel PR #84 (infra/production/backup/backup.sh), bez dela za potpisne kljuceve i sa mesecnim nivoom.
# NIJE POKRETAN nigde; napisan prema opisu i uzoru, proveren samo sh -n.
#   BACKUP_ENV=/volume1/docker/pos-prod/backup.env sh infrastructure/production/backup-prod.sh
# Pravila:
#  - NAS drzi samo JAVNI kljuc (AGE_RECIPIENTS_FILE). Privatni kljuc ova skripta nikad ne cita ni trazi.
#  - Plaintext (dump, tajne, uploads) NIKAD ne dodiruje disk: sve ide kroz cevi i jedan mkfifo (imenovana cev, bez
#    podataka na disku). Na disku su samo age fajlovi i prazni markeri, pa kill -9, nestanak struje i Synology
#    snimci nemaju sta da sacuvaju. Dokaz da se sifrovani fajl otvara je restore-check.sh, koji pokrece VLASNIK
#    sa privatnim kljucem (ova skripta ga nikad ne cita), a TOC provera na toku dokazuje da su sifrovani bajtovi
#    zaista citljiv dump.
#  - Tajne (rclone config, kljucevi, sadrzaj prod.env) nisu u argv ni u logu; rclone cita RCLONE_CONFIG iz okruzenja.
#  - BACKUP_ENV, prod.env i app.env moraju imati mod 600 i pripadati korisniku koji pokrece skriptu, inace se odbija rad.
#  - Zakljucavanje flock-om: dva istovremena pokretanja ne rade.
#  - NEPOTVRDJENO na DSM-u: flock, mkfifo, stat -c %a/%u i df -P (GNU/busybox varijante); prvi pravi pokret to pokazuje.
#  - Odbija rad ako je na /volume1 (DF_PATH) ILI na volumenu BACKUP_DIR slobodno manje od MIN_FREE_PERCENT (podrazumevano 10).
#  - Cuvanje: 14 dnevnih, 8 nedeljnih (nedelja), 12 mesecnih (1. u mesecu), lokalno i na Drive-u.
#  - Izlazni kod 0 samo kad je sve uspelo, a neuspeh se nikad ne belezi kao uspeh.
set -eu
umask 077

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }
fail() { log "ERROR: $*" >&2; exit 1; }
# Mod fajla mora biti tacno 600 (GNU i busybox stat znaju -c %a).
need_600() {
  [ -f "$1" ] || fail "$1 is missing"
  [ "$(stat -c %a "$1")" = 600 ] || fail "$1 must have mode 600"
  [ "$(stat -c %u "$1")" = "$(id -u)" ] || fail "$1 must be owned by the user running the backup"
}

BACKUP_ENV=${BACKUP_ENV:-/volume1/docker/pos-prod/backup.env}
[ -r "$BACKUP_ENV" ] || fail "config $BACKUP_ENV is not readable"
need_600 "$BACKUP_ENV"
# shellcheck disable=SC1090
. "$BACKUP_ENV"
: "${PG_CONTAINER:?set PG_CONTAINER in backup.env}" "${PG_DB:?set PG_DB in backup.env}" "${PG_USER:?set PG_USER in backup.env}"
: "${API_CONTAINER:?set API_CONTAINER in backup.env}" "${PROD_ENV_FILE:?set PROD_ENV_FILE in backup.env}"
: "${AGE_RECIPIENTS_FILE:?set AGE_RECIPIENTS_FILE in backup.env}" "${RCLONE_REMOTE:?set RCLONE_REMOTE in backup.env}"
: "${BACKUP_DIR:?set BACKUP_DIR in backup.env}"
DOCKER=${DOCKER:-docker}; RCLONE=${RCLONE:-rclone}; AGE=${AGE:-age}
UPLOADS_PATH=${UPLOADS_PATH:-/app/uploads}; APP_ENV_FILE=${APP_ENV_FILE:-}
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
need_600 "$PROD_ENV_FILE"
if [ -n "$APP_ENV_FILE" ]; then need_600 "$APP_ENV_FILE"; fi

mkdir -p "$BACKUP_DIR/daily" "$BACKUP_DIR/weekly" "$BACKUP_DIR/monthly"
# Slobodno mesto na oba volumena: df -P daje procenat zauzetog; trazi se najmanje MIN_FREE_PERCENT slobodnog.
for p in "$DF_PATH" "$BACKUP_DIR"; do
  used=$(df -P "$p" | awk 'NR==2 { gsub("%", "", $5); print $5 }')
  case $used in '' | *[!0-9]*) fail "cannot read disk usage of $p" ;; esac
  [ $((100 - used)) -ge "$MIN_FREE_PERCENT" ] || fail "only $((100 - used))% free on $p, needs at least ${MIN_FREE_PERCENT}%"
done

command -v flock > /dev/null 2>&1 || fail "flock is not available"
exec 9> "$BACKUP_DIR/.lock"
flock -n 9 || fail "another backup is running (lock $BACKUP_DIR/.lock)"
# Radni folderi prekinutih pokretanja (lock je nas, pa nijedan nije u upotrebi).
for d in "$BACKUP_DIR"/.work.*; do [ -d "$d" ] && rm -rf "$d"; done
TMP=$(mktemp -d "$BACKUP_DIR/.work.XXXXXX")
toc_pid=
trap 'rc=$?; if [ -n "$toc_pid" ]; then kill "$toc_pid" 2>/dev/null || true; fi; rm -rf "$TMP"; if [ "$rc" -ne 0 ]; then log "BACKUP FAILED (exit $rc)" >&2; fi; exit "$rc"' EXIT
trap 'exit 143' TERM
trap 'exit 130' INT HUP

[ -s "$AGE_RECIPIENTS_FILE" ] || fail "recipients file $AGE_RECIPIENTS_FILE is missing or empty"
if grep -i 'AGE-SECRET-KEY' "$AGE_RECIPIENTS_FILE" > /dev/null; then fail "a PRIVATE key is in $AGE_RECIPIENTS_FILE, remove it"; fi
tr -d '\r\t ' < "$AGE_RECIPIENTS_FILE" | grep -v '^#' | grep -v '^$' > "$TMP/rcpt" || true
[ -s "$TMP/rcpt" ] || fail "no age1... public recipient in $AGE_RECIPIENTS_FILE"
if grep -v '^age1[a-z0-9]*$' "$TMP/rcpt" > /dev/null; then fail "$AGE_RECIPIENTS_FILE may contain only age1... recipients (and # comment lines)"; fi

TS=$(date -u +%Y%m%dT%H%M%SZ)
DB_NAME="pos-prod-db-$TS.dump.age"
SEC_NAME="pos-prod-secrets-$TS.tar.age"
UP_NAME="pos-prod-uploads-$TS.tar.age"

# 1. Baza: jedan pg_dump, tee ga istovremeno salje u age (sifrovani fajl) i u pg_restore -l kroz imenovanu cev (mkfifo,
# bez podataka na disku). "&& cat" cita ostatak dumpa posle TOC-a, da pisac ne dobije SIGPIPE. Ako pg_restore ne moze
# da procita tok, tee pada, pa je sifrovani fajl okrnjen i skripta staje.
log "dump $PG_DB from $PG_CONTAINER"
mkfifo "$TMP/toc.fifo"
( "$DOCKER" exec -i "$PG_CONTAINER" sh -c 'pg_restore -l && cat > /dev/null' < "$TMP/toc.fifo" > "$TMP/toc.txt" ) &
toc_pid=$!
( "$DOCKER" exec "$PG_CONTAINER" pg_dump -U "$PG_USER" -Fc "$PG_DB" || : > "$TMP/dump_failed" ) | tee "$TMP/toc.fifo" | "$AGE" -R "$TMP/rcpt" -o "$TMP/$DB_NAME" || fail "age or tee failed on the dump"
toc_rc=0; wait "$toc_pid" || toc_rc=$?
toc_pid=
[ ! -e "$TMP/dump_failed" ] || fail "pg_dump failed"
[ "$toc_rc" -eq 0 ] || fail "pg_restore cannot read the dump stream"
for t in tenants employees orders; do
  grep "TABLE DATA public $t " "$TMP/toc.txt" > /dev/null || fail "dump has no TABLE DATA entry for $t"
done

# 2. Tajne: tar kroz cev, bez plaintext-a na disku. Putanje u arhivi su samo imena fajlova.
log "archive secrets"
{
  set -- "$(basename "$PROD_ENV_FILE")"
  tar -cf - -C "$(dirname "$PROD_ENV_FILE")" "$1" || : > "$TMP/sec_failed"
} | "$AGE" -R "$TMP/rcpt" -o "$TMP/$SEC_NAME" || fail "age failed on the secrets archive"
[ ! -e "$TMP/sec_failed" ] || fail "tar of prod.env failed"
if [ -n "$APP_ENV_FILE" ]; then
  # Drugi tar ne moze da se nadoveze na prvi kroz istu cev; app.env ide u poseban sifrovani fajl.
  SEC2_NAME="pos-prod-secrets-app-$TS.tar.age"
  { tar -cf - -C "$(dirname "$APP_ENV_FILE")" "$(basename "$APP_ENV_FILE")" || : > "$TMP/app_failed"; } | "$AGE" -R "$TMP/rcpt" -o "$TMP/$SEC2_NAME" || fail "age failed on app.env"
  [ ! -e "$TMP/app_failed" ] || fail "tar of app.env failed"
fi

# 3. Uploads: docker cp u tar na stdout.
log "archive uploads from $API_CONTAINER:$UPLOADS_PATH"
( "$DOCKER" cp "$API_CONTAINER:$UPLOADS_PATH" - || : > "$TMP/up_failed" ) | "$AGE" -R "$TMP/rcpt" -o "$TMP/$UP_NAME" || fail "age failed on uploads"
[ ! -e "$TMP/up_failed" ] || fail "docker cp of uploads failed"

# 4. Provera sifrovanih kopija (zaglavlje age i velicina; prazan ili skracen izlaz ne prolazi).
names="$DB_NAME $SEC_NAME $UP_NAME ${SEC2_NAME:-}"
for n in $names; do
  [ "$(head -c 21 "$TMP/$n")" = "age-encryption.org/v1" ] || fail "$n is not an age file"
  [ "$(wc -c < "$TMP/$n")" -gt "$MIN_BACKUP_BYTES" ] || fail "$n is suspiciously small (<= $MIN_BACKUP_BYTES bytes)"
done

# 5. Cuvanje: dnevni uvek, nedeljni nedeljom, mesecni 1. u mesecu (UTC).
tiers=daily
[ "$(date -u +%u)" != 7 ] || tiers="$tiers weekly"
[ "$(date -u +%d)" != 01 ] || tiers="$tiers monthly"
for n in $names; do
  ( cd "$TMP" && sha256sum "$n" > "$n.sha256" )
  mv "$TMP/$n" "$TMP/$n.sha256" "$BACKUP_DIR/daily/"
  for t in $tiers; do
    [ "$t" = daily ] || cp "$BACKUP_DIR/daily/$n" "$BACKUP_DIR/daily/$n.sha256" "$BACKUP_DIR/$t/"
  done
done
for t in $tiers; do
  for n in $names; do
    log "upload $n to $RCLONE_REMOTE/$t"
    "$RCLONE" copy "$BACKUP_DIR/$t" "$RCLONE_REMOTE/$t" --include "$n" --include "$n.sha256" || fail "upload of $n to $t failed"
    "$RCLONE" check "$BACKUP_DIR/$t" "$RCLONE_REMOTE/$t" --one-way --include "$n" --include "$n.sha256" || fail "remote copy of $n in $t differs from local"
  done
done

# 6. Brisanje tek posle potvrdjenog uploada. Najnovija kopija nivoa se nikad ne brise (KEEP >= 1). Ime nosi UTC vreme,
# pa je sortiranje po imenu sortiranje po vremenu. Udaljeno brisanje samo ako je najnovija kopija vidljiva na Drive-u.
old_backups() { grep "^$2-[0-9]\{8\}T[0-9]\{6\}Z\.$3\$" | sort -r | tail -n +"$(($1 + 1))"; }
prune() { # prefiks, ekstenzija (regex)
  for spec in daily:"$KEEP_DAILY" weekly:"$KEEP_WEEKLY" monthly:"$KEEP_MONTHLY"; do
    t=${spec%%:*}; keep=${spec##*:}
    newest=$(ls -1 "$BACKUP_DIR/$t" | grep "^$1-[0-9]\{8\}T[0-9]\{6\}Z\.$2\$" | sort | tail -n 1 || true)
    [ -n "$newest" ] || continue
    ls -1 "$BACKUP_DIR/$t" | old_backups "$keep" "$1" "$2" | while read -r old; do
      log "prune local $t/$old"
      rm -f "$BACKUP_DIR/$t/$old" "$BACKUP_DIR/$t/$old.sha256"
    done
    listing=$({ "$RCLONE" lsf "$RCLONE_REMOTE/$t" --files-only 2> /dev/null || true; })
    if ! printf '%s\n' "$listing" | grep -Fx "$newest" > /dev/null; then
      log "warning: newest $1 copy of $t is not visible on the remote, remote prune skipped" >&2
      continue
    fi
    printf '%s\n' "$listing" | old_backups "$keep" "$1" "$2" | while read -r old; do
      log "prune remote $t/$old"
      "$RCLONE" deletefile "$RCLONE_REMOTE/$t/$old" || log "warning: could not delete $t/$old" >&2
      "$RCLONE" deletefile "$RCLONE_REMOTE/$t/$old.sha256" || log "warning: could not delete $t/$old.sha256" >&2
    done
  done
}
prune pos-prod-db 'dump\.age'
prune pos-prod-secrets 'tar\.age'
prune pos-prod-uploads 'tar\.age'
prune pos-prod-secrets-app 'tar\.age'
log "BACKUP OK $TS"
