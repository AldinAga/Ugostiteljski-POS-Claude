# Produkcija na NAS-u (projekat pos-prod)

Produkcioni stack Ugostiteljskog POS-a iza Cloudflare Tunnel-a. Uzor: staging (`infrastructure/nas`) i Admin Panel (`infra/production`). **Nijedan deo nije pokrenut na NAS-u**; sve dole je napisano iz koda i uzora, a granica provere je na kraju.

## Sta je u folderu

| Fajl | Namena |
| --- | --- |
| `docker-compose.yml` | postgres, redis, cloud-api, cloud-worker, admin-web, kds-web, guest-web, owner-mobile-web, cloudflared |
| `check-env.sh` | provera pri startu cloud-api (`api`) i cloud-worker (`worker`), pre `migrate.js` |
| `prod.env.example` | imena promenljivih za `/volume1/docker/pos-prod/prod.env` |
| `app.env.example` | imena za `backup.env` (konfiguracija backup skripte, ne aplikacije; ime fajla je po uzoru na Admin Panel) |
| `backup-prod.sh` | pg_dump, tajne i uploads, age, Google Drive, retencija 14 dnevnih, 8 nedeljnih, 12 mesecnih |
| `production.test.sh` | test bez dockera: struktura compose fajla, zabranjene promenljive, `check-env.sh` |

Site-gateway i pos-web nisu u ovom stacku: kasa je lokalna i ide preko gatewaya u restoranu. Servis na mrezi `edge` bi bio dostizan iz tunela, pa pos-web ovde ne postoji. Aplikacija dozvoljava prazne `PROXY_IDENTITY_POS_WEB` i `PROXY_IDENTITY_POS_WEB_ORIGIN`: `config.schema.ts` trazi izvor samo kad je identitet postavljen, a `proxy-identity.service.ts` bez identiteta ne prepoznaje tu aplikaciju, dok se terminal preko gatewaya prepoznaje po sopstvenom tipu.

## Mreza

`edge` (172.30.100.0/24): cloudflared na .10 (.11 rezervisana), cloud-api .12, admin-web .13, kds-web .14, guest-web .15, owner-mobile-web .16. Dinamicke adrese idu iz 172.30.100.128/25. `data` (internal): postgres, redis, cloud-api, cloud-worker. Nijedan servis nema `ports:`. Cloudflare pravila (public hostname) se podesavaju u nalogu; adrese su navedene u zaglavlju compose fajla.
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
```

Guest-web ne trazi adresu API-ja pri gradnji: `apps/guest-web/src/api/client.ts` koristi `baseURL: '/api/backend'` (isti izvor), a `nginx-spa.conf` (blok `location /api/backend/`) prosledjuje to ka `cloud-api:3000` uz zamenu prefiksa u `/api/v1`. `Dockerfile.guest-web` prima samo `VITE_API_TIMEOUT` i `sed`-om brise `${PROXY_IDENTITY}`, pa nginx salje prazno `x-proxy-identity` (anonimno). Zato CORS za `meni.ald1n.com` nije potreban, ali ne smeta.

Staging slike (`pos-*-claude`) se NE koriste: u njih su upisani LAN URL-ovi. Izabrane su slike iz `infrastructure/docker/Dockerfile.*` jer `Dockerfile.node` i `Dockerfile.spa` u `infrastructure/nas` pakuju artefakte iz `pos-builder-claude` (samo COPY), a ovde se gradi iz `git archive` obicnim `docker build`. Dva ugovora se razlikuju: imena promenljivih identiteta (`PROXY_IDENTITY_KDS_WEB` i `PROXY_IDENTITY_POS_WEB` ovde, `PROXY_IDENTITY` na stagingu) i radni folder (`/app` ovde). Compose prati `infrastructure/docker`.

Vrednosti `--build-arg` su uzete iz imena u Dockerfile-ovima i iz `build.sh`; **nisu probane**. kds-web i admin-web putanje (`/api/backend`, `NEXT_PUBLIC_API_URL`) nisu probane ni u jednom okruzenju sa ovim domenima.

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

`backup-prod.sh` (po uzoru na Admin PR #84, bez dela za potpisne kljuceve) pravi tri age-sifrovane kopije: bazu (jedan `pg_dump` u fajl, `pg_restore -l` nad tim istim fajlom, pa sifrovanje tog fajla; u fajlu su `tenants`, `employees`, `orders`), tajne (`prod.env`, opciono `app.env`) i tar volumena uploads. Dump stoji kratko kao plaintext u radnom folderu (mod 600) i brise se pri izlasku; tajne i uploads idu samo kroz cevi. Upload na Drive uz `rclone check`, brisanje starih tek posle potvrdjenog uploada (14 dnevnih, 8 nedeljnih, 12 mesecnih). Odbija rad ako `BACKUP_ENV`, `prod.env` ili `app.env` nemaju mod 600, ako je slobodno manje od 10% na `/volume1` ili na volumenu `BACKUP_DIR`, ili ako vec radi drugo pokretanje (`flock`). Konfiguracija u `backup.env` (vidi `app.env.example`); NAS drzi samo javni kljuc. Pokretanje: `BACKUP_ENV=/volume1/docker/pos-prod/backup.env sh infrastructure/production/backup-prod.sh`, nocu iz DSM Task Scheduler-a. Restore test u ovom PR-u nema; bez njega backup nije dokazan.

**Kljuceve vlasnik mora imati sacuvane VAN NAS-a** (menadzer lozinki ili offline): `PIN_LOOKUP_KEY`, `JWT_SECRET`, `EMPLOYEE_ASSERTION_PRIVATE_KEY`, `DELIVERY_SECRET_ENCRYPTION_KEY`, kao i privatni age kljuc. Sifrovana kopija tajni ostaje samo na NAS-u i na Drive-u, pa ako NAS padne, a kljuc je bio samo u njoj, nije mogla da se otvori. Baza bez `PIN_LOOKUP_KEY` nije upotrebljiva: svi PIN-ovi zaposlenih se moraju ponovo postaviti, jer se ne mogu izvesti iz hash-eva.

## Test

```sh
bash infrastructure/production/production.test.sh
```

Mutacije: u kopiji compose fajla dodaj `ports:`, `privileged: true`, vrati pos-web ili okreni `internal`, u kopiji `check-env.sh` obrisi jednu proveru; pokreni sa `COMPOSE_FILE=<kopija>` ili `CHECK_ENV=<kopija>`. Test mora da padne. Test sporo radi na Windowsu (oko dve minute) zbog pokretanja procesa. CI ga ne pokrece: u `.github/workflows` nema koraka za infrastrukturne shell testove (ni `deploy.test.sh` iz `infrastructure/nas`), pa ga nisam dodavao u `ci.yml` koji drzi drugi radnik.

## Nije potvrdjeno i otvorena pitanja

1. **Trust proxy.** Aplikacija cita samo `TRUST_PROXY_HOPS` (broj skokova; `TRUST_PROXY` ne postoji). Vrednost je OBAVEZNA u `prod.env` i nije pogodjena: mora se izmeriti na stagingu iza tunela. 0 znaci da svi dele jedan IP u throttle-u; previsok broj dozvoljava falsifikovanje IP-a; admin-web (Next rewrite) verovatno dodaje svoj skok, a jedna vrednost vazi za ceo cloud-api. Opcije su u `prod.env.example`.
2. **Pravila tunela** i hostnames (`api-pos.ald1n.com` za cloud-api) su iz zadatka, ne iz proverenog naloga.
3. **cloudflared**: digest je isti kao u Admin Panelu (njihov komentar kaze procitan 2026-12-20), proveri pri deployu; healthcheck (`tunnel ready`) nije proban; adresa .11 je rezervisana.
4. **Redis**: `noeviction` uz `--maxmemory 512mb`. BullMQ sam upozorava na drugu politiku (`bullmq@5.81.3`, `dist/cjs/classes/redis-connection.js:501-502`: "It should be noeviction"). Granica 512mb je moja procena, nije merena; kad se napuni, upisi se odbijaju.
5. **`cap_drop: [ALL]`** na node servisima (cloud-api, cloud-worker, admin-web) kao u Admin Panelu; nije probano. Za nginx i postgres nije primenjeno.
6. **Nije izvrseno**: `docker compose config -q` (docker nije bio dostupan), gradnja slika, pokretanje kontejnera, statican IP-ovi, `sh` provera na alpine (testirano samo Git Bash/POSIX sh), `backup-prod.sh` (samo `sh -n`), `shellcheck`.
7. **guest-web i owner-mobile-web** koriste `nginx-spa.conf` direktno kao `default.conf` posle `sed` ukljanjanja `${PROXY_IDENTITY}`; pravilnost renderovanja nije proveravana.
8. `DELIVERY_SECRET_ENCRYPTION_KEY`: nije potvrdjeno da li je u produkciji obavezan.
