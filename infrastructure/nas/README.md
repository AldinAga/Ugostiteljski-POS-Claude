# NAS staging (Synology, compose project `claude-pos`)

An always-on copy of the local Docker dev stack (`infrastructure/docker/`,
`ugpos-*`) on the Synology NAS at 192.168.1.199. Same apps, same host ports,
reachable from the LAN by IP:port. No reverse proxy, plain HTTP.

| App              | URL                                           |
| ---------------- | --------------------------------------------- |
| admin-web        | http://192.168.1.199:13001                    |
| guest-web        | http://192.168.1.199:13005                    |
| owner-mobile-web | http://192.168.1.199:13006                    |
| pos-web          | http://192.168.1.199:18081                    |
| kds-web          | http://192.168.1.199:18082                    |
| site-gateway     | http://192.168.1.199:13100/admin              |
| cloud-api        | http://192.168.1.199:13000/api/v1/health/live |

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

A first deploy takes roughly half an hour on the NAS (HDD, i5-8500); later ones
reuse the pnpm store.

`deploy.sh` ships `git archive` to `/volume1/ci/pos/src` and runs
`remote-deploy.sh` there, which:

1. starts `pos-builder-claude` once (`builder-compose.yml`, project
   `claude-pos-ci`) and leaves it running;
2. creates `/volume1/ci/pos/staging.env` with fresh secrets on the first deploy
   only (`gen-secrets.js`, mode 600, never in git or an image);
3. installs and builds the backend in the builder (`build.sh backend`) and
   builds `pos-api-claude` from that output;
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

## Why it is built this way

Synology's Container Manager mails "stopped unexpectedly" for **every**
container that exits, exit 0 and `--rm` included. So nothing here ever stops on
purpose:

- builds, the secret generator and the seed run through `docker exec` in
  long-running containers, never in throwaway ones;
- the Dockerfiles here only `COPY` prebuilt output — the legacy builder (the NAS
  has no buildx) runs every `RUN` step in a temporary container;
- migrations run inside the cloud-api container at start, not as a one-shot.

The builder is our own `node:20-bookworm` container rather than the shared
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
