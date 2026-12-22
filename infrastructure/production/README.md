# Produkcija na NAS-u (projekat pos-prod)

Produkcioni stack Ugostiteljskog POS-a iza Cloudflare Tunnel-a. Uzor: staging (`infrastructure/nas`) i Admin Panel (`infra/production`). **Nijedan deo nije pokrenut na NAS-u**; sve dole je napisano iz koda i uzora, a granica provere je na kraju.

## Sta je u folderu

| Fajl | Namena |
| --- | --- |
| `docker-compose.yml` | postgres, redis, cloud-api, cloud-worker, admin-web, kds-web, guest-web, owner-mobile-web, pos-web, cloudflared |
| `check-env.sh` | provera pri startu cloud-api (`api`) i cloud-worker (`worker`), pre `migrate.js` |
| `prod.env.example` | imena promenljivih za `/volume1/docker/pos-prod/prod.env` |
| `app.env.example` | imena za `backup.env` (backup skripta) |
| `backup-prod.sh` | pg_dump, age, Google Drive, retencija 14 dnevnih, 8 nedeljnih, 12 mesecnih |
| `production.test.sh` | test bez dockera: bez portova, bez zabranjenih promenljivih, `check-env.sh` |

Site-gateway nije u ovom stacku, on radi u restoranu.

## Mreza

`edge` (172.30.100.0/24): cloudflared na .10 (.11 rezervisana), cloud-api .12, admin-web .13, kds-web .14, guest-web .15, owner-mobile-web .16, pos-web .17. `data` (internal): postgres, redis, cloud-api, cloud-worker. Nijedan servis nema `ports:`. Cloudflare pravila (public hostname) se podesavaju u nalogu; adrese su navedene u zaglavlju compose fajla. **pos-web ne ide u tunel**, kasa je lokalna.

Radnik je samo na `data`, pa nema izlaza napolje. Dok su push, e-mail i webhook `noop`, to nije problem. Pravi provajder trazi mrezu `edge` za radnika.

## Gradnja slika (bez buildx)

Na masini sa dockerom, iz cistog izvora (tag je sha commita):

```sh
SHA=$(git rev-parse --short=12 HEAD)
rm -rf /tmp/pos-src && mkdir /tmp/pos-src
git archive "$SHA" | tar -x -C /tmp/pos-src
cd /tmp/pos-src
docker build -f infrastructure/docker/Dockerfile.cloud-api    -t pos-api-prod:$SHA .
docker build -f infrastructure/docker/Dockerfile.cloud-worker -t pos-worker-prod:$SHA .
docker build -f infrastructure/docker/Dockerfile.admin-web    --build-arg NEXT_PUBLIC_API_URL=https://api-pos.ald1n.com/api/v1 -t pos-admin-prod:$SHA .
docker build -f infrastructure/docker/Dockerfile.kds-web      --build-arg VITE_API_BASE_URL=/api/backend --build-arg VITE_WS_URL=wss://kuhinja.ald1n.com/ws/kds -t pos-kds-prod:$SHA .
docker build -f infrastructure/docker/Dockerfile.guest-web    -t pos-guest-prod:$SHA .
docker build -f infrastructure/docker/Dockerfile.owner-mobile-web -t pos-owner-prod:$SHA .
docker build -f infrastructure/docker/Dockerfile.pos-web      --build-arg VITE_API_BASE_URL=<vidi otvorena pitanja> -t pos-pos-prod:$SHA .
```

Staging slike (`pos-*-claude`) se NE koriste: u njih su upisani LAN URL-ovi. Izabrane su slike iz `infrastructure/docker/Dockerfile.*` jer `Dockerfile.node` i `Dockerfile.spa` u `infrastructure/nas` pakuju artefakte iz `pos-builder-claude` (samo COPY), a ovde se gradi iz `git archive` obicnim `docker build`. Dva ugovora se razlikuju: imena promenljivih identiteta (`PROXY_IDENTITY_KDS_WEB` i `PROXY_IDENTITY_POS_WEB` ovde, `PROXY_IDENTITY` na stagingu) i radni folder (`/app` ovde). Compose prati `infrastructure/docker`.

Vrednosti `--build-arg` su uzete iz imena u Dockerfile-ovima i iz `build.sh`; **nisu probane**. Do pocetka ovog zapisa kds-web/admin-web putanje (`/api/backend`, `NEXT_PUBLIC_API_URL`) nisu pokrenute ni u jednom okruzenju sa ovim domenima.

## Pokretanje

```sh
mkdir -p /volume1/docker/pos-prod && cd /volume1/docker/pos-prod
cp <repo>/infrastructure/production/prod.env.example prod.env && chmod 600 prod.env   # popuni (hex tajne)
docker compose --env-file prod.env -f <repo>/infrastructure/production/docker-compose.yml config -q
docker compose --env-file prod.env -f <repo>/infrastructure/production/docker-compose.yml up -d --remove-orphans
```

Redosled: postgres i redis, pa cloud-api (provera okruzenja, migracije, server), pa ostalo. cloud-api ima 120 s za prvu migraciju.

## Provera pri startu

`check-env.sh` odbija start (izlaz 1, ime promenljive, nikad vrednost) ako je postavljeno `LEGACY_PIN_LOGIN_ENABLED=true`, `DEMO_ADMIN_TOKEN`, `DEMO_MAIL_ALLOWLIST` ili `CENTRAL_ADMIN_ALLOW_INSECURE`, ili ako fale `REDIS_URL`, `PIN_LOOKUP_KEY`, `JWT_SECRET` (radnik trazi samo `REDIS_URL`: ne dobija ostale dve).

Aplikacija sama vec odbija start bez `PIN_LOOKUP_KEY` i `JWT_SECRET` i sa `CENTRAL_ADMIN_ALLOW_INSECURE=1` u produkciji; to se ovde ponavlja kao druga linija odbrane. Ne proverava `REDIS_URL`, legacy PIN ni `DEMO_*`, a radnik nema nikakvu proveru, pa je skripta potrebna. Compose ne navodi nijednu zabranjenu promenljivu, pa one ne mogu da stignu u kontejner iz ovog fajla; `check-env.sh` hvata ono sto bi stiglo drugim putem (env_file, `docker compose run -e`).

U produkciji aplikacija trazi i neprazne `CSRF_SECRET`, `GUEST_QR_SECRET` i `EMPLOYEE_ASSERTION_PRIVATE_KEY`; svi su obavezni u `prod.env`.

## Iskljuceno podrazumevano

- E-mail, push i webhook: `EMAIL_PROVIDER`, `PUSH_PROVIDER`, `WEBHOOK_PROVIDER` su `noop` u radniku, pravi neuspeh se belezi. E-mail ostaje tako dok vlasnik ne odluci.
- Naplata (billing EUR gotovina), automatsko fakturisanje i SEF: u kodu aplikacije (`apps/*/src`) nema promenljivih za njih (pretraga `billing`, `sef`, `faktur`), pa nema sta da se iskljuci i nijedno ime nije izmisljeno. Ako postoji u drugom repou, ime treba dodati.
- `FISCAL_PRODUCTION` se ne postavlja; cita ga site-gateway u restoranu.

## Backup

`backup-prod.sh` (iz Admin PR #84, bez dela za potpisne kljuceve): pg_dump kroz cev pravo u age (plaintext nikad na disku), provera TOC-a (`tenants`, `employees`, `orders`), upload na Drive uz `rclone check`, brisanje starih tek posle potvrdjenog uploada, odbija rad ispod 10% slobodnog mesta na `/volume1`. Konfiguracija u `backup.env` (vidi `app.env.example`); NAS drzi samo javni kljuc. Pokretanje: `BACKUP_ENV=/volume1/docker/pos-prod/backup.env sh infrastructure/production/backup-prod.sh`, nocu iz DSM Task Scheduler-a. Restore test u ovom PR-u nema; bez njega backup nije dokazan.

## Test

```sh
bash infrastructure/production/production.test.sh
```

Mutacije: u kopiji compose fajla dodaj `ports:` ili zabranjenu promenljivu, u kopiji `check-env.sh` obrisi jednu proveru; pokreni sa `COMPOSE_FILE=<kopija>` ili `CHECK_ENV=<kopija>`. Test mora da padne.

## Nije potvrdjeno i otvorena pitanja

1. **Trust proxy.** Aplikacija cita samo `TRUST_PROXY_HOPS` (broj skokova; `TRUST_PROXY` ne postoji). Podrazumevano je 0 (bezbedno, ali sve IP-vezane granice vide isti unutrasnji izvor). Verovatno 1 za putanje cloudflared -> cloud-api i nginx -> cloud-api, ali nije izmereno da li cloudflared ili Next rewrite admin-web-a dodaju jos jedan skok. Previsok broj dozvoljava klijentu da falsifikuje IP. Izmeri pa postavi u `prod.env`.
2. **`PROXY_IDENTITY_POS_WEB_ORIGIN`.** Kasa je lokalna, pa nema javnog izvora; aplikacija trazi URL cim je identitet postavljen. Vlasnik treba da kaze sa kog izvora kasa salje zahteve. Isto za `VITE_API_BASE_URL` kase.
3. **Pravila tunela** i hostnames (`api-pos.ald1n.com` za cloud-api) su iz zadatka, ne iz proverenog naloga.
4. **cloudflared**: digest slike nije upisan; healthcheck (`tunnel ready`) nije proban; adresa .11 je rezervisana.
5. **Redis `noeviction`** umesto stagingovog `allkeys-lru`: po preporuci BullMQ, nije proveravano na ovoj instalaciji.
6. **Nije izvrseno**: `docker compose config -q` (docker nije bio dostupan), gradnja slika, pokretanje kontejnera, statican IP-ovi, `sh` provera na alpine (testirano samo Git Bash/POSIX sh), `backup-prod.sh` (samo `sh -n`), `shellcheck`.
7. **guest-web i owner-mobile-web** koriste `nginx-spa.conf` direktno kao `default.conf` posle `sed` ukljanjanja `${PROXY_IDENTITY}`; pravilnost renderovanja nije proveravana.
8. `DELIVERY_SECRET_ENCRYPTION_KEY`: nije potvrdjeno da li je u produkciji obavezan.
