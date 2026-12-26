#!/usr/bin/env bash
# Test backup-prod.sh i restore-check.sh sa LAZNIM docker, age, rclone, flock, df i stat (bez dockera, mreze i NAS-a).
#   bash infrastructure/production/backup-prod.test.sh              sve scenarije + mutacije
#   bash infrastructure/production/backup-prod.test.sh <scenario>   jedan scenario (koristi ga mutacioni deo)
#   SKIP_MUTANTS=1 bash ...                                        bez mutacija
# Sta dokazuje: plaintext dump nikad ne dodiruje disk (laznu alati u svakom pozivu traze fajl sa PGDMP magic-om pod
# BACKUP_DIR), pg_dump se pokrece JEDNOM, pg_restore dobija iste bajtove kroz cev, odbijanja (mod, vlasnik, lock,
# slobodno mesto, privatni kljuc, remote bez dvotacke, los TOC, los age header, neuspeh pg_dump/docker cp), retencija,
# tajne nisu u argv ni u logu. MUTACIJE: svaki red tabele kvari KOPIJU backup-prod.sh i odgovarajuci scenario MORA da padne.
# Sta NE dokazuje: da pravi age, rclone, pg_dump i DSM rade kao lazni (age je ROT13 sa zaglavljem). To dokazuju prvi
# pravi backup i restore-check.sh koji pokrece vlasnik.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="${BACKUP_SCRIPT:-$HERE/backup-prod.sh}"
RESTORE="${RESTORE_SCRIPT:-$HERE/restore-check.sh}"
WANT="${1:-all}"
FAIL=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; FAIL=1; }
SECRET="SECRETVALUE-sentinel-7f3a91"
RCPT="age1abc0123456789abcdefghijklmnopqrstuvwxyz"
IDENT="AGE-SECRET-KEY-abc0123456789abcdefghijklmnopqrstuvwxyz"

setup() { # pravi svez svet u $T; $1 = dodatni env za backup.env
  T="$(mktemp -d)"; FAKE="$T/fake"; BIN="$T/bin"; BACKUP_DIR="$T/backups"
  mkdir -p "$FAKE/remote" "$BIN" "$FAKE/uploads_src/uploads" "$BACKUP_DIR"
  echo "photo-bytes" > "$FAKE/uploads_src/uploads/a.jpg"
  printf 'JWT_SECRET=%s\n' "$SECRET" > "$T/prod.env"
  printf '%s\n' "# javni kljuc" "$RCPT" > "$T/rcpt.txt"
  cat > "$T/backup.env" <<EOF
PG_CONTAINER=pg
PG_DB=db
PG_USER=u
API_CONTAINER=api
PROD_ENV_FILE=$T/prod.env
AGE_RECIPIENTS_FILE=$T/rcpt.txt
RCLONE_REMOTE=${REMOTE_OVERRIDE:-gdrive:pos}
BACKUP_DIR=$BACKUP_DIR
DF_PATH=$T
${1:-}
EOF
  mkdir -p "$T/tmp"
  # plaintext (dump ili tajna) bilo gde u svetu osim u ulazima, ne samo pod BACKUP_DIR
  cat > "$BIN/scan" <<'EOF'
#!/bin/sh
T=$(dirname "$BACKUP_DIR")
find "$T" -type f ! -path "$T/bin/*" ! -path "$T/fake/*" ! -path "$T/prod.env" ! -path "$T/app.env" \
  -exec grep -l -e PGDMP -e SECRETVALUE {} + >> "$FAKE/plaintext.seen" 2> /dev/null
exit 0
EOF
  cat > "$BIN/docker" <<'EOF'
#!/bin/sh
echo "$*" >> "$FAKE/docker.log"
scan
case "$*" in
  *pg_dump*) [ -z "${FAKE_DUMP_FAIL:-}" ] || [ "$FAKE_DUMP_FAIL" = late ] || exit 1
    printf 'PGDMP'; head -c 100000 /dev/zero | tr '\0' x; [ "${FAKE_DUMP_FAIL:-}" != late ] || exit 1 ;;
  *pg_restore*) first=$(head -c 5); if [ "$first" != PGDMP ]; then cat > /dev/null; echo "not a dump" >&2; exit 1; fi
    for t in tenants employees orders; do [ "$t" = "${FAKE_TOC_MISSING:-}" ] || echo "1; 0 0 TABLE DATA public $t postgres"; done
    case "$*" in *"&& cat"*) cat > /dev/null ;; esac; exit "${FAKE_TOC_RC:-0}" ;;
  cp*) [ -z "${FAKE_CP_FAIL:-}" ] || [ "$FAKE_CP_FAIL" = late ] || exit 1
    tar -C "$FAKE/uploads_src" -cf - uploads; [ "${FAKE_CP_FAIL:-}" != late ] || exit 1 ;;
esac
EOF
  cat > "$BIN/pg_restore" <<'EOF'
#!/bin/sh
first=$(head -c 5); [ "$first" = PGDMP ] || { cat > /dev/null; echo "not a dump" >&2; exit 1; }
for t in tenants employees orders; do [ "$t" = "${FAKE_TOC_MISSING:-}" ] || echo "1; 0 0 TABLE DATA public $t postgres"; done
exit "${FAKE_PGRESTORE_RC:-0}"
EOF
  cat > "$BIN/age" <<'EOF'
#!/bin/sh
echo "$*" >> "$FAKE/age.log"
scan
dec=0; out=; rcpt=; id=; in=
while [ $# -gt 0 ]; do
  case $1 in -d) dec=1; shift ;; -R) rcpt=$2; shift 2 ;; -i) id=$2; shift 2 ;; -o) out=$2; shift 2 ;; *) in=$1; shift ;; esac
done
rot() { tr 'A-Za-z' 'N-ZA-Mn-za-m'; }
if [ $dec = 1 ]; then
  sec=$(cat); want="age1$(printf '%s' "$sec" | sed 's/^AGE-SECRET-KEY-//')"
  [ "$(sed -n 2p "$in")" = "-> X25519 $want" ] || { echo "no identity matched" >&2; exit 1; }
  # Kao pravi age: plaintext tece odmah, a odsecen fajl (bez zavrsnog bloka) daje neuspeh tek na kraju.
  [ "$(tail -c 6 "$in")" = AGEEND ] || { tail -n +3 "$in" | rot; echo "unexpected EOF" >&2; exit 1; }
  tail -n +3 "$in" | head -c -6 | rot
else
  # Ulazni fajl bi znacio da je plaintext stajao na disku; sve mora da stigne kroz stdin (cev).
  [ -z "$in" ] || echo "FILEINPUT $in" >> "$FAKE/age.bad"
  r=$(grep '^age1' "$rcpt" | head -n 1); [ -n "$r" ] || exit 1
  if [ -n "${FAKE_AGE_BADHEADER:-}" ]; then { echo garbage; cat; } > "$out"; exit 0; fi
  { echo age-encryption.org/v1; echo "-> X25519 $r"; rot; printf AGEEND; } > "$out"
fi
EOF
  cat > "$BIN/rclone" <<'EOF'
#!/bin/sh
cmd=$1; shift
echo "$cmd $*" >> "$FAKE/rclone.log"
scan
mp() { case $1 in gdrive:*) echo "$FAKE/remote/${1#gdrive:}" ;; *) echo "$1" ;; esac; }
incs() { while [ $# -gt 0 ]; do [ "$1" = --include ] && printf '%s\n' "$2"; shift; done; }
case $cmd in
  copy) [ -z "${FAKE_UPLOAD_FAIL:-}" ] || exit 1; [ -z "${FAKE_UPLOAD_SILENT:-}" ] || exit 0; src=$(mp "$1"); dst=$(mp "$2"); shift 2; mkdir -p "$dst"
        for f in $(incs "$@"); do [ -f "$src/$f" ] && cp "$src/$f" "$dst/$f"; done; exit 0 ;;
  check) src=$(mp "$1"); dst=$(mp "$2"); shift 2; for f in $(incs "$@"); do cmp -s "$src/$f" "$dst/$f" || exit 1; done ;;
  lsf) ls -1 "$(mp "$1")" 2> /dev/null | grep -v -e "${FAKE_LSF_HIDE:-@@none@@}" ;;
  deletefile) rm -f "$(mp "$1")" ;;
esac
EOF
  cat > "$BIN/flock" <<'EOF'
#!/bin/sh
[ -z "${FAKE_LOCKED:-}" ]
EOF
  cat > "$BIN/df" <<'EOF'
#!/bin/sh
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
echo "x 100 ${FAKE_DF_USED:-50} 50 ${FAKE_DF_USED:-50}% /"
EOF
  cat > "$BIN/stat" <<'EOF'
#!/bin/sh
# stat -c FORMAT FILE: mod i vlasnik se zadaju laznim vrednostima, jer NTFS pod Git Bash-om ne cuva chmod 600.
fmt=$2; file=$3
case $fmt in
  %a) case "$file" in *"${FAKE_BAD_MODE_FILE:-@@none@@}") echo 644 ;; *) echo 600 ;; esac ;;
  %u) case "$file" in *"${FAKE_BAD_OWNER_FILE:-@@none@@}") echo 99999 ;; *) id -u ;; esac ;;
esac
EOF
  chmod +x "$BIN"/*
  export FAKE BACKUP_DIR
}
run_backup() { # izlaz u $OUT, kod u $RC
  # cd u $T: mutant koji prihvati relativan remote ne sme da ostavi fajlove u repou
  case "$SCRIPT" in /*|?:*) S=$SCRIPT ;; *) S=$PWD/$SCRIPT ;; esac
  OUT="$(cd "$T" && env PATH="$BIN:$PATH" TMPDIR="$T/tmp" BACKUP_ENV="$T/backup.env" sh "$S" 2>&1)"; RC=$?
  env BACKUP_DIR="$BACKUP_DIR" FAKE="$FAKE" sh "$BIN/scan"
}
teardown() { rm -rf "$T"; REMOTE_OVERRIDE=; unset FAKE_DUMP_FAIL FAKE_TOC_MISSING FAKE_AGE_BADHEADER FAKE_CP_FAIL FAKE_UPLOAD_FAIL FAKE_UPLOAD_SILENT FAKE_LOCKED FAKE_DF_USED FAKE_BAD_MODE_FILE FAKE_BAD_OWNER_FILE FAKE_TOC_RC FAKE_PGRESTORE_RC FAKE_LSF_HIDE; }
nothing_uploaded() { [ -z "$(find "$FAKE/remote" -type f 2> /dev/null)" ]; }
no_docker_calls() { [ ! -e "$FAKE/docker.log" ]; }
want() { # ime ocekivani_rc [uslov-funkcija]
  local name=$1 rc=$2 cond=${3:-true}
  if [ "$RC" -eq "$rc" ] && $cond; then ok "$name (rc=$RC)"; else bad "$name (rc=$RC, ocekivano $rc)"; echo "$OUT" | tail -4 | sed 's/^/     /'; fi
}

scenario() { if [ "$WANT" = all ] && [ -n "${ONLY:-}" ]; then return 1; fi; [ "$WANT" = all ] || [ "$WANT" = "$1" ]; }

if scenario happy; then
  setup; run_backup
  want "uspesan backup vraca 0" 0
  n=$(find "$BACKUP_DIR/daily" -name '*.age' | wc -l | tr -d ' '); [ "$n" = 3 ] && ok "tri age fajla u daily (baza, tajne, uploads)" || bad "age fajlova u daily: $n"
  [ ! -s "$FAKE/plaintext.seen" ] && ok "plaintext dump ni tajne nikad nisu bili na disku (van ulaznih fajlova)" || { bad "plaintext je bio na disku"; sort -u "$FAKE/plaintext.seen" | sed 's/^/     /'; }
  [ -z "$(find "$BACKUP_DIR" "$FAKE/remote" -type f -exec grep -l PGDMP {} + 2> /dev/null)" ] && ok "posle rada nijedan fajl ne sadrzi PGDMP" || bad "posle rada postoji fajl sa PGDMP"
  [ ! -s "$FAKE/age.bad" ] && ok "age nikad ne dobija ulazni fajl (sve ide kroz cev)" || bad "age je dobio ulazni fajl: $(cat "$FAKE/age.bad")"
  [ "$(grep -c pg_dump "$FAKE/docker.log")" = 1 ] && ok "pg_dump se pokrece tacno jednom" || bad "pg_dump pokrenut $(grep -c pg_dump "$FAKE/docker.log") puta"
  for f in "$BACKUP_DIR"/daily/*.age; do [ "$(head -c 21 "$f")" = "age-encryption.org/v1" ] || bad "$f nema age zaglavlje"; done
  [ "$(find "$FAKE/remote/pos/daily" -name '*.age' | wc -l | tr -d ' ')" = 3 ] && ok "tri kopije na (lazno) Drive-u" || bad "na Drive-u nema tri kopije"
  [ -z "$(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -name '.work.*')" ] && ok "radni folder je obrisan" || bad "radni folder je ostao"
  if grep -rq "$SECRET" "$FAKE/docker.log" "$FAKE/age.log" "$FAKE/rclone.log" 2> /dev/null || printf '%s' "$OUT" | grep -q "$SECRET"; then bad "tajna je u argv ili logu"; else ok "tajna nije u argv alata ni u izlazu skripte"; fi
  grep -q "$SECRET" "$BACKUP_DIR"/daily/*secrets* && bad "kopija tajni nije sifrovana" || ok "kopija tajni nije citljiva bez dekripcije"
  teardown
fi
if scenario mode; then
  setup "# bad mode"; export FAKE_BAD_MODE_FILE=backup.env; run_backup; want "BACKUP_ENV sa modom 644 se odbija" 1 no_docker_calls; teardown
  setup; export FAKE_BAD_MODE_FILE=prod.env; run_backup; want "prod.env sa modom 644 se odbija" 1 no_docker_calls; teardown
fi
if scenario owner; then
  setup; export FAKE_BAD_OWNER_FILE=backup.env; run_backup; want "BACKUP_ENV koji pripada drugom korisniku se odbija" 1 no_docker_calls; teardown
fi
if scenario lock; then setup; export FAKE_LOCKED=1; run_backup; want "drugo istovremeno pokretanje (flock) se odbija" 1 no_docker_calls; teardown; fi
if scenario space; then setup; export FAKE_DF_USED=95; run_backup; want "malo slobodnog mesta (5% < 10%) se odbija" 1 no_docker_calls; teardown; fi
if scenario dumpfail; then
  setup; export FAKE_DUMP_FAIL=1; run_backup; want "pg_dump koji odmah pada se ne belezi kao uspeh" 1 nothing_uploaded; teardown
  # kasni pad: tok izgleda ispravno (PGDMP + TOC), pa ga hvata samo marker neuspeha pg_dump-a
  setup; export FAKE_DUMP_FAIL=late; run_backup; want "pg_dump koji pukne posle ispravnog pocetka se odbija" 1 nothing_uploaded; teardown
fi
if scenario toc; then setup; export FAKE_TOC_MISSING=orders; run_backup; want "dump bez tabele orders se odbija" 1 nothing_uploaded; teardown; fi
if scenario header; then setup; export FAKE_AGE_BADHEADER=1; run_backup; want "fajl bez age zaglavlja se odbija" 1 nothing_uploaded; teardown; fi
if scenario cpfail; then
  setup; export FAKE_CP_FAIL=1; run_backup; want "docker cp (uploads) koji odmah pada se odbija" 1 nothing_uploaded; teardown
  # kasni pad: tar je pun, pa nijedna druga provera (velicina) ne hvata; samo marker neuspeha docker cp
  setup; export FAKE_CP_FAIL=late; run_backup; want "docker cp koji pukne posle punog tar-a se odbija" 1 nothing_uploaded; teardown
fi
if scenario upfail; then setup; export FAKE_UPLOAD_FAIL=1; run_backup; want "neuspeh uploada se ne belezi kao uspeh" 1; teardown; fi
if scenario silentupload; then setup; export FAKE_UPLOAD_SILENT=1; run_backup; want "upload koji nista ne prenese (rclone check) se odbija" 1; teardown; fi
if scenario privkey; then setup; printf '%s\n' "$IDENT" >> "$T/rcpt.txt"; run_backup; want "privatni kljuc u recipients fajlu se odbija" 1 no_docker_calls; teardown; fi
if scenario remote; then REMOTE_OVERRIDE=pos-bez-dvotacke; setup; run_backup; want "RCLONE_REMOTE bez dvotacke se odbija" 1 no_docker_calls; teardown; fi
if scenario keep; then
  for k in KEEP_DAILY=0 KEEP_WEEKLY=abc KEEP_MONTHLY=-1; do
    setup "$k"; run_backup; want "$k se odbija" 1 no_docker_calls; teardown
  done
fi
if scenario tocrc; then setup; export FAKE_TOC_RC=1; run_backup; want "pg_restore koji pukne posle TOC-a se odbija" 1 nothing_uploaded; teardown; fi
if scenario appenv; then
  setup 'APP_ENV_FILE=$(dirname "$BACKUP_ENV")/app.env'; printf 'X=%s\n' "$SECRET" > "$T/app.env"; run_backup
  want "backup sa app.env vraca 0" 0
  [ "$(find "$FAKE/remote/pos/daily" -name '*secrets-app*.age' | wc -l | tr -d ' ')" = 1 ] && ok "app.env je na Drive-u" || bad "app.env nije na Drive-u"
  [ ! -s "$FAKE/plaintext.seen" ] && ok "app.env nikad nije plaintext na disku" || bad "app.env je bio na disku"
  teardown
  # lazni tar pada samo za app.env
  setup 'APP_ENV_FILE=$(dirname "$BACKUP_ENV")/app.env'; printf 'X=%s\n' "$SECRET" > "$T/app.env"
  printf '#!/bin/sh\ncase "$*" in *app.env*) "%s" "$@"; exit 2 ;; esac\nexec "%s" "$@"\n' "$(command -v tar)" "$(command -v tar)" > "$BIN/tar"; chmod +x "$BIN/tar"
  run_backup; want "tar app.env koji pada obara backup" 1 nothing_uploaded; teardown
fi
if scenario prefix; then
  setup; mkdir -p "$BACKUP_DIR/daily"
  for i in $(seq 1 20); do
    d=$(printf '2020%02d01T000000Z' "$i")
    for p in pos-prod-secrets pos-prod-secrets-app; do : > "$BACKUP_DIR/daily/$p-$d.tar.age"; done
  done
  : > "$BACKUP_DIR/daily/pos-prod-secrets-rucna-kopija.tar.age"
  run_backup; want "backup sa dva prefiksa tajni vraca 0" 0
  s=$(ls "$BACKUP_DIR/daily" | grep -c '^pos-prod-secrets-2.*\.age$'); a=$(ls "$BACKUP_DIR/daily" | grep -c '^pos-prod-secrets-app-2.*\.age$')
  [ "$s" = 14 ] && [ "$a" = 14 ] && ok "svaki prefiks cuva svojih 14" || bad "secrets=$s secrets-app=$a (ocekivano 14 i 14)"
  [ -e "$BACKUP_DIR/daily/pos-prod-secrets-rucna-kopija.tar.age" ] && ok "fajl bez vremenske oznake se ne brise" || bad "obrisan fajl koji nije nasa kopija"
  teardown
fi
if scenario remoteguard; then
  setup; mkdir -p "$FAKE/remote/pos/daily"
  for i in $(seq 1 20); do : > "$FAKE/remote/pos/daily/pos-prod-db-$(printf '2020%02d01T000000Z' "$i").dump.age"; done
  export FAKE_LSF_HIDE="-$(date -u +%Y)"; run_backup; want "backup kad Drive ne pokazuje najnoviju kopiju" 0
  [ "$(ls "$FAKE/remote/pos/daily" | grep -c '^pos-prod-db-2020')" = 20 ] && ok "udaljeno se nista ne brise dok najnovija nije vidljiva" || bad "udaljene kopije obrisane bez potvrde"
  teardown
fi
if scenario retention; then
  setup
  for i in $(seq 1 20); do
    d=$(printf '2020%02d01T000000Z' "$i")
    for dir in "$BACKUP_DIR/daily" "$FAKE/remote/pos/daily"; do mkdir -p "$dir"; : > "$dir/pos-prod-db-$d.dump.age"; : > "$dir/pos-prod-db-$d.dump.age.sha256"; done
  done
  run_backup
  want "backup sa starim kopijama vraca 0" 0
  l=$(ls "$BACKUP_DIR/daily" | grep -c '^pos-prod-db-.*\.dump\.age$'); r=$(ls "$FAKE/remote/pos/daily" | grep -c '^pos-prod-db-.*\.dump\.age$')
  [ "$l" = 14 ] && ok "lokalno ostaje tacno 14 dnevnih kopija baze" || bad "lokalno dnevnih kopija baze: $l"
  [ "$r" = 14 ] && ok "na Drive-u ostaje tacno 14 dnevnih kopija baze" || bad "na Drive-u dnevnih kopija baze: $r"
  ls "$BACKUP_DIR/daily" | grep -q "pos-prod-db-$(date -u +%Y)" && ok "najnovija kopija je sacuvana" || bad "najnovija kopija je obrisana"
  teardown
fi
if scenario restore; then
  setup; run_backup; want "backup za restore proveru" 0
  dbf=$(ls "$BACKUP_DIR"/daily/pos-prod-db-*.dump.age | head -n 1)
  restore() { printf '%s\n' "$1" | env PATH="$BIN:$PATH" TMPDIR="$T/tmp" "${@:3}" sh "$RESTORE" "$2" 2>&1; }
  out=$(restore "$IDENT" "$dbf"); rc=$?
  [ "$rc" -eq 0 ] && ok "restore-check.sh otvara kopiju sa pravim kljucem preko stdin" || { bad "restore-check.sh rc=$rc"; echo "$out" | sed 's/^/     /'; }
  head -c -2000 "$dbf" > "$T/truncated.age"
  out=$(restore "$IDENT" "$T/truncated.age"); rc=$?
  [ "$rc" -ne 0 ] && ok "restore-check.sh pada na odsecenom fajlu (TOC je citljiv, age nije)" || bad "restore-check.sh prihvatio odsecen fajl"
  for t in tenants employees orders; do
    out=$(restore "$IDENT" "$dbf" FAKE_TOC_MISSING="$t"); rc=$?
    [ "$rc" -ne 0 ] && ok "restore-check.sh trazi tabelu $t" || bad "restore-check.sh prosao bez tabele $t"
  done
  out=$(restore "$IDENT" "$dbf" FAKE_PGRESTORE_RC=1); rc=$?
  [ "$rc" -ne 0 ] && ok "restore-check.sh pada kad pg_restore padne" || bad "restore-check.sh zanemario pg_restore"
  [ -z "$(find "$T/tmp" -mindepth 1)" ] && ok "restore-check.sh ne ostavlja nista u TMPDIR" || bad "restore-check.sh ostavio fajlove u TMPDIR"
  out=$(restore "AGE-SECRET-KEY-wrongwrongwrong" "$dbf"); rc=$?
  [ "$rc" -ne 0 ] && ok "restore-check.sh ne otvara kopiju sa pogresnim kljucem (lazni age)" || bad "restore-check.sh otvorio kopiju pogresnim kljucem"
  # Jedino dozvoljeno pominjanje je zastita koja ODBIJA privatni kljuc u recipients fajlu (grep -i ...).
  if grep -rq "AGE-SECRET-KEY" "$BACKUP_DIR" 2> /dev/null || grep -h "AGE-SECRET-KEY" "$HERE/backup-prod.sh" | grep -vq "grep -i"; then bad "privatni kljuc se pominje u backup skripti ili kopijama"; else ok "backup-prod.sh pominje privatni kljuc samo u zastiti koja ga odbija"; fi
  grep -Eq 'age -d|AGE_IDENTITY|-i -' "$HERE/backup-prod.sh" && bad "backup-prod.sh dekriptuje ili cita identitet" || ok "backup-prod.sh nikad ne dekriptuje ni cita identitet"
  teardown
fi

# ---------- mutacije ----------
# Red: ime | scenario | sed izraz. Kopija backup-prod.sh se kvari, scenario se pusta, MORA da padne.
MUTANTS=(
  'plaintext dump se tee-uje u fajl|happy|s#| tee "\$TMP/toc.fifo" |#| tee "$TMP/db.dump" "$TMP/toc.fifo" |#'
  'mod 600 se ne proverava|mode|s#\[ "\$(stat -c %a "\$1")" = 600 \] || fail#true || fail#'
  'vlasnik se ne proverava|owner|s#\[ "\$(stat -c %u "\$1")" = "\$(id -u)" \] || fail#true || fail#'
  'flock se ne proverava|lock|s#flock -n 9 || fail#true || fail#'
  'slobodno mesto se ne proverava|space|s#\[ \$((100 - used)) -ge "\$MIN_FREE_PERCENT" \] || fail#true || fail#'
  'TOC se ne proverava|toc|s#grep "TABLE DATA public \$t " "\$TMP/toc.txt" > /dev/null || fail#true || fail#'
  'age zaglavlje se ne proverava|header|s#\[ "\$(head -c 21 "\$TMP/\$n")" = "age-encryption.org/v1" \] || fail#true || fail#'
  'neuspeh pg_dump se ignorise|dumpfail|s#\[ ! -e "\$TMP/dump_failed" \] || fail "pg_dump failed"#true#'
  'neuspeh docker cp se ignorise|cpfail|s#\[ ! -e "\$TMP/up_failed" \] || fail#true || fail#'
  'retencija pogresno za jedan|retention|s#tail -n +"\$((\$1 + 1))"#tail -n +"$(($1))"#'
  'privatni kljuc u recipients se ne odbija (obe zastite uklonjene)|privkey|s#if grep -i .AGE-SECRET-KEY. "\$AGE_RECIPIENTS_FILE" > /dev/null; then#if false; then#;s#if grep -v .^age1\[a-z0-9\]\*\$. "\$TMP/rcpt" > /dev/null; then#if false; then#'
  'remote bez dvotacke prolazi|remote|s#\*) fail "RCLONE_REMOTE must#*) true "RCLONE_REMOTE must#'
  'neuspeh uploada i provera kopije se ignorisu|upfail|s#\("\$RCLONE" copy .*\) || fail "upload of \$n to \$t failed"#\1 || true#;s#\("\$RCLONE" check .*\) || fail "remote copy of \$n in \$t differs from local"#\1 || true#'
  'KEEP_* se ne proverava|keep|s#|| fail "KEEP_#|| true "KEEP_#'
  'tajne idu i na disk van BACKUP_DIR|happy|s#^log "archive secrets"$#cp "$PROD_ENV_FILE" "$(dirname "$BACKUP_DIR")/tmp/kopija"#'
  'tajne idu na disk u BACKUP_DIR|happy|s#^log "archive secrets"$#cp "$PROD_ENV_FILE" "$TMP/plain"#'
  'toc_rc se ne proverava|tocrc|s#\[ "\$toc_rc" -eq 0 \] || fail#true || fail#'
  'neuspeh tar app.env se ignorise|appenv|s#\[ ! -e "\$TMP/app_failed" \] || fail#true || fail#'
  'retencija mesa prefikse|prefix|/^old_backups()/s#-\[0-9\].*Z#-.*#'
  'udaljeno se brise bez vidljive najnovije|remoteguard|s#^      continue$#      :#'
  'udaljeno brisanje ne radi|retention|s#"\$RCLONE" deletefile "\$RCLONE_REMOTE/\$t/\$old" #true #'
  'restore: status age se ignorise|restore|s#\[ ! -e "\$tmp/age_failed" \] ||#true ||#'
  'restore: tabele se ne proveravaju|restore|s#grep "TABLE DATA public \$t " > /dev/null ||#cat > /dev/null ||#'
  'restore: status pg_restore se ignorise|restore|s#exit "\$rc"; }#exit 0; }#'
  'rclone check se ne proverava|silentupload|s#\("\$RCLONE" check .*\) || fail "remote copy of \$n in \$t differs from local"#\1 || true#'
)
if [ "$WANT" = all ] && [ -z "${SKIP_MUTANTS:-}" ] && [ -z "${BACKUP_SCRIPT:-}${RESTORE_SCRIPT:-}" ]; then
  M="$(mktemp -d)"; caught=0
  for m in "${MUTANTS[@]}"; do
    name="${m%%|*}"; rest="${m#*|}"; scen="${rest%%|*}"; expr="${rest#*|}"
    # ONLY=<deo imena> pokrece samo odgovarajuce mutante (brza ponovna provera)
    if [ -n "${ONLY:-}" ]; then case "$name" in *"$ONLY"*) ;; *) continue ;; esac; fi
    src="$HERE/backup-prod.sh"; var=BACKUP_SCRIPT
    case "$name" in restore:*) src="$HERE/restore-check.sh"; var=RESTORE_SCRIPT ;; esac
    sed "$expr" "$src" > "$M/mutant.sh"
    if cmp -s "$src" "$M/mutant.sh"; then bad "mutacija '$name' nije promenila fajl (izraz ne pogadja)"; continue; fi
    if env "$var=$M/mutant.sh" bash "$0" "$scen" > "$M/out.txt" 2>&1; then
      bad "MUTANT PROSAO (test ga ne hvata): $name"
    else caught=$((caught + 1)); ok "mutant pao: $name"; fi
  done
  rm -rf "$M"
  echo "mutanti: $caught/${#MUTANTS[@]} uhvaceno"
fi
exit "$FAIL"
