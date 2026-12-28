# Produkcija na NAS-u (projekat pos-prod)

Produkcioni stack Ugostiteljskog POS-a iza Cloudflare Tunnel-a. Uzor: staging (`infrastructure/nas`) i Admin Panel (`infra/production`). **Nijedan deo nije pokrenut na NAS-u**; sve dole je napisano iz koda i uzora, a granica provere je na kraju.

## Sta je u folderu

| Fajl                                        | Namena                                                                                                         |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `docker-compose.yml`                        | postgres, redis, cloud-api, cloud-worker, api-gw, admin-web, kds-web, guest-web, owner-mobile-web, cloudflared |
| `nginx-api-gw.conf`                         | nginx ispred cloud-api: svodi X-Forwarded-For na jednu adresu i blokira `/api/v1/internal/*` spolja            |
| `postgres-init/10-app-role.sh`              | pravi aplikacionu ulogu `pos_app` (bez superkorisnika) pri prvom pokretanju baze                               |
| `check-env.sh`                              | provera pri startu cloud-api (`api`) i cloud-worker (`worker`), pre `migrate.js`                               |
| `prod.env.example`                          | imena promenljivih za `/volume1/docker/pos-prod/prod.env`                                                      |
| `backup.env.example`                        | imena za `backup.env` (konfiguracija backup skripte, ne aplikacije)                                            |
| `backup-prod.sh`                            | pg_dump, tajne i uploads, age, Google Drive, retencija 14 dnevnih, 8 nedeljnih, 12 mesecnih                    |
| `restore-check.sh`                          | dokaz da se kopija otvara; pokrece ga SAMO vlasnik                                                             |
| `compose-check.js`                          | staticka provera compose fajla i nginx konfiguracije (bez npm paketa)                                          |
| `production.test.sh`, `backup-prod.test.sh` | testovi sa mutacijama (vidi "Test")                                                                            |

Site-gateway i pos-web nisu u ovom stacku: kasa je lokalna i ide preko gatewaya u restoranu. Servis na mrezi `edge` bi bio dostizan iz tunela, pa pos-web ovde ne postoji. Aplikacija dozvoljava prazne `PROXY_IDENTITY_POS_WEB` i `PROXY_IDENTITY_POS_WEB_ORIGIN`: `config.schema.ts` trazi izvor samo kad je identitet postavljen, a `proxy-identity.service.ts` bez identiteta ne prepoznaje tu aplikaciju, dok se terminal preko gatewaya prepoznaje po sopstvenom tipu.

## Mreza i tunel

`edge` (172.30.100.0/24): cloudflared .10 (.11 rezervisana), cloud-api .12, admin-web .13, kds-web .14, guest-web .15, owner-mobile-web .16, api-gw .17. Dinamicke adrese idu iz 172.30.100.128/25. `data` (internal): postgres, redis, cloud-api, cloud-worker. Nijedan servis nema `ports:`.

Pravila u Cloudflare nalogu (public hostname): `pos.ald1n.com` -> admin-web `:3000`, `kuhinja.ald1n.com` -> kds-web `:80`, `meni.ald1n.com` -> guest-web `:80`, `vlasnik.ald1n.com` -> owner-mobile-web `:80`, `api-pos.ald1n.com` -> **api-gw `:8080`** (ne cloud-api direktno). Radnik je samo na `data`, pa nema izlaza napolje; dok su push, e-mail i webhook `noop` to nije problem, pravi provajder trazi mrezu `edge` za radnika.

## TRUST_PROXY_HOPS: host, skokovi, zasto

cloud-api ima **jednu globalnu** vrednost (`config.schema.ts` `trustProxyHops`, `main.ts` `applyTrustProxy`): ne moze da razlikuje hostove. Zato je lanac napravljen tako da svaki put do cloud-api ima isti oblik: tacno jedan nginx kontejner kome se veruje, a zdesna u X-Forwarded-For je stvarna adresa klijenta (koju dopisuje Cloudflare).

| Host                   | Put do cloud-api                                                         | Skokovi | Zasto                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| kuhinja, meni, vlasnik | Cloudflare, cloudflared, nginx SPA, cloud-api                            | 1       | `nginx-spa.conf` ne postavlja X-Forwarded-For, pa prosledjuje primljeno; zdesna je adresa koju je dopisao Cloudflare. Klijentov lazni red je levo i ignorise se. Test cuva da konfiguracija to ne menja.                                                                                                                                                  |
| pos (admin)            | Cloudflare, cloudflared, admin-web (Next rewrite), **api-gw**, cloud-api | 1       | Next rewrite dopisuje sopstveni skok (adresu cloudflared-a), pa bi cloud-api sa vrednoscu 1 video adresu cloudflared-a (jedan zajednicki throttle bucket i pogresan audit IP). Zato admin-web zove api-gw, koji preko `realip` (verovanje samo podmrezi 172.30.100.0/24, rekurzivno) uzima stvarnu adresu i postavlja X-Forwarded-For na tu jednu adresu. |
| api-pos (gateway-i)    | Cloudflare, cloudflared, **api-gw**, cloud-api                           | 1       | Isti api-gw, isti obrazac. Bez njega bi ovaj host imao jedan skok manje od admin puta.                                                                                                                                                                                                                                                                    |

Ocekivana vrednost je dakle **1 za sve**, ali `TRUST_PROXY_HOPS` je i dalje obavezan u `prod.env` i `check-env.sh` prima samo 1: vrednost mora potvrditi merenje na stagingu iza tunela, ne ovaj dokument. Merenje: sa poznate adrese posalji zahtev kroz svaki od tri oblika hosta (sa i bez zaglavlja `X-Forwarded-For: 203.0.113.7`) i uporedi `request.ip` u audit zapisu prijave ili u logu. Nema posebnog endpointa koji vraca `request.ip`.

Nepotvrdjene pretpostavke ovog lanca: (1) Cloudflare dopisuje adresu posetioca zdesna u postojeci X-Forwarded-For; (2) cloudflared ne dopisuje jos jednu adresu (ako dopisuje, kuhinja, meni i vlasnik traze 2 dok ostala dva ostaju 1 i vise nema jedne vrednosti, pa je potrebna promena ispod); (3) Next rewrite prosledjuje i dopisuje X-Forwarded-For (api-gw radi ispravno i ako ne dopisuje, jer prvo preskace poverene adrese).

Najmanja promena koda ako se pretpostavka (2) pokaze pogresnom: `applyTrustProxy` treba da prima listu podmreza umesto broja (Express `trust proxy` prihvata listu, npr. `172.30.100.0/24`). Tada se veruje svakoj adresi iz podmreze edge i `request.ip` je prva nepoverena adresa zdesna, za sve puteve, bez obzira na broj skokova. To je promena aplikacionog koda i nije u ovom PR-u; predlog je odvojen zadatak.

## Gradnja i prenos slika

Dockerfile-ovi koriste `RUN --mount`, pa traze BuildKit, a NAS nema buildx (`infrastructure/nas/README.md`). Zato se slike prave na racunaru sa Docker-om i BuildKit-om (za platformu NAS-a, ocekivano `linux/amd64`) i prenose na NAS; **nije probano**. `@platform/*` paketi su u `vendor/`, pa gradnji ne treba token. Iz cistog izvora (tag je sha commita):

```sh
SHA=$(git rev-parse --short=12 HEAD)
rm -rf /tmp/pos-src && mkdir /tmp/pos-src
git archive "$SHA" | tar -x -C /tmp/pos-src
cd /tmp/pos-src
docker build -f infrastructure/docker/Dockerfile.cloud-api    -t pos-api-prod:$SHA .
docker build -f infrastructure/docker/Dockerfile.cloud-worker -t pos-worker-prod:$SHA .
docker build -f infrastructure/docker/Dockerfile.admin-web    --build-arg CLOUD_API_INTERNAL_URL=http://api-gw:8080 -t pos-admin-prod:$SHA .
docker build -f infrastructure/docker/Dockerfile.kds-web      --build-arg VITE_API_BASE_URL=/api/backend --build-arg VITE_WS_URL=wss://kuhinja.ald1n.com/ws/kds -t pos-kds-prod:$SHA .
docker build -f infrastructure/docker/Dockerfile.guest-web    -t pos-guest-prod:$SHA .
docker build -f infrastructure/docker/Dockerfile.owner-mobile-web --build-arg APP_ENV=production -t pos-owner-prod:$SHA .
```

Prenos na NAS (SSH port i korisnik su tvoji; korisnik mora moci da zove `docker` bez upita za lozinku, jer stdin nosi podatke; nije provereno na DSM-u). Iz Git Bash-a, Linux-a ili macOS-a, ne iz Windows PowerShell-a (kvari binarni tok):

```sh
docker save pos-api-prod:$SHA pos-worker-prod:$SHA pos-admin-prod:$SHA pos-kds-prod:$SHA pos-guest-prod:$SHA pos-owner-prod:$SHA \
  | ssh -p <port> <korisnik>@<nas> docker load
```

admin-web ne cita `NEXT_PUBLIC_API_URL`: browser zove isti izvor `/api/backend`, a Next rewrite ga salje na `CLOUD_API_INTERNAL_URL`, koji se upisuje u `routes-manifest.json` pri gradnji (staging `build.sh` to isto kaze). Zato `CLOUD_API_INTERNAL_URL=http://api-gw:8080` mora biti build-arg; vrednost u compose-u (`environment`) je samo dopuna.

Guest-web ne trazi adresu API-ja pri gradnji: `apps/guest-web/src/api/client.ts` koristi `baseURL: '/api/backend'` (isti izvor), a `nginx-spa.conf` (blok `location /api/backend/`) prosledjuje to ka `cloud-api:3000` uz zamenu prefiksa u `/api/v1`. `Dockerfile.guest-web` prima samo `VITE_API_TIMEOUT` i `sed`-om brise `${PROXY_IDENTITY}`, pa nginx salje prazno `x-proxy-identity` (anonimno). Zato CORS za `meni.ald1n.com` nije potreban, ali ne smeta.

Staging slike (`pos-*-claude`) se NE koriste: u njih su upisani LAN URL-ovi. Izabrane su slike iz `infrastructure/docker/Dockerfile.*` jer `Dockerfile.node` i `Dockerfile.spa` u `infrastructure/nas` pakuju artefakte iz `pos-builder-claude` (samo COPY), a ovde se gradi iz `git archive` obicnim `docker build`. Dva ugovora se razlikuju: imena promenljivih identiteta (`PROXY_IDENTITY_KDS_WEB` ovde, `PROXY_IDENTITY` na stagingu) i radni folder (`/app` ovde).

Vrednosti `--build-arg` su uzete iz imena u Dockerfile-ovima i iz `build.sh`; **nisu probane**.

## Pokretanje

```sh
mkdir -p /volume1/docker/pos-prod && cd /volume1/docker/pos-prod
cp <repo>/infrastructure/production/prod.env.example prod.env && chmod 600 prod.env   # popuni (hex tajne)
docker compose --env-file prod.env -f <repo>/infrastructure/production/docker-compose.yml config -q
docker compose --env-file prod.env -f <repo>/infrastructure/production/docker-compose.yml up -d --remove-orphans
```

Redosled: postgres i redis, pa cloud-api (provera okruzenja, migracije, server), pa api-gw i ostalo, pa cloudflared (tek kad su izlozeni servisi zdravi). cloud-api ima 120 s za prvu migraciju.

Postgres/Redis slike (i nginx) nisu zakucane digest-om (TODO u compose-u, `compose-check.js` to prijavljuje kao `TODO(digest)`; `STRICT_DIGESTS=1` to pretvara u gresku). Digest se cita na NAS-u: `docker pull postgres:16-alpine`, pa `docker image inspect --format '{{index .RepoDigests 0}}' postgres:16-alpine`.

### Aplikaciona uloga u bazi

Superkorisnik `postgres` (lozinka `POSTGRES_PASSWORD`) postoji samo za odrzavanje. Aplikacija i migracije se spajaju kao `pos_app` (`POS_APP_PASSWORD`), koju pravi `postgres-init/10-app-role.sh` pri prvom pokretanju prazne baze: bez SUPERUSER, CREATEDB i CREATEROLE, vlasnik baze `ugostiteljski_pos`. Migracije (`infrastructure/docker/migrate.js`) trebaju samo `CREATE SCHEMA drizzle` i DDL nad sopstvenim objektima; u migracijama nema `CREATE EXTENSION` ni uloga, pa superkorisnik nije potreban. **Kompromis:** migracije i aplikacija dele ulogu, pa aplikacija moze i DDL. Odvajanje migracione uloge od runtime uloge je izvodljivo (podrazumevane privilegije za svaku novu tabelu i sekvencu), ali nije uradjeno jer bi svaka nova migracija zavisila od njih, a nije se moglo probati bez baze. Skripta nije pokrenuta nigde; za vec postojecu bazu ne vazi (trazi `REASSIGN OWNED`, nije pokriveno).

## Provera pri startu

`check-env.sh` (izlaz 1, ime promenljive, nikad vrednost; ispisuje sve nalaze) odbija start ako:

- `NODE_ENV` ili `APP_ENV` nisu tacno `production` (tek tada demo seed odbija rad i `CENTRAL_ADMIN_ALLOW_INSECURE` pada u aplikaciji);
- postavljeno je `LEGACY_PIN_LOGIN_ENABLED=true`, `DEMO_ADMIN_TOKEN`, `DEMO_MAIL_ALLOWLIST` ili `CENTRAL_ADMIN_ALLOW_INSECURE` (i `=0`);
- fali `DATABASE_URL`, ili koristi superkorisnika `postgres`; fali `REDIS_URL`, ili nema lozinku;
- tajne (`JWT_SECRET`, `CSRF_SECRET`, `GUEST_QR_SECRET`, `PIN_LOOKUP_KEY`, `INTERNAL_JOB_TOKEN`, `EMPLOYEE_ASSERTION_PRIVATE_KEY`, `DELIVERY_SECRET_ENCRYPTION_KEY`; radnik samo `INTERNAL_JOB_TOKEN`) fale, imaju manje od 32 znaka, manje od 10 razlicitih znakova ili izgledaju kao `changeme`, `password`, `test`, `dev`;
- `DELIVERY_SECRET_ENCRYPTION_KEY` nije tacno 64 hex znaka (32 bajta); aplikacija ga u produkciji trazi i bez njega ne startuje, pa je kontejner bio u petlji restarta;
- lozinke iz `DATABASE_URL` (`POS_APP_PASSWORD`) i `REDIS_URL` (`REDIS_PASSWORD`) ili `PROXY_IDENTITY_ADMIN_WEB` / `_KDS_WEB` (i `_POS_WEB` ako je postavljen) ne prolaze istu politiku;
- `TRUST_PROXY_HOPS` nije tacno `1`. 0 daje jedan zajednicki throttle bucket, a 2 i vise dopusta klijentu da sam bira `request.ip`; po tabeli gore druga vrednost trazi promenu koda, ne broja.

Duzina i raznovrsnost su politika ovog stacka (tajne se prave kao hex od 48 znakova), ne zahtev koda. Aplikacija sama vec odbija start bez `PIN_LOOKUP_KEY` (>= 32) i `JWT_SECRET` i sa `CENTRAL_ADMIN_ALLOW_INSECURE=1`, `LEGACY_PIN_LOGIN_ENABLED=true` ili neprazno `DEMO_ADMIN_TOKEN` u produkciji (cloud-api, `config/production-guard.ts`). Imena su proverena u kodu (`origin/master`): `DEMO_ADMIN_TOKEN`, `DEMO_MAIL_ALLOWLIST`, `LEGACY_PIN_LOGIN_ENABLED`, `CENTRAL_ADMIN_ALLOW_INSECURE` postoje; `REQUIRE_REDIS` postoji samo u testovima radnika, a `BILLING_*` i `SEF_*` ne postoje nigde u `apps/` i `packages/`, pa se ne proveravaju.

### Demo tenant u produkciji

Pravi demo je `apps/cloud-api/src/modules/demo-tenant/`. Cistanjem iz koda: `seed.ts` (poznate lozinke) poziva `assertDemoSeedAllowed('seed')` pre upisa; skripta `scripts/demo-tenant.ts` poziva isto za `create` i `reset`; `DemoTenantController` poziva `refuseInProduction` u `create` i `reset` (odgovor 403). `assertDemoSeedAllowed` odbija kad je `APP_ENV` ili `NODE_ENV` `production` (`database/seed-guard.ts`). Rute `internal/demo-tenants` dodatno traze `DEMO_ADMIN_TOKEN` (bez njega 503), a `check-env.sh` ga u produkciji zabranjuje; api-gw ih blokira spolja. Preostalo (nije promenjeno): `list` i `remove` ne zovu guard, ali su bez tokena nedostupne. Zakljucak: demo se u produkciji ne moze napraviti, pod uslovom da su `APP_ENV` i `NODE_ENV` zaista `production`, sto `check-env.sh` namece. Nije probano pokretanjem.

## Iskljuceno podrazumevano

- E-mail, push i webhook: `EMAIL_PROVIDER`, `PUSH_PROVIDER`, `WEBHOOK_PROVIDER` su `noop` u radniku, pravi neuspeh se belezi. E-mail ostaje tako dok vlasnik ne odluci.
- Naplata (billing EUR gotovina), automatsko fakturisanje i SEF: u kodu nema promenljivih za njih, pa nema sta da se iskljuci i nijedno ime nije izmisljeno.
- `FISCAL_PRODUCTION` se ne postavlja; cita ga site-gateway u restoranu.

## api-pos i rute koje ne smeju spolja

SPA nginx blokira `/api/backend/internal/*` i `/api/backend/central/*`, ali `api-pos.ald1n.com` ranije ne bi bio zasticen nicim osim tokenom. Zato `api-pos` ide kroz `api-gw`, koji vraca 404 za `/api/v1/internal/*` (server-server rute `internal/jobs` i `internal/demo-tenants`) i `/api/v1/central/*` (u ovom kodu ne postoji, rezervisano). Pravilo je provereno u `compose-check.js`. Dodatno, u Cloudflare WAF-u vlasnik moze postaviti pravilo koje blokira putanje koje pocinju sa `/api/v1/internal` na hostu `api-pos.ald1n.com` (podesava se u nalogu; nije proveravano).

**Metrike i zaobilazak blokova.** `/api/v1/metrics` nema prijavu, pa ga blokiraju `api-gw` (hostovi `api-pos` i `pos`) i `nginx-spa.conf` (`/api/backend/metrics` na `kuhinja`, `meni`, `vlasnik`; fajl je zajednicki sa stagingom i vazi od nove gradnje slika). Prometheus, ako se ikad doda, mora da cita `cloud-api:3000` iz compose mreze. `api-gw` uz to vraca 404 za svaku putanju koja nije vec normalizovana (`%2f`, `%2e`, `%5c`, `\`, `//`, `.` i `..` segmenti, `#`), jer cloud-api dobija sirovu putanju. Provera je simulacija nginx-a u `compose-check.js`; **pravi nginx nije pokretan**.

## Backup i restore

`backup-prod.sh` (po uzoru na Admin PR #84, bez dela za potpisne kljuceve) pravi tri age-sifrovane kopije za javni kljuc: bazu, tajne (`prod.env`, opciono drugi fajl) i tar volumena uploads. **Plaintext nikad ne dodiruje disk**: `pg_dump` ide kroz cev; `tee` ga istovremeno daje age-u (sifrovani fajl) i `pg_restore -l` kroz imenovanu cev (`mkfifo`, bez podataka na disku), pa se TOC proverava nad istim bajtovima koji se sifruju (`tenants`, `employees`, `orders`). Kill -9, nestanak struje i Synology snimci nemaju sta da sacuvaju. Tajne i uploads takodje idu samo kroz cevi. Upload na Drive uz `rclone check`, brisanje starih tek posle potvrdjenog uploada. Odbija rad ako `BACKUP_ENV`, `prod.env` ili drugi fajl sa tajnama nemaju mod 600 i vlasnika koji pokrece skriptu, ako je slobodno manje od 10% na `/volume1` ili na volumenu `BACKUP_DIR`, ili ako vec radi drugo pokretanje (`flock`). Nepotvrdjeno na DSM-u: `flock`, `mkfifo`, `stat -c %a/%u`, `df -P`.

### Restore (SAMO vlasnik, na svom racunaru)

Privatni age kljuc ne sme nikad da dodje do NAS-a ni do Claude-a. Sa Drive-a skini `pos-prod-db-....dump.age` na svoj racunar (potrebni age i pg_restore 16), pa:

```sh
sh restore-check.sh pos-prod-db-YYYYMMDDTHHMMSSZ.dump.age < /putanja/do/pos-prod-backup.key
```

Kljuc ulazi kroz stdin (`age -d -i -`), dump se nigde ne upisuje (`age -d | pg_restore -l`), a izlaz 0 znaci da `age` desifruje ceo fajl (odsecen pada) i da TOC sadrzi tenants, employees i orders. To je jedini dokaz da je sifrovana kopija upotrebljiva; test u repou koristi lazni age pa to ne dokazuje.

### Stvarni povracaj na NAS (SAMO vlasnik, sa svog racunara)

Desifruje se na tvom racunaru, a na NAS kroz SSH ide samo tok: privatni kljuc nikad nije na NAS-u ni kod Claude-a, a na tvom racunaru se nista ne upisuje. Koristi Git Bash, Linux ili macOS (Windows PowerShell kvari binarni tok). **Nije probano**; probaj na praznom stacku pre nego sto zatreba. Prvo `restore-check.sh` nad istom kopijom. Ako je NAS prazan: `prod.env` (korak 1), slike, pa `up -d postgres redis cloud-api` da nastanu volumeni i uloga `pos_app`.

```sh
KEY=/putanja/do/pos-prod-backup.key
NAS="ssh -p <port> <korisnik>@<nas>"

# 1. tajne (prod.env; drugi fajl, ako postoji, iz pos-prod-secrets-app-... isto)
age -d -i "$KEY" pos-prod-secrets-<TS>.tar.age | $NAS 'umask 077; tar -xf - -C /volume1/docker/pos-prod'

# 2. baza: BRISE postojecu; aplikacija mora stati. --single-transaction: prekinut tok ne ostavlja pola podataka.
$NAS 'docker stop pos-prod-cloud-worker-1 pos-prod-cloud-api-1'
$NAS 'docker exec pos-prod-postgres-1 dropdb -U postgres --if-exists ugostiteljski_pos && docker exec pos-prod-postgres-1 createdb -U postgres -O pos_app ugostiteljski_pos'
age -d -i "$KEY" pos-prod-db-<TS>.dump.age | $NAS 'docker exec -i pos-prod-postgres-1 pg_restore -U postgres -d ugostiteljski_pos --no-owner --role=pos_app --single-transaction'

# 3. uploads: volumen preko privremenog kontejnera (cloud-api je read_only, pa `docker cp` u /app ne moze)
age -d -i "$KEY" pos-prod-uploads-<TS>.tar.age | $NAS 'docker run --rm -i --user 0 -v pos-prod_api_uploads:/restore --entrypoint tar pos-api-prod:<sha> -xf - -C /restore --strip-components=1'

$NAS 'docker start pos-prod-cloud-api-1 pos-prod-cloud-worker-1'
```

Ako bilo koja komanda vrati gresku (ukljucujuci `age`), povracaj nije uspeo: ne pokreci aplikaciju, ponovi od koraka koji je pao. Posle povracaja proveri prijavu i nekoliko slika proizvoda.

### Korak vlasnika (jednom)

1. Na svom racunaru: `age-keygen -o pos-prod-backup.key`. Javni kljuc (`age1...`) upisi u `/volume1/docker/pos-prod/age-recipients.txt`; privatni cuvaj van NAS-a (menadzer lozinki ili offline).
2. `rclone config` na NAS-u: napravi remote `gdrive` za Google Drive (prijavu radi vlasnik); konfiguraciju stavi u `rclone.conf` (mod 600) i upisi `RCLONE_CONFIG` u `backup.env`.
3. `cp backup.env.example /volume1/docker/pos-prod/backup.env && chmod 600 backup.env`, popuni.
4. DSM Task Scheduler: korisnicki skript, jednom dnevno (npr. 02:30): `BACKUP_ENV=/volume1/docker/pos-prod/backup.env sh <repo>/infrastructure/production/backup-prod.sh`; ukljuci slanje e-mail upozorenja kad skripta zavrsi sa greskom (tacni nazivi opcija nisu proveravani).
5. Prvi backup pokreni rucno, skini kopiju baze i uradi `restore-check.sh`.
6. **Sacuvaj van NAS-a** `PIN_LOOKUP_KEY`, `JWT_SECRET`, `EMPLOYEE_ASSERTION_PRIVATE_KEY`, `DELIVERY_SECRET_ENCRYPTION_KEY` (i privatni age kljuc). Sifrovana kopija tajni stoji samo na NAS-u i Drive-u. Baza bez `PIN_LOOKUP_KEY` nije upotrebljiva: svi PIN-ovi zaposlenih se moraju ponovo postaviti, jer se ne mogu izvesti iz hash-eva.

## Test

```sh
bash infrastructure/production/production.test.sh      # compose, nginx, check-env.sh, 63 mutacije
bash infrastructure/production/backup-prod.test.sh     # backup-prod.sh i restore-check.sh sa laznim alatima, 25 mutacija
```

Svaki red tabele `MUTANTS` u oba testa kvari KOPIJU jednog fajla i test mora da padne; mutant koji prodje ili izraz koji ne menja fajl obara test. Na Windowsu su testovi spori (oko sat vremena za sve zbog pokretanja procesa; na Linuxu mnogo brze). `SKIP_MUTANTS=1` preskace mutacije, `ONLY=<deo imena mutanta>` pokrece samo njih, a `STRICT_DIGESTS=1 node compose-check.js` zahteva zakucane digest-e.

### CI korak (workflow je vlasnikov, ne menja se ovde)

Ni `deploy.test.sh` iz `infrastructure/nas` ni ovi testovi nisu u `.github/workflows`. Gotov korak za dodavanje:

```yaml
infra-production:
  runs-on: ubuntu-latest
  steps:
    - uses: actions/checkout@v4
    - uses: actions/setup-node@v4
      with:
        node-version: 20
    - run: bash infrastructure/production/production.test.sh
    - run: bash infrastructure/production/backup-prod.test.sh
```

## Nije potvrdjeno i otvorena pitanja

1. **TRUST_PROXY_HOPS**: vrednost 1 za sve hostove je ocekivanje iz koda, ne merenje; vidi tabelu i pretpostavke gore.
2. **Pravila tunela** i hostnames (`api-pos.ald1n.com`) su iz zadatka, ne iz proverenog naloga.
3. **cloudflared**: digest je isti kao u Admin Panelu (njihov komentar kaze procitan 2026-12-20), proveri pri deployu; healthcheck (`tunnel ready`) nije proban; adresa .11 je rezervisana.
4. **Redis**: `noeviction` uz `--maxmemory 512mb`. BullMQ sam upozorava na drugu politiku (`bullmq@5.81.3`, `dist/cjs/classes/redis-connection.js:501-502`: "It should be noeviction"). Granica 512mb je procena. Lozinka ide u konfiguraciju na tmpfs, ne u argv.
5. **Hardening**: `cap_drop: [ALL]`, `read_only` i tmpfs na servisima (nginx: samo `CHOWN, SETGID, SETUID, NET_BIND_SERVICE`) nisu probani; ako nginx ili Next traze jos nesto, start pada glasno. admin-web i postgres nisu `read_only`. Resursni limiti su procena. CPU je ogranicen preko `cpu_shares` (relativna tezina), ne preko `cpus:`, koji na Synology DSM-u ne radi (proba na NAS-u: `compose up` pada); `mem_limit` ostaje prava gornja granica. Da `cpu_shares` prolazi na DSM-u nije probano ovde.
6. **Nije izvrseno**: `docker compose config -q` (docker nije bio dostupan), gradnja slika, pokretanje kontejnera, fiksne IP adrese, `postgres-init`, `sh` provera na alpine (testirano u Git Bash), `backup-prod.sh` sa pravim age, rclone, DSM i Postgres-om, `shellcheck`.
7. **guest-web** koristi `nginx-spa.conf`, a **owner-mobile-web** `nginx-spa-owner.conf` (strozi CSP), direktno kao `default.conf` posle `sed` uklanjanja `${PROXY_IDENTITY}`; pravilnost renderovanja nije proveravana.
8. `DELIVERY_SECRET_ENCRYPTION_KEY` je obavezan: `DeliverySecretEncryptionService` baca gresku kad je prazan uz `APP_ENV=production` (provereno u kodu, i probom na NAS-u: bez njega cloud-api se vrti u petlji). Compose i `check-env.sh` ga sada traze; oblik (64 hex znaka) proverava `check-env.sh`.
9. `docker-compose.yml` nije validiran pravim parserom; `compose-check.js` ima sopstveni mini parser koji zna samo ovaj fajl.
