#!/usr/bin/env bash
# Test produkcionog stacka, bez dockera i bez NAS-a:
#   bash infrastructure/production/production.test.sh             osnovne provere + mutacije
#   SKIP_MUTANTS=1 bash infrastructure/production/production.test.sh   samo osnovne provere
# Delovi:
#   1. compose-check.js: struktura docker-compose.yml, nginx-api-gw.conf i lanac X-Forwarded-For;
#   2. check-env.sh: svaka zabranjena kombinacija se odbija, ispravna prolazi, vrednost nikad ne procuri;
#   3. MUTACIJE: svaki red tabele dole kvari KOPIJU jednog fajla i test MORA da padne. Ako mutant prodje
#      (provera i dalje zelena) ili mutacija nije promenila fajl, test pada. Zato zelen test znaci da provere
#      stvarno hvataju ono sto tvrde, a ne samo da fajl trenutno izgleda dobro.
# Backup skripta ima svoj test: backup-prod.test.sh.
# Ogranicenje: (1) vidi samo ove fajlove; promenljiva koja bi stigla preko env_file hvata se zabranom env_file
# u compose-check.js i, u kontejneru, check-env.sh. Nista od ovoga ne dokazuje da docker compose prihvata fajl.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
CHECK_ENV="${CHECK_ENV:-$HERE/check-env.sh}"
FAIL=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; FAIL=1; if [ -n "${FAILFAST:-}" ]; then exit 1; fi; }

# ---------- 1. compose ----------
if node "$HERE/compose-check.js" > "${TMPDIR:-/tmp}/cc.$$" 2>&1; then
  ok "compose-check.js: $(grep -c '^ok' "${TMPDIR:-/tmp}/cc.$$") provera prolazi"
else
  bad "compose-check.js"; grep -E '^(FAIL|YAML|Error)' "${TMPDIR:-/tmp}/cc.$$" | sed 's/^/     /'
fi
rm -f "${TMPDIR:-/tmp}/cc.$$"

# ---------- 2. check-env.sh ----------
# SENT je sentinel koji nikad ne sme da procuri u izlaz; dug je i raznovrstan da prodje politiku duzine i entropije.
SENT="sentinel-9f3a7c-vrednost-0123456789abcdef"
# DKEY je ispravan oblik kljuca za dostavljacke tajne (64 hex znaka) i takodje nikad ne sme da procuri u izlaz.
# Sastavljen u hodu (4 x 16 hex znakova, 16 razlicitih), da u fajlu ne stoji doslovan 64-znakovni hex niz koji skeneri tajni prijavljuju.
HEX16=0123456789abcdef
DKEY="${HEX16}${HEX16}${HEX16}${HEX16}"
PROXIES=("PROXY_IDENTITY_ADMIN_WEB=$SENT" "PROXY_IDENTITY_KDS_WEB=$SENT")
GOOD_API=(NODE_ENV=production APP_ENV=production "DATABASE_URL=postgresql://pos_app:$SENT@postgres:5432/db"
  "REDIS_URL=redis://:$SENT@redis:6379/0" "JWT_SECRET=$SENT" "CSRF_SECRET=$SENT" "GUEST_QR_SECRET=$SENT"
  "PIN_LOOKUP_KEY=$SENT" "INTERNAL_JOB_TOKEN=$SENT" "EMPLOYEE_ASSERTION_PRIVATE_KEY=$SENT" "DELIVERY_SECRET_ENCRYPTION_KEY=$DKEY" TRUST_PROXY_HOPS=1 "${PROXIES[@]}")
GOOD_WORKER=(NODE_ENV=production APP_ENV=production "DATABASE_URL=postgresql://pos_app:$SENT@postgres:5432/db"
  "REDIS_URL=redis://:$SENT@redis:6379/0" "INTERNAL_JOB_TOKEN=$SENT")
OUT=""; OUTARR=()
run() { # ime ocekivani_rc uloga [VAR=vrednost ...]; izlaz u $OUT
  local name="$1" want="$2" role="$3"; shift 3
  OUT="$(env -i PATH="$PATH" "$@" sh "$CHECK_ENV" "$role" 2>&1)"; local rc=$?
  local good=1
  [ "$rc" -eq "$want" ] || good=0
  case "$OUT" in *"$SENT"* | *"$DKEY"*) good=0; echo "     vrednost je procurila u izlaz" ;; esac
  if [ "$good" = 1 ]; then ok "(c) $name (rc=$rc)"; else bad "(c) $name (rc=$rc, ocekivano $want)"; echo "$OUT" | sed 's/^/     /'; fi
}
named() { case "$OUT" in *"$1"*) ;; *) bad "(c) poruka ne imenuje $1"; echo "$OUT" | sed 's/^/     /' ;; esac; }
omit() { local skip=$1 kv; shift; OUTARR=(); for kv in "$@"; do [ "${kv%%=*}" = "$skip" ] || OUTARR+=("$kv"); done; }

env_cases() {
  run "api: ispravno okruzenje prolazi" 0 api "${GOOD_API[@]}"
  run "worker: ispravno okruzenje prolazi" 0 worker "${GOOD_WORKER[@]}"
  run "api: LEGACY_PIN_LOGIN_ENABLED=true odbijen" 1 api "${GOOD_API[@]}" LEGACY_PIN_LOGIN_ENABLED=true; named LEGACY_PIN_LOGIN_ENABLED
  run "worker: LEGACY_PIN_LOGIN_ENABLED=true odbijen" 1 worker "${GOOD_WORKER[@]}" LEGACY_PIN_LOGIN_ENABLED=true; named LEGACY_PIN_LOGIN_ENABLED
  run "api: LEGACY_PIN_LOGIN_ENABLED=false prolazi" 0 api "${GOOD_API[@]}" LEGACY_PIN_LOGIN_ENABLED=false
  run "api: DEMO_ADMIN_TOKEN odbijen" 1 api "${GOOD_API[@]}" "DEMO_ADMIN_TOKEN=$SENT"; named DEMO_ADMIN_TOKEN
  run "api: DEMO_MAIL_ALLOWLIST odbijen" 1 api "${GOOD_API[@]}" "DEMO_MAIL_ALLOWLIST=$SENT@x.rs"; named DEMO_MAIL_ALLOWLIST
  run "worker: DEMO_MAIL_ALLOWLIST odbijen" 1 worker "${GOOD_WORKER[@]}" "DEMO_MAIL_ALLOWLIST=$SENT@x.rs"; named DEMO_MAIL_ALLOWLIST
  run "api: CENTRAL_ADMIN_ALLOW_INSECURE=1 odbijen" 1 api "${GOOD_API[@]}" CENTRAL_ADMIN_ALLOW_INSECURE=1; named CENTRAL_ADMIN_ALLOW_INSECURE
  run "api: CENTRAL_ADMIN_ALLOW_INSECURE=0 odbijen (odluka)" 1 api "${GOOD_API[@]}" CENTRAL_ADMIN_ALLOW_INSECURE=0; named CENTRAL_ADMIN_ALLOW_INSECURE
  run "api: prazne zabranjene promenljive prolaze" 0 api "${GOOD_API[@]}" DEMO_ADMIN_TOKEN= DEMO_MAIL_ALLOWLIST= CENTRAL_ADMIN_ALLOW_INSECURE=
  omit REDIS_URL "${GOOD_API[@]}"; run "api: fali REDIS_URL" 1 api "${OUTARR[@]}"; named REDIS_URL
  run "api: REDIS_URL bez lozinke odbijen" 1 api "${GOOD_API[@]}" REDIS_URL=redis://redis:6379/0; named REDIS_URL
  omit PIN_LOOKUP_KEY "${GOOD_API[@]}"; run "api: fali PIN_LOOKUP_KEY" 1 api "${OUTARR[@]}"; named PIN_LOOKUP_KEY
  omit JWT_SECRET "${GOOD_API[@]}"; run "api: fali JWT_SECRET" 1 api "${OUTARR[@]}"; named JWT_SECRET
  run "api: JWT_SECRET=x odbijen (kratak)" 1 api "${GOOD_API[@]}" JWT_SECRET=x; named JWT_SECRET
  run "api: JWT_SECRET od 20 razlicitih znakova odbijen (samo duzina)" 1 api "${GOOD_API[@]}" "JWT_SECRET=$(printf '%s%s' abcdefghij 0123456789)"; named JWT_SECRET
  run "api: CSRF_SECRET od 40 istih znakova odbijen (entropija)" 1 api "${GOOD_API[@]}" CSRF_SECRET=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; named CSRF_SECRET
  run "api: PIN_LOOKUP_KEY changeme... odbijen (slaba vrednost)" 1 api "${GOOD_API[@]}" PIN_LOOKUP_KEY=changeme-0123456789-abcdefghij-klmnopqr; named PIN_LOOKUP_KEY
  run "api: INTERNAL_JOB_TOKEN sa password odbijen" 1 api "${GOOD_API[@]}" INTERNAL_JOB_TOKEN=my-password-0123456789-abcdefghij-klmnop; named INTERNAL_JOB_TOKEN
  omit DELIVERY_SECRET_ENCRYPTION_KEY "${GOOD_API[@]}"; run "api: fali DELIVERY_SECRET_ENCRYPTION_KEY" 1 api "${OUTARR[@]}"; named DELIVERY_SECRET_ENCRYPTION_KEY
  run "api: DELIVERY_SECRET_ENCRYPTION_KEY prazan odbijen" 1 api "${GOOD_API[@]}" DELIVERY_SECRET_ENCRYPTION_KEY=; named DELIVERY_SECRET_ENCRYPTION_KEY
  run "api: DELIVERY_SECRET_ENCRYPTION_KEY od 32 hex znaka odbijen (kratak)" 1 api "${GOOD_API[@]}" "DELIVERY_SECRET_ENCRYPTION_KEY=${DKEY:0:32}"; named DELIVERY_SECRET_ENCRYPTION_KEY
  run "api: DELIVERY_SECRET_ENCRYPTION_KEY od 63 znaka odbijen" 1 api "${GOOD_API[@]}" "DELIVERY_SECRET_ENCRYPTION_KEY=${DKEY:0:63}"; named DELIVERY_SECRET_ENCRYPTION_KEY
  run "api: DELIVERY_SECRET_ENCRYPTION_KEY od 66 znakova odbijen" 1 api "${GOOD_API[@]}" "DELIVERY_SECRET_ENCRYPTION_KEY=${DKEY}ab"; named DELIVERY_SECRET_ENCRYPTION_KEY
  run "api: DELIVERY_SECRET_ENCRYPTION_KEY od 64 znaka ali ne hex odbijen" 1 api "${GOOD_API[@]}" "DELIVERY_SECRET_ENCRYPTION_KEY=${DKEY:0:30}zz${DKEY:32}"; named DELIVERY_SECRET_ENCRYPTION_KEY
  run "worker: DELIVERY_SECRET_ENCRYPTION_KEY nije potreban" 0 worker "${GOOD_WORKER[@]}"
  run "api: NODE_ENV=development odbijen" 1 api "${GOOD_API[@]}" NODE_ENV=development; named NODE_ENV
  omit APP_ENV "${GOOD_API[@]}"; run "api: fali APP_ENV" 1 api "${OUTARR[@]}"; named APP_ENV
  run "api: DATABASE_URL kao superkorisnik postgres odbijen" 1 api "${GOOD_API[@]}" "DATABASE_URL=postgresql://postgres:$SENT@postgres:5432/db"; named DATABASE_URL
  run "api: POS_APP_PASSWORD kratka odbijena" 1 api "${GOOD_API[@]}" DATABASE_URL=postgresql://pos_app:abc123def456@postgres:5432/db; named POS_APP_PASSWORD
  run "api: DATABASE_URL bez lozinke odbijen" 1 api "${GOOD_API[@]}" DATABASE_URL=postgresql://pos_app@postgres:5432/db; named POS_APP_PASSWORD
  run "worker: POS_APP_PASSWORD slaba odbijena" 1 worker "${GOOD_WORKER[@]}" DATABASE_URL=postgresql://pos_app:changeme-0123456789-abcdefghij-klmnop@postgres:5432/db; named POS_APP_PASSWORD
  run "api: REDIS_PASSWORD kratka odbijena" 1 api "${GOOD_API[@]}" REDIS_URL=redis://:abc123def456@redis:6379/0; named REDIS_PASSWORD
  run "worker: REDIS_PASSWORD niske entropije odbijena" 1 worker "${GOOD_WORKER[@]}" REDIS_URL=redis://:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@redis:6379/0; named REDIS_PASSWORD
  for n in PROXY_IDENTITY_ADMIN_WEB PROXY_IDENTITY_KDS_WEB; do
    omit "$n" "${GOOD_API[@]}"; run "api: fali $n" 1 api "${OUTARR[@]}"; named "$n"
    run "api: $n kratak odbijen" 1 api "${GOOD_API[@]}" "$n=short"; named "$n"
  done
  run "api: PROXY_IDENTITY_POS_WEB slab odbijen" 1 api "${GOOD_API[@]}" PROXY_IDENTITY_POS_WEB=short; named PROXY_IDENTITY_POS_WEB
  run "api: TRUST_PROXY_HOPS=2 odbijen" 1 api "${GOOD_API[@]}" TRUST_PROXY_HOPS=2; named TRUST_PROXY_HOPS
  run "api: TRUST_PROXY_HOPS=99 odbijen" 1 api "${GOOD_API[@]}" TRUST_PROXY_HOPS=99; named TRUST_PROXY_HOPS
  omit DATABASE_URL "${GOOD_API[@]}"; run "api: fali DATABASE_URL" 1 api "${OUTARR[@]}"; named DATABASE_URL
  run "api: TRUST_PROXY_HOPS=0 odbijen" 1 api "${GOOD_API[@]}" TRUST_PROXY_HOPS=0; named TRUST_PROXY_HOPS
  omit TRUST_PROXY_HOPS "${GOOD_API[@]}"; run "api: fali TRUST_PROXY_HOPS" 1 api "${OUTARR[@]}"; named TRUST_PROXY_HOPS
  omit REDIS_URL "${GOOD_WORKER[@]}"; run "worker: fali REDIS_URL" 1 worker "${OUTARR[@]}"; named REDIS_URL
  run "worker: INTERNAL_JOB_TOKEN kratak odbijen" 1 worker "${GOOD_WORKER[@]}" INTERNAL_JOB_TOKEN=short; named INTERNAL_JOB_TOKEN
  run "nepoznata uloga odbijena" 2 nepoznata "${GOOD_API[@]}"
}
if [ -z "${ONLY:-}" ] || [ -n "${FAILFAST:-}" ]; then env_cases; fi

# ---------- 3. mutacije ----------
# Red: ime | cilj (compose, gw, spa, env) | sed izraz (GNU sed). Kopija se kvari, provera se pusta, MORA da padne.
MUTANTS=(
  'ukloni check-env iz cloud-api entrypoint-a|compose|s#sh /check-env.sh api && ##'
  'ukloni check-env iz cloud-worker entrypoint-a|compose|s#sh /check-env.sh worker && ##'
  'POSTGRES_PASSWORD sa podrazumevanom changeme|compose|s#\${POSTGRES_PASSWORD:?postavi u prod.env}#${POSTGRES_PASSWORD:-changeme}#g'
  'ADMIN_WEB_ALLOW_INSECURE_STAGING u produkcijskom compose-u|compose|s#      CLOUD_API_INTERNAL_URL: http://api-gw:8080#&\n      ADMIN_WEB_ALLOW_INSECURE_STAGING: "true"#'
  'redis:latest|compose|s#image: redis:7-alpine#image: redis:latest#'
  'postgres bez taga|compose|s#image: postgres:16-alpine#image: postgres#'
  'ports pod navodnicima (flow) na redis|compose|s#^  redis:$#  redis:\n    "ports": ["6379:6379"]#'
  'expose na cloud-api|compose|s#^  cloud-api:$#  cloud-api:\n    expose: ["3000"]#'
  'network_mode host na postgres|compose|s#^  postgres:$#  postgres:\n    network_mode: host#'
  'privileged na postgres|compose|s#^  postgres:$#  postgres:\n    privileged: true#'
  'restart always u x-node|compose|0,/restart: unless-stopped/s//restart: always/'
  'healthcheck nginx servisa pretvoren u NONE|compose|s#test: \[.CMD., .wget., .-qO-., .http://127.0.0.1:80/healthz.\]#test: [NONE]#'
  'no-new-privileges uklonjen|compose|s#security_opt: \[.no-new-privileges:true.\]#security_opt: []#'
  'cap_drop uklonjen|compose|s#cap_drop: \[ALL\]#cap_drop: []#'
  'env_file na cloud-api|compose|s#^    working_dir: /app$#    working_dir: /app\n    env_file: x.env#'
  'depends_on service_healthy -> service_started|compose|s#condition: service_healthy#condition: service_started#g'
  'TRUST_PROXY_HOPS tiha nula|compose|s#\${TRUST_PROXY_HOPS:?[^}]*}#${TRUST_PROXY_HOPS:-0}#'
  'requirepass u argv|compose|s#--appendonly yes#--appendonly yes --requirepass x#'
  'redis bez maxmemory|compose|s# --maxmemory 512mb##'
  'mem_limit uklonjen sa nginx servisa|compose|s#mem_limit: 128m#mem_x: 128m#'
  'pids_limit uklonjen|compose|s#pids_limit: 100#pids_x: 100#'
  'mreza data nije internal|compose|s#^    internal: true#    internal: false#'
  'worker na mrezi edge|compose|s#^    networks: \[data\]$#    networks: [data, edge]#'
  'dupla edge adresa|compose|s#172.30.100.15#172.30.100.12#'
  'adresa .11 zauzeta|compose|s#172.30.100.16#172.30.100.11#'
  'vracen pos-web|compose|s#^  owner-mobile-web:#  pos-web:\n    image: x:1\n  owner-mobile-web:#'
  'LEGACY_PIN_LOGIN_ENABLED u compose|compose|s#^      LOG_LEVEL: info#      LOG_LEVEL: info\n      LEGACY_PIN_LOGIN_ENABLED: "true"#'
  'APP_ENV development na cloud-api|compose|0,/APP_ENV: production/s//APP_ENV: development/'
  'admin-web zaobilazi api-gw|compose|s#CLOUD_API_INTERNAL_URL: http://api-gw:8080#CLOUD_API_INTERNAL_URL: http://cloud-api:3000#'
  'DATABASE_URL kao postgres superkorisnik|compose|s#postgresql://pos_app:#postgresql://postgres:#'
  'POS identitet postaje obavezan|compose|s#POS_WEB: \${PROXY_IDENTITY_POS_WEB:-}#POS_WEB: ${PROXY_IDENTITY_POS_WEB:?x}#'
  'read_only uklonjen sa nginx servisa|compose|s#^  read_only: true$#  read_only: false#'
  'cap_add prosiren (SYS_ADMIN)|compose|s#cap_add: \[CHOWN#cap_add: [SYS_ADMIN, CHOWN#'
  'tag :latest na cloudflared|compose|s#cloudflare/cloudflared:2026.12.2@sha256:[0-9a-f]*#cloudflare/cloudflared:latest#'
  'api-gw: X-Forwarded-For se prosledjuje|gw|s#proxy_set_header X-Forwarded-For \$remote_addr;#proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;#'
  'api-gw: internal ruta otvorena|gw|s#return 404;#return 200;#'
  'api-gw: realip veruje svima|gw|s#set_real_ip_from 172.30.100.0/24;#set_real_ip_from 0.0.0.0/0;#'
  'api-gw: real_ip_recursive iskljucen|gw|s#real_ip_recursive on;#real_ip_recursive off;#'
  'nginx-spa dopisuje X-Forwarded-For|spa|s#proxy_set_header Host \$host;#proxy_set_header Host $host;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;#'
  'check-env: bez provere legacy PIN|env|s# || fail "LEGACY_PIN_LOGIN_ENABLED must not be true in production"# || true#'
  'check-env: bez provere DEMO/INSECURE|env|s#\[ -z "\$(val "\$n")" \] || fail "\$n must not be set in production"#true#'
  'check-env: bez provere duzine|env|s#\[ "\${\#2}" -ge 32 \] || fail#true || fail#'
  'check-env: bez provere entropije|env|s#\[ "\$distinct" -ge 10 \] || fail#true || fail#'
  'check-env: bez provere slabih vrednosti|env|s#if weak "\$2"; then#if false; then#'
  'check-env: NODE_ENV/APP_ENV se ne proveravaju|env|s#\[ "\$(val "\$n")" = production \] ||#true ||#'
  'check-env: superkorisnik u DATABASE_URL prolazi|env|s#fail "DATABASE_URL must not use the postgres superuser"#true#'
  'check-env: TRUST_PROXY_HOPS bilo koji|env|s# || fail "TRUST_PROXY_HOPS must be 1"# || true#'
  'check-env: lozinka baze se ne proverava|env|s#strong "POS_APP_PASSWORD (in DATABASE_URL)"#true#'
  'check-env: lozinka Redisa se ne proverava|env|s#strong "REDIS_PASSWORD (in REDIS_URL)"#true#'
  'check-env: PROXY_IDENTITY se ne proverava|env|s#else strong "\$n" "\$(val "\$n")"; fi#else true; fi#'
  'check-env: POS_WEB identitet se ne proverava|env|s#strong PROXY_IDENTITY_POS_WEB #true #'
  'api-gw: javna slika sa pull_policy never|compose|s#^    pull_policy: if_not_present$#    pull_policy: never#'
  'api-gw: metrics otvoren|gw|/api\/v1\/metrics/,+1s#return 404;#return 200;#'
  'api-gw: central blok uklonjen|gw|/api\/v1\/central/,+2d'
  'api-gw: map zaobilaska se ne primenjuje|gw|s#if (\$unsafe_uri)#if ($nista)#'
  'api-gw: map propusta bajt van ASCII|gw|/x21-/d'
  'api-gw: map propusta %2f|gw|s#(%2f#(%zz#'
  'api-gw: map propusta %2e|gw|s#%2e#%zz#'
  'api-gw: map propusta %5c|gw|s#%5c#%zz#'
  'api-gw: map propusta obrnutu kosu crtu|gw|s#[\][\][\][\]##'
  'api-gw: map propusta tackaste segmente|gw|s#/[\][.][\][.]?#/zzzz#'
  'api-gw: map propusta #|gw|/"~#" 1;/d'
  'nginx-spa: metrics se prosledjuje|spa|s#central|metrics#central#'
  'check-env: REDIS_URL nije obavezan|env|s#\[ -n "\$(val REDIS_URL)" \] || fail "REDIS_URL is required and is empty or unset"#true#'
  'check-env: fail() ne postavlja izlazni kod|env|s#bad=1; }#true; }#'
  'check-env: DELIVERY kljuc nije obavezan|env|s# DELIVERY_SECRET_ENCRYPTION_KEY" ;;#" ;;#'
  'check-env: DELIVERY kljuc bez provere duzine 64|env|s#\[ "\${\#dk}" -eq 64 \] || fail#true || fail#'
  'check-env: DELIVERY kljuc bez provere hex znakova|env|s#\*\[!0-9a-fA-F\]\*) fail#*[!0-9a-fA-F]x) fail#'
  'DELIVERY kljuc opcion u compose-u|compose|s#\${DELIVERY_SECRET_ENCRYPTION_KEY:?[^}]*}#${DELIVERY_SECRET_ENCRYPTION_KEY:-}#'
  'cpus vracen na cloud-api (Synology ga odbija)|compose|0,/cpu_shares: 2048/s//cpu_shares: 2048\n    cpus: 2/'
  'cpu_shares uklonjen sa nginx servisa|compose|s#cpu_shares: 512#cpu_x: 512#'
)
if [ -z "${SKIP_MUTANTS:-}" ] && [ -z "${FAILFAST:-}" ]; then
  T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
  caught=0
  for m in "${MUTANTS[@]}"; do
    name="${m%%|*}"; rest="${m#*|}"; target="${rest%%|*}"; expr="${rest#*|}"
    # ONLY=<deo imena> pokrece samo odgovarajuce mutante (brza ponovna provera)
    if [ -n "${ONLY:-}" ]; then case "$name" in *"$ONLY"*) ;; *) continue ;; esac; fi
    case "$target" in
      compose) src="$HERE/docker-compose.yml" ;; gw) src="$HERE/nginx-api-gw.conf" ;;
      spa) src="$HERE/../docker/nginx-spa.conf" ;; env) src="$HERE/check-env.sh" ;;
    esac
    sed "$expr" "$src" > "$T/mutant"
    if cmp -s "$src" "$T/mutant"; then bad "mutacija '$name' nije promenila fajl (izraz ne pogadja)"; continue; fi
    case "$target" in
      compose) COMPOSE_FILE="$T/mutant" FAILFAST=1 node "$HERE/compose-check.js" > /dev/null 2>&1; rc=$? ;;
      gw) API_GW_CONF="$T/mutant" FAILFAST=1 node "$HERE/compose-check.js" > /dev/null 2>&1; rc=$? ;;
      spa) SPA_CONF="$T/mutant" FAILFAST=1 node "$HERE/compose-check.js" > /dev/null 2>&1; rc=$? ;;
      env) CHECK_ENV="$T/mutant" FAILFAST=1 bash "$HERE/production.test.sh" > /dev/null 2>&1; rc=$? ;;
    esac
    if [ "$rc" -ne 0 ]; then caught=$((caught + 1)); ok "mutant pao: $name"; else bad "MUTANT PROSAO (provera ga ne hvata): $name"; fi
  done
  echo "mutanti: $caught/${#MUTANTS[@]} uhvaceno"
fi

exit "$FAIL"
