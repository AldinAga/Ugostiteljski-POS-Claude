#!/bin/sh
# Provera okruzenja pri startu produkcionog cloud-api i cloud-worker kontejnera.
# Poziva se kao `sh /check-env.sh api` ili `sh /check-env.sh worker`, pre `node migrate.js`.
# Odbija start (izlaz 1) ako je nesto zabranjeno u produkciji ili ako fali obavezna promenljiva.
# Poruka imenuje promenljivu i nikad ne ispisuje njenu vrednost.
#
# Sta aplikacija vec proverava sama (ovde se ne duplira, a ostaje kao druga linija odbrane):
#   - PIN_LOOKUP_KEY i JWT_SECRET: config.schema.ts i auth.module.ts odbijaju start bez njih;
#   - CENTRAL_ADMIN_ALLOW_INSECURE=1 uz NODE_ENV/APP_ENV=production: parent-link.config.ts.
# Aplikacija NE proverava REDIS_URL (bez njega radi sa noop redom), LEGACY_PIN_LOGIN_ENABLED, DEMO_*,
# a cloud-worker nema nijednu od ovih provera. Zato je ova skripta potrebna.
# Radnik (worker) ne dobija JWT_SECRET ni PIN_LOOKUP_KEY, pa se obavezna imena razlikuju po ulozi.
set -u

role=${1:-}
case $role in
  api) required="REDIS_URL PIN_LOOKUP_KEY JWT_SECRET" ;;
  worker) required="REDIS_URL" ;;
  *) echo "check-env: usage: check-env.sh api|worker" >&2; exit 2 ;;
esac

bad=0
fail() { echo "check-env: REFUSING TO START ($role): $1" >&2; bad=1; }
# Vrednost promenljive ciji je naziv u $1 (nazivi su fiksna lista iz ovog fajla, ne spoljni ulaz).
val() { eval "printf '%s' \"\${$1:-}\""; }

for n in $required; do
  [ -n "$(val "$n")" ] || fail "$n is required and is empty or unset"
done

# Zabranjeno u produkciji: svaka neprazna vrednost. Odluka: i CENTRAL_ADMIN_ALLOW_INSECURE=0 se odbija
# (aplikacija priznaje samo '1', ali prisustvo staging zastave u produkciji je znak pogresnog fajla; prazno prolazi).
for n in DEMO_ADMIN_TOKEN DEMO_MAIL_ALLOWLIST CENTRAL_ADMIN_ALLOW_INSECURE; do
  [ -z "$(val "$n")" ] || fail "$n must not be set in production"
done
# Ovde je zabranjena samo vrednost true (aplikacija ga cita kao === 'true').
[ "$(val LEGACY_PIN_LOGIN_ENABLED)" != "true" ] || fail "LEGACY_PIN_LOGIN_ENABLED must not be true in production"

exit "$bad"
