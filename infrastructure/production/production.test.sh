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

# (a) strukturalne provere nad kopijom bez komentara (celih i završnih); u fajlu nema '#' u vrednostima
STRIPPED="$(mktemp)"; trap 'rm -f "$STRIPPED"' EXIT
sed -E 's/(^|[[:space:]])#.*$//' "$COMPOSE_FILE" > "$STRIPPED"
# zabranjeni kljucevi, i u flow obliku ({ ports: [..] }) i uvuceni
for k in 'ports' 'expose' 'network_mode' ; do
  if grep -nE "(^|[{,[:space:]])$k[[:space:]]*:" "$STRIPPED" > /dev/null; then bad "(a) compose ima $k:"; else ok "(a) compose nema $k:"; fi
done
if grep -nE 'privileged[[:space:]]*:[[:space:]]*["'"'"']?(true|yes|1)' "$STRIPPED" > /dev/null; then bad "(a) compose ima privileged: true"; else ok "(a) compose nema privileged: true"; fi
if grep -nE 'network_mode[[:space:]]*:[[:space:]]*["'"'"']?host' "$STRIPPED" > /dev/null; then bad "(a) compose ima network_mode: host"; else ok "(a) nema network_mode: host"; fi
# mreza data mora biti internal: true (blok data: pod top-level networks:)
if awk '/^networks:/{n=1;next} n&&/^[^ ]/{n=0} n' "$STRIPPED" | awk '/^  data:/{d=1;next} /^  [A-Za-z]/{d=0} d' | grep -qE 'internal:[[:space:]]*true'; then ok "(a) mreza data je internal: true"; else bad "(a) mreza data nije internal: true"; fi
# nema servisa pos-web (kasa je lokalna; servis na edge bi bio dostizan iz tunela)
if grep -nE '^  pos-web:' "$STRIPPED" > /dev/null; then bad "(a) compose ima servis pos-web"; else ok "(a) compose nema servis pos-web"; fi
if grep -qE 'TRUST_PROXY_HOPS:[[:space:]]*\$\{TRUST_PROXY_HOPS:\?' "$STRIPPED"; then ok "(a) TRUST_PROXY_HOPS je obavezan"; else bad "(a) TRUST_PROXY_HOPS nije obavezan (:?)"; fi
if grep -qE 'PROXY_IDENTITY_POS_WEB[A-Z_]*:\?' "$STRIPPED"; then bad "(a) PROXY_IDENTITY_POS_WEB* je obavezan"; else ok "(a) PROXY_IDENTITY_POS_WEB* nije obavezan"; fi
if grep -q -- '--maxmemory [0-9]' "$STRIPPED" && grep -q -- '--maxmemory-policy noeviction' "$STRIPPED"; then ok "(a) redis: maxmemory uz noeviction"; else bad "(a) redis nema maxmemory uz noeviction"; fi
# koji servisi su na mrezi edge: samo cloudflared i web aplikacije; postgres, redis i cloud-worker nikad
EDGE_SVCS="$(awk '/^services:/{s=1;next} /^[^ ]/{s=0} s&&/^  [a-z][a-z0-9-]*:/{name=$1;sub(":","",name)} s&&/^      edge:/{print name}' "$STRIPPED" | sort -u | tr '\n' ' ')"
EXPECT_EDGE="admin-web cloud-api cloudflared guest-web kds-web owner-mobile-web "
if [ "$EDGE_SVCS" = "$EXPECT_EDGE" ]; then ok "(a) na edge su samo: $EDGE_SVCS"; else bad "(a) na edge su: '$EDGE_SVCS', ocekivano: '$EXPECT_EDGE'"; fi
# fiksne edge adrese: jedinstvene, u 172.30.100.0/24, .10 samo cloudflared, .11 rezervisana (nikome)
ADDRS="$(awk '/^services:/{s=1;next} /^[^ ]/{s=0} s&&/^  [a-z][a-z0-9-]*:/{name=$1;sub(":","",name)} s&&/ipv4_address:/{match($0,/[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/); print substr($0,RSTART,RLENGTH), name}' "$STRIPPED")"
if [ -n "$ADDRS" ] && [ "$(echo "$ADDRS" | awk '{print $1}' | sort | uniq -d | wc -l)" -eq 0 ]; then ok "(a) edge adrese su jedinstvene"; else bad "(a) edge adrese nisu jedinstvene ili ih nema"; fi
if echo "$ADDRS" | awk '{print $1}' | grep -vqE '^172\.30\.100\.([1-9][0-9]?|1[0-9][0-9]|2[0-4][0-9]|25[0-4])$'; then bad "(a) adresa van 172.30.100.0/24"; else ok "(a) sve adrese su u 172.30.100.0/24"; fi
if echo "$ADDRS" | grep -q '^172\.30\.100\.11 '; then bad "(a) .11 je dodeljena (rezervisana)"; else ok "(a) .11 je rezervisana"; fi
if [ "$(echo "$ADDRS" | grep '^172\.30\.100\.10 ' | awk '{print $2}')" = cloudflared ]; then ok "(a) .10 je cloudflared"; else bad "(a) .10 nije cloudflared"; fi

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
run "worker: LEGACY_PIN_LOGIN_ENABLED=true odbijen" 1 worker REDIS_URL="redis://x:$SENT@r" LEGACY_PIN_LOGIN_ENABLED=true; named LEGACY_PIN_LOGIN_ENABLED
run "api: prazan DEMO_ADMIN_TOKEN prolazi" 0 api "${GOOD[@]}" DEMO_ADMIN_TOKEN=
run "api: prazan CENTRAL_ADMIN_ALLOW_INSECURE prolazi" 0 api "${GOOD[@]}" CENTRAL_ADMIN_ALLOW_INSECURE=
run "api: CENTRAL_ADMIN_ALLOW_INSECURE=0 odbijen (odluka)" 1 api "${GOOD[@]}" CENTRAL_ADMIN_ALLOW_INSECURE=0; named CENTRAL_ADMIN_ALLOW_INSECURE
run "nepoznata uloga odbijena" 2 nepoznata "${GOOD[@]}"

exit "$FAIL"
