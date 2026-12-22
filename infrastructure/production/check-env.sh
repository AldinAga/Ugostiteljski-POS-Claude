#!/bin/sh
# Provera okruzenja pri startu produkcionog cloud-api i cloud-worker kontejnera.
# Poziva se kao `sh /check-env.sh api` ili `sh /check-env.sh worker`, pre `node migrate.js`.
# Odbija start (izlaz 1) i ispisuje SVE nalaze; poruka imenuje promenljivu i nikad ne ispisuje njenu vrednost.
#
# Sta aplikacija vec proverava sama (ovde se ne duplira, a ostaje kao druga linija odbrane):
#   - PIN_LOOKUP_KEY (>= 32 znaka) i JWT_SECRET: config.schema.ts i auth.module.ts;
#   - CSRF_SECRET, GUEST_QR_SECRET, EMPLOYEE_ASSERTION_PRIVATE_KEY (neprazni u produkciji): bootstrap/resolve-secrets.ts;
#   - CENTRAL_ADMIN_ALLOW_INSECURE=1 uz NODE_ENV/APP_ENV=production: parent-link.config.ts.
# Aplikacija NE proverava REDIS_URL (bez njega radi sa noop redom), LEGACY_PIN_LOGIN_ENABLED, DEMO_*, duzinu ni
# slabost tajni, a cloud-worker nema nijednu proveru. Zato je ova skripta potrebna.
# Imena su proverena u kodu (origin/master): DEMO_ADMIN_TOKEN, DEMO_MAIL_ALLOWLIST, LEGACY_PIN_LOGIN_ENABLED i
# CENTRAL_ADMIN_ALLOW_INSECURE postoje. REQUIRE_REDIS postoji samo u testovima radnika, a BILLING_* i SEF_* nema
# nigde u apps/ i packages/, pa se ne proveravaju (ne izmisljamo imena).
# NODE_ENV i APP_ENV moraju biti production: tek tada demo seed odbija rad (database/seed-guard.ts) i
# CENTRAL_ADMIN_ALLOW_INSECURE se odbija u aplikaciji.
# Duzina >= 32 i broj razlicitih znakova su POLITIKA ovog stacka (tajne se prave kao hex od 48 znakova), ne zahtev koda.
# Radnik (worker) ne dobija JWT_SECRET ni PIN_LOOKUP_KEY, pa se obavezna imena razlikuju po ulozi.
set -u

role=${1:-}
case $role in
  api) secrets="JWT_SECRET CSRF_SECRET GUEST_QR_SECRET PIN_LOOKUP_KEY INTERNAL_JOB_TOKEN EMPLOYEE_ASSERTION_PRIVATE_KEY" ;;
  worker) secrets="INTERNAL_JOB_TOKEN" ;;
  *) echo "check-env: usage: check-env.sh api|worker" >&2; exit 2 ;;
esac

bad=0
fail() { echo "check-env: REFUSING TO START ($role): $1" >&2; bad=1; }
# Vrednost promenljive ciji je naziv u $1 (nazivi su fiksna lista iz ovog fajla, ne spoljni ulaz).
val() { eval "printf '%s' \"\${$1:-}\""; }

# Okruzenje: oba moraju biti tacno production.
for n in NODE_ENV APP_ENV; do
  [ "$(val "$n")" = production ] || fail "$n must be exactly production"
done

# Obavezne neprazne adrese.
[ -n "$(val DATABASE_URL)" ] || fail "DATABASE_URL is required and is empty or unset"
[ -n "$(val REDIS_URL)" ] || fail "REDIS_URL is required and is empty or unset"
# Aplikacija se ne spaja kao superkorisnik (postgres-init/10-app-role.sh pravi pos_app).
case $(val DATABASE_URL) in
  postgres://postgres:* | postgresql://postgres:* | postgres://postgres@* | postgresql://postgres@*) fail "DATABASE_URL must not use the postgres superuser" ;;
esac
# Redis mora imati lozinku: redis://:lozinka@host ili redis://korisnik:lozinka@host.
if [ -n "$(val REDIS_URL)" ]; then
  case $(val REDIS_URL) in
    redis://*:?*@* | rediss://*:?*@*) ;;
    *) fail "REDIS_URL must carry a password (redis://:password@host)" ;;
  esac
fi

# Tajne: duzina, razlicitost znakova i poznate slabe vrednosti. Samo vrednosti koje stack sam pravi.
weak() { # $1 = naziv; trazi poznate slabe vrednosti (poredjenje bez velikih slova, i kao deo vrednosti)
  lower=$(printf '%s' "$(val "$1")" | tr 'A-Z' 'a-z')
  case $lower in
    changeme* | *changeme* | password* | *password* | test | test* | dev | dev* | secret | example* | placeholder* | default* | admin | 123456*) return 0 ;;
  esac
  return 1
}
for n in $secrets; do
  v=$(val "$n")
  if [ -z "$v" ]; then fail "$n is required and is empty or unset"; continue; fi
  [ "${#v}" -ge 32 ] || fail "$n must be at least 32 characters"
  distinct=$(printf '%s' "$v" | fold -w1 | sort -u | wc -l | tr -d ' ')
  [ "$distinct" -ge 10 ] || fail "$n has too few distinct characters (low entropy)"
  if weak "$n"; then fail "$n looks like a placeholder or a known weak value"; fi
done

if [ "$role" = api ]; then
  # Izmerena vrednost (README, tabela). 0 znaci da svi klijenti dele jedan IP u throttle-u.
  case $(val TRUST_PROXY_HOPS) in
    [1-9] | [1-9][0-9]) ;;
    *) fail "TRUST_PROXY_HOPS must be a measured whole number >= 1" ;;
  esac
fi

# Zabranjeno u produkciji: svaka neprazna vrednost. Odluka: i CENTRAL_ADMIN_ALLOW_INSECURE=0 se odbija
# (aplikacija priznaje samo '1', ali prisustvo staging zastave u produkciji je znak pogresnog fajla; prazno prolazi).
for n in DEMO_ADMIN_TOKEN DEMO_MAIL_ALLOWLIST CENTRAL_ADMIN_ALLOW_INSECURE; do
  [ -z "$(val "$n")" ] || fail "$n must not be set in production"
done
# Ovde je zabranjena samo vrednost true (aplikacija ga cita kao === 'true').
[ "$(val LEGACY_PIN_LOGIN_ENABLED)" != "true" ] || fail "LEGACY_PIN_LOGIN_ENABLED must not be true in production"

exit "$bad"
