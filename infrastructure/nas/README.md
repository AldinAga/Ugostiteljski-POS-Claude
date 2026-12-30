# NAS staging (Synology, compose project `claude-pos`)

An always-on copy of the local Docker dev stack (`infrastructure/docker/`,
`ugpos-*`) on the Synology NAS at 192.168.1.199. Same apps, same host ports,
reachable from the LAN by IP:port. No reverse proxy, plain HTTP.

| App               | URL                                           |
| ----------------- | --------------------------------------------- |
| admin-web         | http://192.168.1.199:13001                    |
| guest-web         | http://192.168.1.199:13005                    |
| owner-mobile-web  | http://192.168.1.199:13006                    |
| pos-web           | http://192.168.1.199:18081                    |
| kds-web           | http://192.168.1.199:18082                    |
| site-gateway      | http://192.168.1.199:13100/admin              |
| kasa (gateway)    | http://192.168.1.199:13100/kasa/              |
| kuhinja (gateway) | http://192.168.1.199:13100/kuhinja/           |
| start page        | http://192.168.1.199:13001/uredjaj            |
| cloud-api         | http://192.168.1.199:13000/api/v1/health/live |

Postgres and Redis publish no port. A fresh database is seeded with the demo
data (`apps/cloud-api/src/database/seed.ts`; employees log in with the demo
password defined in `seed-credentials.ts`, tills with their own PIN: Marko 1234, Jelena 2345, Nikola 3456).

## Deploy

From Git Bash, on a machine holding `~/.ssh/synology_claude_ci`:

```bash
infrastructure/nas/deploy.sh            # deploy HEAD (committed content only)
infrastructure/nas/deploy.sh master     # deploy another ref
DRY_RUN=1 infrastructure/nas/deploy.sh  # print the NAS commands, run nothing
```

**CI gate.** `deploy.sh` refuses a commit that has no green GitHub Actions run "CI" (`gh` must be
logged in; the commit must be pushed; `ci.yml` is manual, start it with
`gh workflow run CI --ref <branch>`). `SKIP_CI_GATE=1` bypasses it with a warning, for a deliberate
hotfix only.

**Backup.** Before the new cloud-api starts (it migrates on start), `backup-db.sh` writes a
`pg_dump` to `/volume1/ci/pos/backup/<sha>.sql.gz` (3 newest kept). A failed or incomplete dump
stops the deploy. Restore: `gunzip -c <file> | docker exec -i pos-postgres-claude sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'`.

A first deploy takes roughly half an hour on the NAS (HDD, i5-8500); later ones
reuse the pnpm store.

`deploy.sh` ships `git archive` to `/volume1/ci/pos/src` and runs
`remote-deploy.sh` there, which:

1. starts `pos-builder-claude` once (`builder-compose.yml`, project
   `claude-pos-ci`) and leaves it running;
2. creates `/volume1/ci/pos/staging.env` with fresh secrets on the first deploy
   only (`gen-secrets.js`, mode 600, never in git or an image);
3. installs and builds the backend in the builder (`build.sh backend`), including
   the till and kitchen bundles the gateway serves at `/kasa/` and `/kuhinja/`
   (`VITE_SERVED_BY_GATEWAY=1`, `VITE_START_PAGE_URL=http://<NAS>:13001/uredjaj`),
   and builds `pos-api-claude` from that output;
4. brings up postgres, redis and cloud-api; cloud-api applies migrations
   before it listens, and `up --wait` waits for its healthcheck;
5. seeds the demo data if the database has no licensed demo tenant, and reads the demo
   tenant and location ids;
6. builds the frontends with those ids and the NAS URLs baked in
   (`build.sh frontends`), then `pos-next-claude` and `pos-spa-claude`;
7. `up -d --remove-orphans --wait` for the whole stack (this is also what removes the
   retired `pos-central-admin-web-claude` and its port 13002), and keeps only the three
   newest commit tags of each `pos-*-claude` image;
8. publishes the module manifest to Centralni admin when
   `CENTRAL_ADMIN_PUBLISHER_TOKEN` is set in `staging.env`; a failed publish makes
   the script exit non-zero after the stack is up.

Before step 4 it also fetches the parent's key set (see "Prvo podešavanje" below).

## Prvo podešavanje: veza sa Centralnim adminom (jednom, ručno)

POS je „dete“ Centralnog admina (staging roditelj: http://192.168.1.199:3100, API :4100, projekat
`claude-staging`). Dok operater ne napravi proizvod i servisne tokene, staging radi, ali bez veze:
cloud-api u logu piše „veza sa Centralnim adminom nije podešena“, ne sinhronizuje ništa, a deploy
piše „manifest NOT published“. To je namerno iskreno stanje, ne greška.

Koraci (operater, jednom):

1. Prijavi se u Centralni admin (http://192.168.1.199:3100) kao vlasnik (lozinka + TOTP). Ako
   `curl http://192.168.1.199:4100/v1/keys` odgovara `503 no_key_set`, prvo napravi prvu rotaciju
   ključa (Centralni admin, README, „Prva rotacija ključa“); bez ključeva gateway ne može da
   proveri licencu, a deploy POS-a (korak 5) tada ponovo preuzima skup ključeva.
2. Napravi proizvod: ključ `pos`, naziv „Ugostiteljski POS“, istek `hard_lock`, vrste isporuke
   `hosted` i `on_prem`, trajanje licence i grace period ostaju na podrazumevanim vrednostima.
3. Na stranici proizvoda napravi dva servisna tokena: `hosted_service` (za cloud-api) i
   `product_publisher` (za objavu manifesta). Svaki token se prikazuje **samo jednom**, odmah ga
   upiši u sledeći korak.
4. Upiši ih u `/volume1/ci/pos/staging.env` (mod 600) na NAS-u, bez ostavljanja tokena u istoriji
   komandi (`read -rs` ne ispisuje ono što upišeš):

   ```bash
   ssh -i ~/.ssh/synology_claude_ci claude-ci@192.168.1.199
   cd /volume1/ci/pos
   sed -i '/^CENTRAL_ADMIN_SERVICE_TOKEN=/d;/^CENTRAL_ADMIN_PUBLISHER_TOKEN=/d' staging.env
   read -rs T && printf 'CENTRAL_ADMIN_SERVICE_TOKEN=%s\n' "$T" >> staging.env; unset T
   read -rs T && printf 'CENTRAL_ADMIN_PUBLISHER_TOKEN=%s\n' "$T" >> staging.env; unset T
   chmod 600 staging.env
   ```

5. Ponovo pokreni deploy POS-a (`infrastructure/nas/deploy.sh`). Posle starta on objavljuje
   manifest modula (`publish:manifest`), pa Centralni admin prvi put vidi 18 modula i njihove
   prekidače, a cloud-api sa tokenom počinje da čita feed pretplata.
6. U Centralnom adminu napravi plan (sa modulima), klijenta i pretplatu za proizvod `pos`, pa
   pozivnicu za vlasnika restorana. POS sam pravi restoran (do 2 min), a vlasnik se aktivira na
   `/aktivacija`.

Kako je povezano i zašto:

- `CENTRAL_ADMIN_URL` podrazumevano pokazuje na LAN adresu NAS-a (`http://192.168.1.199:4100`), a ne
  na Docker mrežu drugog projekta. Tako se `claude-pos` i `claude-staging` deployuju nezavisno
  (nema redosleda ni spoljne mreže koja prvo mora da postoji), a adresa je iste vrste kao ona koju
  ima pravi gateway u restoranu. Može se pregaziti redom u `staging.env`.
- Gateway dobija `CENTRAL_ADMIN_ALLOW_INSECURE=1` (roditelj je običan http na LAN-u; samo staging,
  nikad na kutiji u restoranu).
- `CENTRAL_ADMIN_ROOT_KEYSET` (ključevi kojima gateway proverava licencu) deploy sam preuzima sa
  `GET /v1/keys` roditelja ako ga ne postaviš u `staging.env`. Dok roditelj nema objavljen skup
  ključeva (odgovara 503), gateway ostaje zaključan i deploy to upozorenjem kaže.
- Nijedan token nije u gitu, u slici ni u komandnoj liniji; prazni su podržano stanje.

## Onboarding on staging: what it can and cannot show

Measured on 2026-10-26 (Task 31), not assumed:

- **No reverse proxy in front of cloud-api, `TRUST_PROXY_HOPS=0`.** Port 13000 is published
  straight to the container, and nothing adds `X-Forwarded-For`. Docker on this NAS rewrites the
  source address: a connection from a LAN PC (192.168.1.28) shows up inside `pos-cloud-api-claude`
  as `172.29.0.1`, the bridge gateway of `claude-pos_default` (read from `/proc/net/tcp6` in the
  container while the connection was open). A higher hop count would only make `request.ip`
  whatever a client writes into `X-Forwarded-For`.
- **Gateway discovery by public IP is not exercisable here.** The gateway reaches the cloud at
  `http://cloud-api:3000` from its own container address (`172.29.0.5`); a tablet arrives as
  `172.29.0.1`. The two never match, and both are private, so `POST /onboarding/locate` answers
  `no_gateway_seen` for a gateway code by design (it fails closed instead of guessing). On staging
  the gateway code is typed on the gateway's own page, `http://192.168.1.199:13100/` (the address
  and the QR in "Upravljanje lokalom" point there). Till and kitchen codes do resolve: locate
  takes their address from the gateway's heartbeat, which reports `GATEWAY_PUBLIC_URL`
  (`http://192.168.1.199:13100`) first.
- **The start page has no service worker here.** Browsers register service workers only on https
  (or localhost); `http://192.168.1.199:13001/uredjaj` is plain http, so the "opens without the
  internet" part of the start page needs an https origin (Spike 0A used a tunnel for it).
- **One gateway.** `pos-site-gateway-claude` belongs to one restaurant at a time. To link it to a
  new tenant, first remove the old gateway in that restaurant's "Upravljanje lokalom" ("Ukloni
  uređaj"); the gateway then reports itself unlinked and takes a new code.
- Old tills on 18081/18082 still log in with employee code + PIN (`LEGACY_PIN_LOGIN_ENABLED=true`
  on staging only).

Smoke test (credentials as arguments or `SMOKE_OWNER_EMAIL`/`SMOKE_OWNER_PASSWORD`, never in git):

```bash
node scripts/smoke-onboarding.mjs --cloud http://192.168.1.199:13000 \
  --gateway http://192.168.1.199:13100 --owner-email <e-mail> --owner-password <lozinka>
```

It logs in, finishes pending first-run steps, issues a till code, checks that locate points at the
gateway, redeems the code through the gateway and waits (120 s) for the till to show `online`.
Add `--link-gateway` when the gateway is not linked yet (`/api/setup-status` says so); the script
then links it to the owner's location with a fresh gateway code. It creates
a real till device: remove it afterwards in "Upravljanje lokalom".

## Ručna provera vlasnika: odobravanje uređaja

Proverava vlasnik, na pravom tabletu ili telefonu u lokalnoj mreži. Posle svakog koraka upiši DA
ili NE. Ako je NE, napiši šta piše na ekranu (ili pošalji snimak ekrana).

Pre početka:

- Gateway na stagingu je povezan sa restoranom (na `http://192.168.1.199:13100/` piše
  „Povezan sa: …“).
- Na računaru si prijavljen kao vlasnik na `http://192.168.1.199:13001`.

Adrese:

- Upravljanje lokalom (računar): `http://192.168.1.199:13001`
- Gateway, nova kasa ili kuhinja (tablet): `http://192.168.1.199:13100/`
- Kasa posle odobrenja: `http://192.168.1.199:13100/kasa/`
- Kuhinja posle odobrenja: `http://192.168.1.199:13100/kuhinja/`

Koraci:

1. Na tabletu otvori `http://192.168.1.199:13100/`.
   - Očekivano: piše „Šta je ovaj uređaj?“ i dva dugmeta, „Kasa“ i „Kuhinjski ekran“.
   - DA / NE: ____
2. Dodirni „Kasa“.
   - Očekivano: piše „Čeka odobrenje“ i broj za proveru od 6 cifara.
   - DA / NE: ____
3. Na računaru otvori „Upravljanje lokalom → Povezivanje restorana“.
   - Očekivano: za najviše 10 sekundi vidi se kartica nove kase sa ISTIM brojem kao na tabletu.
   - DA / NE: ____
4. Na kartici upiši ime (na primer „Kasa 2“) i klikni „Odobri“.
   - Očekivano: tablet za nekoliko sekundi sam prelazi na ekran za PIN. Upiši svoj PIN i kasa se
     otvara.
   - DA / NE: ____
5. Na drugom tabletu otvori `http://192.168.1.199:13100/` i dodirni „Kuhinjski ekran“.
   - Očekivano: „Čeka odobrenje“ i broj za proveru.
   - DA / NE: ____
6. Na računaru, na kartici kuhinjskog ekrana, izaberi stanicu (na primer „Kuhinja“) i klikni
   „Odobri“.
   - Očekivano: tablet sam otvara tablu te stanice.
   - DA / NE: ____
7. Na kasi iz koraka 4 otvori sto, dodaj jelo iz kuhinje i pošalji porudžbinu.
   - Očekivano: porudžbina se za nekoliko sekundi pojavi na kuhinjskom ekranu.
   - DA / NE: ____
8. Na trećem uređaju (ili u privatnom prozoru) otvori `http://192.168.1.199:13100/`, dodirni
   „Kasa“, pa na računaru na toj kartici klikni „Odbij“.
   - Očekivano: uređaj pokazuje da je zahtev odbijen i nudi „Zatraži ponovo“. Kartica nestaje
     sa računara.
   - DA / NE: ____
9. Na uređaju iz koraka 8 dodirni „Zatraži ponovo“ i NE odobravaj 10 minuta.
   - Očekivano: posle 10 minuta uređaj piše da je zahtev istekao i nudi „Zatraži ponovo“.
     Kartica nestaje sa računara.
   - DA / NE: ____
10. Uređaji koji su već bili povezani pre ove provere (stara kasa, stara kuhinja) rade kao i
    pre, bez ponovnog povezivanja.
    - DA / NE: ____

Napomene:

- Kuhinjski ekran koji menadžer odobri na kasi dok nema interneta prvo otvara izbor stanice.
  Stanicu bira na samom ekranu.
- Na stagingu gateway vidi sve uređaje pod jednom adresom Docker mreže (`172.29.0.1`), a ne
  pod pravom adresom tableta. Zato ograničenje od 10 zahteva u 5 minuta važi za ceo lokal
  zajedno. Ako dobiješ poruku da ima previše zahteva, sačekaj 5 minuta. Na pravom gateway-u
  (Windows) toga nema.

Šta posle: rezultate (DA/NE, snimke) pošalji u razgovor.

## Why it is built this way

Synology's Container Manager mails "stopped unexpectedly" for **every**
container that exits, exit 0 and `--rm` included. So nothing here ever stops on
purpose:

- builds, the secret generator and the seed run through `docker exec` in
  long-running containers, never in throwaway ones;
- the Dockerfiles here only `COPY` prebuilt output — the legacy builder (the NAS
  has no buildx) runs every `RUN` step in a temporary container;
- migrations run inside the cloud-api container at start, not as a one-shot.

The builder is our own `node:22-bookworm` container rather than the shared
`ci-runner-claude` because a native compile is needed: argon2's bundled glibc
prebuild segfaults when loaded on this NAS, and the slim runner has no
toolchain. `builder-compose.yml` has the details.

## Operating it

```bash
NAS='ssh -i ~/.ssh/synology_claude_ci -o BatchMode=yes claude-ci@192.168.1.199'
$NAS '/usr/local/bin/docker ps --filter label=com.docker.compose.project=claude-pos'
$NAS '/usr/local/bin/docker logs --tail 50 pos-cloud-api-claude'
# Gateway operator token for http://192.168.1.199:13100/admin:
$NAS 'grep ^SITE_GATEWAY_ADMIN_TOKEN= /volume1/ci/pos/staging.env'
```

`staging.env` belongs with the `claude-pos_pgdata` volume: a new
`POSTGRES_PASSWORD` cannot open the old database. Delete both or neither.
