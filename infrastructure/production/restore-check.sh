#!/bin/sh
# Dokaz da se sifrovana kopija baze stvarno otvara. POKRECE GA SAMO VLASNIK, na svom racunaru (ne na NAS-u i ne
# Claude): privatni age kljuc nikad ne napusta njegov racunar i ulazi kroz stdin, ne kroz argv ni fajl na NAS-u.
#   sh restore-check.sh pos-prod-db-YYYYMMDDTHHMMSSZ.dump.age < /putanja/do/privatnog-kljuca.txt
# Potrebni su age i pg_restore (PostgreSQL klijent 16). Dump se nigde ne upisuje: age -d ide pravo u pg_restore -l.
# pg_restore -l cita samo TOC na pocetku, pa odsecen fajl otkriva jedino status age-a. POSIX sh nema pipefail: status
# se prenosi praznim markerom, a ostatak toka se procita (cat) da age stigne do kraja fajla.
# Izlaz 0 samo ako age desifruje CEO fajl i TOC sadrzi podatke tabela tenants, employees i orders.
set -eu
[ $# -eq 1 ] || { echo "usage: sh restore-check.sh <pos-prod-db-....dump.age> < private-key-file" >&2; exit 2; }
[ -f "$1" ] || { echo "restore-check: $1 is not a file" >&2; exit 1; }
command -v "${AGE:-age}" > /dev/null 2>&1 || { echo "restore-check: age is not installed" >&2; exit 1; }
command -v "${PG_RESTORE:-pg_restore}" > /dev/null 2>&1 || { echo "restore-check: pg_restore is not installed" >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
toc=$({ "${AGE:-age}" -d -i - "$1" || : > "$tmp/age_failed"; } | { rc=0; "${PG_RESTORE:-pg_restore}" -l || rc=$?; cat > /dev/null; exit "$rc"; }) || { echo "restore-check: pg_restore cannot read the backup" >&2; exit 1; }
[ ! -e "$tmp/age_failed" ] || { echo "restore-check: age cannot decrypt the whole file (wrong key, damaged or truncated)" >&2; exit 1; }
for t in tenants employees orders; do
  printf '%s\n' "$toc" | grep "TABLE DATA public $t " > /dev/null || { echo "restore-check: no TABLE DATA entry for $t" >&2; exit 1; }
done
echo "restore-check: OK ($1 opens and lists tenants, employees, orders)"
