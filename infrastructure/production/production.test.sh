#!/usr/bin/env bash
# Test produkcionog stacka, bez dockera i bez NAS-a:
#   bash infrastructure/production/production.test.sh
# Dokazuje: (a) compose nema objavljenih portova, (b) compose ne sadrzi zabranjene promenljive,
# (c) check-env.sh odbija svaku zabranjenu kombinaciju i prihvata ispravnu, bez ispisa vrednosti.
# COMPOSE_FILE i CHECK_ENV se mogu zameniti kopijom sa unesenim kvarom (mutacioni test, vidi README).
# Ogranicenje: (b) vidi samo ovaj fajl; promenljiva koja bi stigla preko env_file vidi se tek u check-env.sh.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
COMPOSE_FILE="${COMPOSE_FILE:-$HERE/docker-compose.yml}"
CHECK_ENV="${CHECK_ENV:-$HERE/check-env.sh}"
FAIL=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; FAIL=1; }

# (a) bilo koji `ports:` kljuc (i u skracenom obliku, uvucen) je kvar; komentari pocinju sa #
if grep -nE '^[[:space:]]*ports[[:space:]]*:' "$COMPOSE_FILE" > /dev/null; then
  bad "(a) compose ima ports:"; grep -nE '^[[:space:]]*ports[[:space:]]*:' "$COMPOSE_FILE" | sed 's/^/     /'
else ok "(a) compose nema ports:"; fi

# (b) zabranjene promenljive ne smeju biti ni u komentaru (pretraga je namerno gruba)
for n in LEGACY_PIN_LOGIN_ENABLED DEMO_ADMIN_TOKEN DEMO_MAIL_ALLOWLIST CENTRAL_ADMIN_ALLOW_INSECURE; do
  if grep -n "$n" "$COMPOSE_FILE" > /dev/null; then bad "(b) compose sadrzi $n"; else ok "(b) compose ne sadrzi $n"; fi
done
if grep -nE '^[[:space:]]*FISCAL_PRODUCTION' "$COMPOSE_FILE" > /dev/null; then bad "(b) compose postavlja FISCAL_PRODUCTION"; else ok "(b) compose ne postavlja FISCAL_PRODUCTION"; fi

# (c) check-env.sh u cistom okruzenju; SENT je sentinel koji nikad ne sme da procuri u izlaz
SENT="sentinel-9f3a7c-vrednost"
GOOD=(REDIS_URL="redis://x:$SENT@redis:6379/0" PIN_LOOKUP_KEY="$SENT" JWT_SECRET="$SENT")
run() { # ime ocekivani_rc uloga [VAR=vrednost ...]; izlaz u $OUT
  local name="$1" want="$2" role="$3"; shift 3
  OUT="$(env -i PATH="$PATH" "$@" sh "$CHECK_ENV" "$role" 2>&1)"; local rc=$?
  local good=1
  [ "$rc" -eq "$want" ] || good=0
  case "$OUT" in *"$SENT"*) good=0; echo "     vrednost je procurila u izlaz" ;; esac
  if [ "$good" = 1 ]; then ok "(c) $name (rc=$rc)"; else bad "(c) $name (rc=$rc, ocekivano $want)"; echo "$OUT" | sed 's/^/     /'; fi
}
named() { # ime promenljiva: izlaz mora imenovati promenljivu
  case "$OUT" in *"$1"*) ;; *) bad "(c) poruka ne imenuje $1"; echo "$OUT" | sed 's/^/     /' ;; esac
}

run "api: ispravno okruzenje prolazi" 0 api "${GOOD[@]}"
run "worker: samo REDIS_URL prolazi" 0 worker REDIS_URL="redis://x:$SENT@redis:6379/0"
run "api: LEGACY_PIN_LOGIN_ENABLED=true odbijen" 1 api "${GOOD[@]}" LEGACY_PIN_LOGIN_ENABLED=true; named LEGACY_PIN_LOGIN_ENABLED
run "api: LEGACY_PIN_LOGIN_ENABLED=false prolazi" 0 api "${GOOD[@]}" LEGACY_PIN_LOGIN_ENABLED=false
run "api: DEMO_ADMIN_TOKEN odbijen" 1 api "${GOOD[@]}" DEMO_ADMIN_TOKEN="$SENT"; named DEMO_ADMIN_TOKEN
run "api: DEMO_MAIL_ALLOWLIST odbijen" 1 api "${GOOD[@]}" DEMO_MAIL_ALLOWLIST="$SENT@x.rs"; named DEMO_MAIL_ALLOWLIST
run "api: CENTRAL_ADMIN_ALLOW_INSECURE odbijen" 1 api "${GOOD[@]}" CENTRAL_ADMIN_ALLOW_INSECURE=1; named CENTRAL_ADMIN_ALLOW_INSECURE
run "api: fali REDIS_URL" 1 api PIN_LOOKUP_KEY="$SENT" JWT_SECRET="$SENT"; named REDIS_URL
run "api: prazan REDIS_URL" 1 api REDIS_URL= PIN_LOOKUP_KEY="$SENT" JWT_SECRET="$SENT"; named REDIS_URL
run "api: fali PIN_LOOKUP_KEY" 1 api REDIS_URL="redis://x:$SENT@r" JWT_SECRET="$SENT"; named PIN_LOOKUP_KEY
run "api: fali JWT_SECRET" 1 api REDIS_URL="redis://x:$SENT@r" PIN_LOOKUP_KEY="$SENT"; named JWT_SECRET
run "worker: fali REDIS_URL" 1 worker; named REDIS_URL
run "worker: DEMO_MAIL_ALLOWLIST odbijen" 1 worker REDIS_URL="redis://x:$SENT@r" DEMO_MAIL_ALLOWLIST="$SENT@x.rs"; named DEMO_MAIL_ALLOWLIST
run "nepoznata uloga odbijena" 2 nepoznata "${GOOD[@]}"

exit "$FAIL"
