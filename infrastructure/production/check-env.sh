#!/bin/sh
# Provera okruzenja pri startu produkcionog cloud-api i cloud-worker kontejnera.
# Poziva se kao `sh /check-env.sh api` ili `sh /check-env.sh worker`, pre `node migrate.js`.
# Odbija start (izlaz 1) i ispisuje SVE nalaze; poruka imenuje promenljivu i nikad ne ispisuje njenu vrednost.
#
# Sta aplikacija vec proverava sama (ovde se ne duplira, a ostaje kao druga linija odbrane):
#   - PIN_LOOKUP_KEY (>= 32 znaka) i JWT_SECRET: config.schema.ts i auth.module.ts;
#   - CSRF_SECRET, GUEST_QR_SECRET, EMPLOYEE_ASSERTION_PRIVATE_KEY (neprazni u produkciji): bootstrap/resolve-secrets.ts;
#   - DELIVERY_SECRET_ENCRYPTION_KEY (neprazan uz APP_ENV=production, 64 hex znaka): delivery-secret-encryption.service.ts;
#     ovde se hvata pre migrate.js, jer ga aplikacija bacala tek pri podizanju modula, pa je kontejner bio u petlji restarta;
#   - CENTRAL_ADMIN_ALLOW_INSECURE=1 uz NODE_ENV/APP_ENV=production: parent-link.config.ts;
#   - LEGACY_PIN_LOGIN_ENABLED=true i neprazan DEMO_ADMIN_TOKEN uz NODE_ENV/APP_ENV=production: cloud-api,
#     config/production-guard.ts (poziva se iz parseConfig, pa pada svaki start).
# Aplikacija NE proverava REDIS_URL (bez njega radi sa noop redom), DEMO_MAIL_ALLOWLIST, duzinu ni
# slabost tajni, a cloud-worker nema nijednu proveru. Zato je ova skripta potrebna.
# Imena su proverena u kodu (origin/master): DEMO_ADMIN_TOKEN, DEMO_MAIL_ALLOWLIST, LEGACY_PIN_LOGIN_ENABLED i
# CENTRAL_ADMIN_ALLOW_INSECURE postoje. REQUIRE_REDIS postoji samo u testovima radnika, a BILLING_* i SEF_* nema
# nigde u apps/ i packages/, pa se ne proveravaju (ne izmisljamo imena).
# NODE_ENV i APP_ENV moraju biti production: tek tada demo seed odbija rad (database/seed-guard.ts) i
# CENTRAL_ADMIN_ALLOW_INSECURE se odbija u aplikaciji.
# Iste provere vaze i za lozinke iz DATABASE_URL (POS_APP_PASSWORD) i REDIS_URL (REDIS_PASSWORD) i za PROXY_IDENTITY_*.
# Duzina >= 32 i broj razlicitih znakova su POLITIKA ovog stacka (tajne se prave kao hex od 48 znakova), ne zahtev koda.
# Radnik (worker) ne dobija JWT_SECRET ni PIN_LOOKUP_KEY, pa se obavezna imena razlikuju po ulozi.
set -u

role=${1:-}
case $role in
  api) secrets="JWT_SECRET CSRF_SECRET GUEST_QR_SECRET PIN_LOOKUP_KEY INTERNAL_JOB_TOKEN EMPLOYEE_ASSERTION_PRIVATE_KEY DELIVERY_SECRET_ENCRYPTION_KEY" ;;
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
# Tajne: duzina, razlicitost znakova i poznate slabe vrednosti. Samo vrednosti koje stack sam pravi.
weak() { # $1 = vrednost; trazi poznate slabe vrednosti (poredjenje bez velikih slova, i kao deo vrednosti)
  lower=$(printf '%s' "$1" | tr 'A-Z' 'a-z')
  case $lower in
    changeme* | *changeme* | password* | *password* | test | test* | dev | dev* | secret | example* | placeholder* | default* | admin | 123456*) return 0 ;;
  esac
  return 1
}
strong() { # $1 = naziv za poruku, $2 = vrednost
  [ "${#2}" -ge 32 ] || fail "$1 must be at least 32 characters"
  distinct=$(printf '%s' "$2" | fold -w1 | sort -u | wc -l | tr -d ' ')
  [ "$distinct" -ge 10 ] || fail "$1 has too few distinct characters (low entropy)"
  if weak "$2"; then fail "$1 looks like a placeholder or a known weak value"; fi
}
for n in $secrets; do
  v=$(val "$n")
  if [ -z "$v" ]; then fail "$n is required and is empty or unset"; continue; fi
  strong "$n" "$v"
done

# Lozinka iz adrese scheme://korisnik:lozinka@host (prazna adresa je vec prijavljena gore).
url_password() {
  rest=${1#*://}
  case $rest in *@*) rest=${rest%@*} ;; *) rest= ;; esac
  case $rest in *:*) printf '%s' "${rest#*:}" ;; esac
}
[ -z "$(val DATABASE_URL)" ] || strong "POS_APP_PASSWORD (in DATABASE_URL)" "$(url_password "$(val DATABASE_URL)")"
[ -z "$(val REDIS_URL)" ] || strong "REDIS_PASSWORD (in REDIS_URL)" "$(url_password "$(val REDIS_URL)")"

if [ "$role" = api ]; then
  # Kasa je lokalna, pa je POS_WEB identitet opcion; ako je postavljen, vazi ista politika.
  for n in PROXY_IDENTITY_ADMIN_WEB PROXY_IDENTITY_KDS_WEB; do
    if [ -z "$(val "$n")" ]; then fail "$n is required and is empty or unset"; else strong "$n" "$(val "$n")"; fi
  done
  [ -z "$(val PROXY_IDENTITY_POS_WEB)" ] || strong PROXY_IDENTITY_POS_WEB "$(val PROXY_IDENTITY_POS_WEB)"
  # Kljuc za sifrovanje dostavljackih tajni: aplikacija trazi tacno 32 bajta kao 64 hex znaka, inace pada pri startu
  # (delivery-secret-encryption.service.ts) i restart: unless-stopped je vrti u krug. Prazno je vec prijavljeno gore.
  dk=$(val DELIVERY_SECRET_ENCRYPTION_KEY)
  if [ -n "$dk" ]; then
    case $dk in *[!0-9a-fA-F]*) fail "DELIVERY_SECRET_ENCRYPTION_KEY must contain only hex characters (generate 64 with: head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \\n')" ;; esac
    [ "${#dk}" -eq 64 ] || fail "DELIVERY_SECRET_ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes)"
  fi
  # Samo 1 (README, tabela): svaki put do cloud-api ima tacno jedan proxy kome se veruje. 0 znaci da svi klijenti dele
  # jedan IP u throttle-u, a 2 i vise da klijent sam bira request.ip. Ako merenje pokaze drugo, menja se kod, ne broj.
  [ "$(val TRUST_PROXY_HOPS)" = 1 ] || fail "TRUST_PROXY_HOPS must be 1"
fi

# Zabranjeno u produkciji: svaka neprazna vrednost. Odluka: i CENTRAL_ADMIN_ALLOW_INSECURE=0 se odbija
# (aplikacija priznaje samo '1', ali prisustvo staging zastave u produkciji je znak pogresnog fajla; prazno prolazi).
for n in DEMO_ADMIN_TOKEN DEMO_MAIL_ALLOWLIST CENTRAL_ADMIN_ALLOW_INSECURE; do
  [ -z "$(val "$n")" ] || fail "$n must not be set in production"
done
# Ovde je zabranjena samo vrednost true (aplikacija ga cita kao === 'true').
[ "$(val LEGACY_PIN_LOGIN_ENABLED)" != "true" ] || fail "LEGACY_PIN_LOGIN_ENABLED must not be true in production"

exit "$bad"
