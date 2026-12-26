# Produkcija na NAS-u pod ald1n.com (predlog)

Datum: 2026-12-10. Status: predlog. Ništa od ovoga nije primenjeno: nema DNS izmena, izmena rutera,
sertifikata ni deploya. Svaki korak iz odeljka 9 traži vlasnikovu potvrdu.

Smer koji je vlasnik dao: glavni domen je `ald1n.com`, svaka usluga dobija svoj poddomen, a sve živi na
NAS-u (Synology DS920+, 192.168.1.199). Ovaj dokument nadograđuje
`docs/superpowers/plans/2026-12-09-https-pos-ald1n-com.md` (Caddy, `pos.ald1n.com`) i ne menja njegove izbore
(Caddy na 18080/18443, ruter prosleđuje 80 i 443).

## 1. Poddomeni

Šema je `<usluga>.ald1n.com` za produkciju i `<usluga>.stg.ald1n.com` za staging. Staging ostaje
dostupan samo iz LAN-a (Pi-hole vraća interne adrese), pa mu javni DNS zapisi ne trebaju. Zato `*.stg`
imena nemaju javni sertifikat: HTTP-01 ne može da izda džoker-sertifikat (to traži DNS-01, a unlimited.rs
nema poznat API), a za pojedinačno ime bi staging morao da bude dostupan sa interneta. Staging ostaje na
http-u u LAN-u. Produkcijska imena dobijaju po jedan sertifikat preko HTTP-01.

| Poddomen            | Usluga                                               | Javno?                        | Upstream (NAS)         |
| ------------------- | ---------------------------------------------------- | ----------------------------- | ---------------------- |
| `pos.ald1n.com`     | cloud-api: `/api/v1`, `/updates`, `/ws`, `/uploads`  | da, jedino ovo je obavezno    | 127.0.0.1:23000 (prod) |
| `pos.ald1n.com`     | admin-web (Upravljanje lokalom): sve van API putanja | opciono, tek posle odeljka 6  | 127.0.0.1:23001        |
| `kasa.ald1n.com`    | pos-web (samo demo i probe, vidi ispod)              | ne u produkciji               | 127.0.0.1:28081        |
| `kuhinja.ald1n.com` | kds-web (samo demo i probe, vidi ispod)              | ne u produkciji               | 127.0.0.1:28082        |
| `meni.ald1n.com`    | guest-web (QR meni)                                  | da, kad se QR kodovi štampaju | 127.0.0.1:23005        |
| `vlasnik.ald1n.com` | owner-mobile web                                     | opciono                       | 127.0.0.1:23006        |
| `admin.ald1n.com`   | Centralni Admin (web + API)                          | API da (https), web ne        | 3100 / 4100            |
| `hotel.ald1n.com`   | Hotelski sistem                                      | odluka vlasnika               | 4200 / 4201            |

Gateway u restoranu ne dobija javni poddomen: on zove `pos.ald1n.com` prema napolje.

Odluka vlasnika (2026-12-21): Centralni Admin je `https://admin.ald1n.com`, a admin-web (Upravljanje
lokalom) je na `https://pos.ald1n.com`. Do tada je ovaj dokument vodio `admin.ald1n.com` kao adresu
admin-web-a. Ime „admin“ pripada samo Centralnom Adminu.

Na `pos.ald1n.com` Caddy šalje `/api/v1`, `/updates`, `/ws` i `/uploads` cloud-api-ju (23000), a sve ostalo
admin-web-u (23001). To je predlog. `infrastructure/https/Caddyfile` NIJE menjan ovom izmenom: ima samo
cloud-api putanje, pa rutiranje za `pos.ald1n.com` (admin-web) i `admin.ald1n.com` (Centralni Admin)
sledi, tek kad se reši odeljak 6. Za produkcijski build gatewaya to znači
`UGPOS_ADMIN_WEB_URL=https://pos.ald1n.com` (dugme „Otvori Upravljanje lokalom“) i
`UGPOS_CENTRAL_ADMIN_URL=https://admin.ald1n.com`; Setup.exe u koraku „Centralni Admin“ nudi drugu kao
podrazumevanu vrednost.

Kasa i kuhinja u restoranu ne dolaze sa NAS-a. Gateway ih služi na `/kasa/` i `/kuhinja/`
(`infrastructure/nas/build.sh:84-97`, build sa `VITE_SERVED_BY_GATEWAY=1`), a uređaji u lokalu mu
pristupaju preko LAN-a. Bundle-ovi na portovima 18081/18082 su staging verzija sa ugrađenim adresama
NAS-a. Zato redovi `kasa` i `kuhinja` u tabeli nisu deo produkcije.

Centralni admin API mora biti dostupan restoranu preko https-a. Gateway od njega traži aktivaciju,
licencu, otkucaje i ključeve (`/v1/installations/activate`, `/v1/license`, `/v1/heartbeat`, `/v1/keys`;
`apps/site-gateway/src/licensing/licence-client.ts`). Gateway odbija `http://` adresu osim ka
localhost-u (`apps/site-gateway/src/config/index.ts:37-40`), a cloud-api isto
(`apps/cloud-api/src/modules/parent-link/parent-link.config.ts:45-50`). Bez javnog https-a na
`admin.ald1n.com` licenca ne stiže i gateway ostaje zaključan. Caddy tu propušta samo ove četiri
putanje; web aplikacija Centralnog admina ostaje u LAN-u ili iza VPN-a.

Poddomeni označeni kao opcioni se ne otvaraju dok se ne reši odeljak 6 (CORS, bundle-ovi, demo podaci).
Prva faza je `pos.ald1n.com`, `admin.ald1n.com` (samo gateway putanje) i, kad zatreba,
`meni.ald1n.com`.

## 2. Reverse proxy i TLS

Caddy ostaje: kontejner `pos-https-claude` u host mreži, Let's Encrypt (HTTP-01), `infrastructure/https/`.
Za svaki novi poddomen u `Caddyfile` dolazi po jedan blok sa istim zaglavljima kao `pos.ald1n.com`.

Postojeći `infrastructure/https/Caddyfile` je napisan za staging i ne sme da posluži produkciji kakav je.
Blok `pos.ald1n.com` šalje sve na `127.0.0.1:13000` (staging cloud-api: `APP_ENV=development`,
`LEGACY_PIN_LOGIN_ENABLED=true`, linije 59-78). Javni DNS zapis za `pos` bi otvorio staging sa demo PIN
prijavom. Zato je redosled obavezan: prvo produkcijski stack na 23000, pa tek onda Caddy blok koji ga
koristi, pa tek onda DNS. Do tada `pos.ald1n.com` ostaje bez A zapisa.

Druga greška u istom bloku je ruta ažuriranja. Linija 60 prepisuje `/updates/*` u `/api/v1/updates/*`, a
cloud-api tu rutu izuzima iz globalnog prefiksa (`apps/cloud-api/src/common/global-prefix.ts:8`,
kontroler `gateway-updates.controller.ts`). Na `/api/v1/updates/...` ne postoji ruta, pa gateway dobija 404.
U produkcijskom bloku se `rewrite` briše i `/updates/*` ide na upstream bez izmene.

Uslovi u cloud-api, bez kojih proxy ne radi kako treba:

1. `TRUST_PROXY_HOPS=1` u produkcijskom `.env`. Bez toga cloud-api vidi IP kontejnera umesto klijenta, pa
   throttling i audit log ne vrede. Vrednost se čita u `apps/cloud-api/src/config/config.schema.ts`
   (podrazumevano 0).
2. `PUBLIC_BASE_URL=https://pos.ald1n.com`. Staging ima `http://192.168.1.199:13000`; logo restorana i
   manifest ažuriranja grade URL iz ove vrednosti.

3. `TRUST_PROXY_HOPS` mora odgovarati stvarnom broju proxy-ja. Sa Caddy-jem direktno je 1. Ako se doda
   Cloudflare Tunnel (rezerva za CGNAT), lanac postaje Cloudflare, Caddy, cloud-api, pa se vrednost menja i
   proverava na probi, jer pogrešan broj daje pogrešnu IP adresu u throttling-u i audit logu.

`CORS_ORIGINS` u produkciji su samo https adrese poddomena iz odeljka 1 koji su stvarno otvoreni. Nikad
`http://192.168.1.199:...` i nikad `*`. Uz njih se menjaju i `PROXY_IDENTITY_POS_WEB_ORIGIN`,
`PROXY_IDENTITY_KDS_WEB_ORIGIN` i `PROXY_IDENTITY_ADMIN_WEB_ORIGIN`: u stagingu su postavljeni na adrese
NAS-a (`infrastructure/nas/docker-compose.yml:126-130`), a cloud-api ih čita u
`apps/cloud-api/src/config/config.schema.ts:289-297`. Ako ostanu stare adrese iz staginga, provera
identiteta proxy-ja ne poklapa porekla novih adresa.

Zaglavlja i HSTS: kao u planu, odeljak 9. HSTS se uključuje tek kad sertifikat prođe nedelju dana bez
greške, bez `includeSubDomains` jer na `ald1n.com` rade i drugi sajtovi.

## 3. Šta se izlaže internetu, a šta ne

Izloženo: 80 i 443 na ruteru, i iza njih samo Caddy. Sve ostalo ostaje u LAN-u: Postgres, Redis, Portainer
(9000), Verdaccio (4873), Adminer, Swagger, DSM (5000/5001), SSH. Nijedan od ovih portova se ne
prosleđuje na ruteru.

Caddy propušta samo imenovane rute po poddomenu; ostalo vraća 404. Pre prvog javnog dana:

- uključiti DSM zaštitni zid i dozvoliti 18080/18443 sa svih adresa, a sve ostale portove samo iz
  192.168.1.0/24;
- uključiti DSM automatsko blokiranje IP adresa posle neuspelih prijava;
- DSM administracija ne ide preko interneta; za daljinski pristup radi WireGuard (skill `ecc:homelab-wireguard-vpn`
  opisuje postavku), ne otvaranje 5001.

## 4. Odvajanje produkcije od staginga na istom NAS-u

Staging je `APP_ENV=development` sa demo podacima i poznatim PIN-ovima, pa se produkcija ne sme graditi
od istog stacka. Predlog je zaseban compose projekat `claude-pos-prod`.

| Stavka           | Staging (postoji)                             | Produkcija (predlog)                                             |
| ---------------- | --------------------------------------------- | ---------------------------------------------------------------- |
| Compose projekat | `claude-pos`                                  | `claude-pos-prod`                                                |
| Koren na NAS-u   | `/volume1/ci/pos`                             | `/volume1/prod/pos`                                              |
| Portovi          | 13000, 13001, 13005, 13006, 13100, 18081/2    | 23000, 23001, 23005, 23006, 23100, 28081/2 (vezani na 127.0.0.1) |
| Kontejneri       | `pos-*-claude`                                | `pos-*-prod` (imena su ukucana u skriptama, vidi ispod)          |
| Baza             | `pos-postgres-claude`, volumen `claude-pos_*` | `pos-postgres-prod`, svoj volumen, bez seed-a                    |
| Redis            | `pos-redis-claude`                            | `pos-redis-prod`, svoj volumen                                   |
| Tajne            | `/volume1/ci/pos/staging.env` (mode 600)      | `/volume1/prod/pos/prod.env` (mode 600), druge vrednosti za sve  |
| `APP_ENV`        | `development`                                 | `production`; seed i demo prijava isključeni                     |
| Deploy           | `infrastructure/nas/deploy.sh`                | poseban put bez seed-a, vidi ispod                               |

Pravila odvajanja:

- Nijedna tajna nije zajednička: JWT, ključ za potpisivanje entitlement-a, token izdavača manifesta,
  lozinka baze. `gen-secrets.js` pravi nove za `prod.env`; staging vrednosti se nikad ne kopiraju.
- Produkcijski portovi se vezuju na `127.0.0.1` (`127.0.0.1:23000:3000`), jer ih samo Caddy sme
  zvati. Tako i greška u ruteru ne izlaže aplikaciju mimo TLS-a.
- Baza i redis ne objavljuju port, kao i na stagingu.
- Produkcijska baza se pravi praznom migracijom. Migracija `0050` (`delivery_platform_configs`) na
  produkciji ne postoji još ništa da duplira, pa duplikata nema; provera duplikata se radi na stagingu
  pre njegovog deploya.

Sadašnji deploy se ne može samo parametrizovati, iz tri razloga:

- `remote-deploy.sh:96-103` seeduje demo tenant kad ga nema, a linije 104-108 traže demo tenant i lokaciju
  i prekidaju deploy ako ih nema. `build.sh:137-141` traži `TENANT_ID` i `LOCATION_ID` demo podataka za
  bundle-ove kase i kuhinje. Produkcija ne sme da prođe ni kroz jedno od toga.
- Imena su ukucana: kontejneri `pos-postgres-claude`, `pos-cloud-api-claude`, `pos-builder-claude`
  (`remote-deploy.sh:28,34,103,149`, `backup-db.sh:9,14`), image-i `pos-api-claude`, `pos-next-claude`,
  `pos-spa-claude` (`remote-deploy.sh:81,116,117,127`) i sufiks u `docker-compose.yml:7`. Promena sufiksa
  na `-prod` traži izmenu svih tih mesta, a čišćenje image-a iz `remote-deploy.sh:123-131` dira samo
  `pos-*-claude` repozitorijume.
- Čišćenje čuva samo tri najnovija taga po repozitorijumu (`remote-deploy.sh:126-132`). Image za povratak
  na stariju verziju zato može biti obrisan. Produkcija zadržava tagove poslednja tri objavljena SHA-a i
  pre svakog deploya snima trenutni image kroz `docker save` u `/volume1/prod/pos/rollback`.

Predlog je poseban skript (npr. `remote-deploy-prod.sh`) bez seed-a, sa bundle-ovima koji ne trebaju
demo ID-jeve. Traži zelen CI za taj SHA bez izuzetka (`SKIP_CI_GATE` se ne prihvata), pravi `pg_dump` pre
pokretanja i zahteva da je isti SHA prethodno prošao na stagingu. Ništa od toga nije urađeno.

Resursi: DS920+ ima 4 GB RAM-a i HDD. Dva potpuna stacka sa builderom opterete NAS. Builder
(`pos-builder-claude`) ostaje jedan i zajednički; produkcijski image-i se grade jednom i tagiraju SHA-om,
ne grade se ponovo na NAS-u za svaki deploy ako je image već izgrađen za staging.

## 5. Backup van NAS-a i probni restore

Danas postoji samo `backup-db.sh`: `pg_dump` u `/volume1/ci/pos/backup`, tri poslednja, na istom disku.
To štiti od loše migracije, ne od kvara NAS-a.

Predlog za produkciju, tri nivoa:

1. Pre svakog deploya: `pg_dump` kao danas, u `/volume1/prod/pos/backup`.
2. Dnevno, u 03:15: šifrovan dump (`age` ili `gpg`, ključ se čuva van NAS-a) i slanje van kuće: Backblaze B2
   ili Hetzner Storage Box, kroz `rclone`. Čuvanje: 14 dnevnih, 8 nedeljnih, 12 mesečnih.
3. Snimak kompletnog volumena baze i `/volume1/prod` kroz Synology Hyper Backup na USB disk, nedeljno.

Postojeći `infrastructure/backup/backup-postgres.sh`, `restore-postgres.sh` i
`.github/workflows/backup-postgres.yml` / `restore-drill.yml` su napisani za upravljani Postgres u oblaku
i nikad nisu izvršeni (vidi `docs/runbooks/backup-restore-drill.md`). Za NAS ih treba prilagoditi, a to
radi drugi radnik.

Probni restore: jednom mesečno, ručno, bez SSH-a iz CI-ja i bez automatizovanog pristupa NAS-u. Vlasnik
(ili osoba koju odredi) preuzme poslednji dnevni dump sa lokacije van kuće i vrati ga u prazan privremeni
Postgres na drugoj mašini. Zatim pokrene `infrastructure/backup/restore-drill-checks.sql` i uporedi broj
redova u `orders`, `payments`, `tenants` sa produkcijom. Backup koji nije vraćen nije backup; prvi probni
restore se radi pre nego što u produkciju uđe prvi pravi račun.

U rezervnu kopiju van NAS-a ulazi više od baze:

- `prod.env`, šifrovan, odvojeno od dump-a. `PIN_LOOKUP_KEY` je u njemu: ako se izgubi, svi PIN-ovi
  postaju neupotrebljivi, pa baza bez ovog ključa ne vraća prijave. Isto važi za ostale tajne iz odeljka 4.
- Volumen `api_uploads` (logotipi restorana i drugi otpremljeni fajlovi).
- Volumen `caddy_data` (sertifikati i ACME nalog). Bez njega Caddy traži nove sertifikate, a Let's Encrypt
  ima ograničenje broja izdavanja.

Ciljevi koje plan do sada nije imao, a vlasnik ih potvrđuje:

- RPO: dnevni dump u 03:15 znači do 24 sata izgubljenih računa. Ako je to previše, potreban je
  kontinuirani WAL arhiv ka B2 ili Hetzner-u. Predlog dok nema plaćenih klijenata je 24 sata, napisano
  eksplicitno u ugovoru.
- RTO: meri se na prvoj probi restore-a.
- Rollback baze: migracije nemaju down skripte. Povratak na stariju verziju aplikacije posle migracije
  znači restore iz `pg_dump`-a pre deploya, uz gubitak svega upisanog posle njega. Zato se pre svakog
  deploya sa migracijom zabeleži vreme dump-a, a rollback aplikacije se radi samo kad migracija nije
  menjala šemu na način koji stari kod ne razume.

Alarmi, svi ka vlasniku (UptimeRobot ili slično, plus e-pošta iz DSM-a): izostanak dnevnog backup-a (nema
novog fajla u 24 sata), slobodan disk ispod 20%, sertifikat koji ističe za manje od 14 dana, i health URL
`https://pos.ald1n.com/api/v1/health/live` koji ne odgovara 2 minuta.

Pravno i region: backup sadrži lične podatke zaposlenih i gostiju. Potreban je ugovor o obradi podataka
sa provajderom backup-a u skladu sa ZZPL-om (Zakon o zaštiti podataka o ličnosti), a bucket ili Storage
Box se bira u EU regionu.

## 6. Šta mora da se reši pre javnog otvaranja

Iz plana, odeljak 8, i iz stanja bundle-ova:

- Frontend bundle-ovi ugrađuju adrese u build, a svaka aplikacija pod drugim imenom
  (`infrastructure/nas/build.sh:144-181`):
  - `admin-web`: `NEXT_PUBLIC_API_URL` (jedina sa tim imenom).
  - `pos-web`: `VITE_API_BASE_URL`, `VITE_GATEWAY_BASE_URL`, `VITE_DEFAULT_TENANT_ID`, `VITE_GUEST_WEB_URL`.
  - `kds-web`: `VITE_API_BASE_URL`, `VITE_WS_URL`, `VITE_KDS_LOCATION_ID`.
  - `guest-web`: bez adrese API-ja u build-u; način poziva se proverava pre prvog javnog dana.
  - `owner-mobile`: `EXPO_PUBLIC_API_URL=/api/backend`, relativna putanja kroz nginx, pa nginx upstream mora na
    produkcijski cloud-api.

  Za produkciju se gradi poseban bundle sa `https://pos.ald1n.com`, a staging bundle-ovi se ne koriste
  ponovo. Bundle-ovi kase i kuhinje koje služi gateway grade se u Dockerfile-u gatewaya
  (`Dockerfile.site-gateway`) i ne zavise od NAS-a.

- Demo seed, `LEGACY_PIN_LOGIN_ENABLED` i poznate lozinke ne smeju postojati u produkcijskoj bazi.
  Preduslov je guard u seed skriptu koji odbija rad pod `APP_ENV=production` (vidi listu otvorenih
  stavki u `ORKESTRACIJA.md`).
- Veza sa Centralnim adminom: produkcija dobija svog „roditelja“ (zaseban proizvod i servisni tokeni u
  Centralnom adminu), ne staging tokene.
- Rate limit na Caddy-ju za `/api/v1/auth/*` (modul `caddy-ratelimit` nije u osnovnom image-u; ako se
  ne gradi poseban image, ostaje throttling u cloud-api uz `TRUST_PROXY_HOPS=1`).

## 7. Rizici jedne kućne mašine

| Rizik                                  | Posledica                                                    | Ublažavanje                                                                                                               |
| -------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Nestanak struje                        | cloud-api nedostupan; kase rade lokalno preko gatewaya       | UPS sa DSM integracijom (bezbedno gašenje), gateway nastavlja offline, red se prazni po povratku                          |
| Pad interneta ili promena javne IP     | restorani ne mogu u oblak; `pos.ald1n.com` pokazuje u prazno | gateway je offline-first; DDNS ili statična IP (pitanje vlasniku); eventualno LTE rezervni link                           |
| CGNAT ili ISP blokira 80/443           | Let's Encrypt ne može da izda sertifikat                     | provere iz plana (odeljak 2); rezerva Cloudflare Tunnel samo za poddomene, uz izmenu `TRUST_PROXY_HOPS` (odeljak 2)       |
| Pi-hole na istom NAS-u                 | pad NAS-a obara i DNS u celoj mreži                          | drugi DNS server u DHCP-u rutera (javni resolver kao rezerva) ili Pi-hole na drugoj mašini                                |
| Fiskalizacija, UPS i internet u lokalu | restoran ne može da izda fiskalni račun ili radi bez struje  | fiskalni uređaj i UPS u restoranu su preduslov za pilot; gateway radi offline, ali račun mora imati fiskalni put          |
| Kvar diska (DS920+ ima RAID u DSM-u?)  | gubitak baze                                                 | SHR/RAID 1 ako postoje dva diska; to nije backup, backup je odeljak 5                                                     |
| Kvar celog NAS-a                       | potpuni prekid dok se ne nabavi nova mašina                  | šifrovan dump van kuće + dokumentovan restore na drugoj mašini; vreme oporavka se meri na probi                           |
| Greška pri deploy-u na produkciju      | prekid rada                                                  | gate na zelen CI + isti SHA prošao staging + backup pre starta + `incident-bad-release-rollback.md`                       |
| Kompromitacija NAS-a (jedna meta)      | pristup bazi svih restorana                                  | zaštitni zid, ažuriranja DSM-a, 2FA, odvojeni korisnici, tajne van image-a, VPN za administraciju                         |
| Isti NAS drži staging i produkciju     | staging build oduzima RAM i disk produkciji                  | builder izvan radnog vremena restorana; ograničenja memorije po kontejneru; ako se ponavlja, produkcija na zasebnu mašinu |
| Isticanje sertifikata                  | https prestaje da radi                                       | Caddy obnavlja sam; spoljni monitor na health URL (pitanje vlasniku iz plana, tačka 9)                                    |

Iskreno: za ugostiteljske lokale koji plaćaju za uslugu, jedna kućna mašina bez UPS-a i bez backup-a van
kuće nije produkcija. Prvi plaćeni klijent treba da sačeka UPS, backup van kuće i izveden probni restore.

## 8. Pitanja za vlasnika

1. Statična ili dinamička javna IP? Ako dinamička, statična od ISP-a ili DDNS?
2. Koji poddomeni idu u prvu fazu: samo `pos` ili i `meni`?
3. Admin-web (Upravljanje lokalom) je na `pos.ald1n.com`; otvara li se javno, ili ostaje LAN/VPN?
4. Gde idu backup-i van kuće (B2, Hetzner, drugo) i ko drži ključ za šifrovanje?
5. Ima li NAS UPS? Ima li DS920+ dva diska u RAID-u?
6. Hotelski sistem: javno ili samo LAN/VPN? (Centralni admin API mora biti javan preko https-a za
   licence, odeljak 1; pitanje je samo za njegov web.)
7. Produkcija na istom NAS-u dok nema plaćenih klijenata, ili odmah na zasebnoj mašini?
8. Ugovor o obradi podataka (ZZPL) sa provajderom backup-a i izbor EU regiona.
9. Fiskalni uređaj, UPS i rezervni internet u prvom restoranu.
10. Pi-hole: ostaje na NAS-u ili se seli na drugu mašinu?

Na vlasniku, posle ispravke plana: provera statične IP adrese i CGNAT-a kod provajdera; DNS A zapisi `pos` i
`admin` pod `ald1n.com`; na ruteru 80 -> NAS:18080 i 443 -> NAS:18443; DSM zaštitni zid, 2FA i
WireGuard; UPS; nalog za backup van kuće (B2 ili Hetzner, EU); USB disk; UptimeRobot.

## 9. Redosled (svaki korak traži potvrdu vlasnika)

1. Odgovori na odeljak 8.
2. Izmene u kodu, kao PR sa testovima: poseban produkcijski deploy skript bez seed-a, guard u seed
   skriptu, produkcijski Caddy blok (upstream 23000, bez `rewrite` za `/updates`).
3. NAS: `claude-pos-prod` sa praznom bazom na 127.0.0.1:23000. Provera da `LEGACY_PIN_LOGIN_ENABLED`
   nije uključen i da je `APP_ENV=production`.
4. NAS: `claude-https` (Caddy) sa `ACME_CA` na Let's Encrypt staging. Upstream je produkcijski stack,
   nikad 13000. Sertifikat se izda tek kad DNS i ruter budu spremni; zatim se prebaci na pravi CA.
5. Ruter: spolja 80 -> NAS:18080, 443 -> NAS:18443 (radi vlasnik).
6. DNS: A zapisi `pos` i `admin` u unlimited.rs panelu (radi vlasnik). Tek posle koraka 3 i 4.
7. Prvi probni restore iz odeljka 5 (van NAS-a), pa tek onda prvi pravi tenant.

## 10. Šta vlasnik mora da postavi (usklađeno sa produkcijskim branama, 2026-12-23)

Samo imena i pravila, bez vrednosti. Vrednosti se upisuju u env fajl na NAS-u (mode 600), nikad u git ni u
chat. Najsigurnija tajna je nasumičan hex (bez znakova `@ / :`, koji kvare adresu baze i Redisa): 48 znakova
prolazi sve brane. Produkcijski stack je `infrastructure/production/` (Cloudflare Tunnel, `prod.env.example`,
`check-env.sh`); gde se razlikuje od odeljaka 1 do 9, važi on.

### POS cloud (`prod.env`)

| Promenljiva                                    | Pravilo                                                           |
| ---------------------------------------------- | ----------------------------------------------------------------- |
| `IMAGE_TAG`                                    | SHA izdanja                                                       |
| `TUNNEL_TOKEN`                                 | iz Cloudflare Zero Trust                                          |
| `POSTGRES_PASSWORD`, `POS_APP_PASSWORD`        | najmanje 32 znaka, međusobno različite                            |
| `REDIS_PASSWORD`                               | najmanje 32 znaka                                                 |
| `JWT_SECRET`, `CSRF_SECRET`, `GUEST_QR_SECRET` | najmanje 32 znaka                                                 |
| `PIN_LOOKUP_KEY`                               | najmanje 32 znaka; pravi se jednom i nikad se ne menja            |
| `INTERNAL_JOB_TOKEN`                           | najmanje 32 znaka                                                 |
| `EMPLOYEE_ASSERTION_PRIVATE_KEY`               | Ed25519 privatni ključ, najmanje 32 znaka                         |
| `PROXY_IDENTITY_ADMIN_WEB`, `_KDS_WEB`         | najmanje 32 znaka                                                 |
| `TRUST_PROXY_HOPS`                             | tačno `1`                                                         |
| `CENTRAL_ADMIN_SERVICE_TOKEN`                  | token iz Centralnog admina; prazno znači da veze nema             |
| `DELIVERY_SECRET_ENCRYPTION_KEY`               | 64 hex znaka; obavezna (bez nje se cloud-api restartuje u petlji) |

`check-env.sh` traži i najmanje 10 različitih znakova, `NODE_ENV` i `APP_ENV` jednake `production` i korisnika
baze koji nije `postgres`. Ne smeju biti postavljeni: `DEMO_ADMIN_TOKEN`, `DEMO_MAIL_ALLOWLIST`,
`CENTRAL_ADMIN_ALLOW_INSECURE`; `LEGACY_PIN_LOGIN_ENABLED` ne sme biti `true`.

#### Šta cloud-api i cloud-worker sami odbijaju pri startu (kod posle PR #437)

Provera važi kad je `APP_ENV` ili `NODE_ENV` jednak `production`. Greška navodi samo ime promenljive i
razlog, nikad vrednost. Dužine ispod su iz koda; `check-env.sh` je strožiji (32 znaka za lozinke) i ostaje
prva brana, a aplikacija je druga.

Probne reči su, bez obzira na velika slova (`_` i razmak se računaju kao `-`): `password`, `passwort`,
`lozinka`, `changeme`, `change-me`, `replace-me`, `example`, `dev-secret`, `secret-key`, `your-secret`,
`dev-only`, `change-in-production`, `default-password`, `ugpos-dev`, `ugpos-redis`, `redis-secret`.
Nasumičan hex od 48 znakova ne sadrži nijednu od njih.

cloud-api (`apps/cloud-api/src/config/production-guard.ts`, `bootstrap/resolve-secrets.ts`):

| Promenljiva                                    | Odbija se kad                                                                                               |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `JWT_SECRET`, `CSRF_SECRET`, `GUEST_QR_SECRET` | nije postavljena, kraća je od 32 znaka ili sadrži probnu reč                                                |
| `PIN_LOOKUP_KEY`                               | kraća je od 32 znaka ili sadrži probnu reč; nepostavljenu odbija `parseConfig` u svakom okruženju           |
| `EMPLOYEE_ASSERTION_PRIVATE_KEY`               | nije postavljena (dužinu i oblik ključa proverava samo `check-env.sh`)                                      |
| `DATABASE_URL`                                 | nije postavljena, nije čitljiva adresa, lokalni host, test baza, lozinka kraća od 12 znakova ili probna reč |
| `REDIS_URL`                                    | opciona; ako je postavljena: lokalni host, bez lozinke, lozinka kraća od 12 znakova ili probna reč          |
| `LEGACY_PIN_LOGIN_ENABLED`                     | `true` (bilo koja veličina slova)                                                                           |
| `DEMO_ADMIN_TOKEN`                             | postavljena, ma koliko kratka                                                                               |

Test baza je ona čije ime počinje sa `test` ili ima `test` kao deo odvojen sa `_` ili `-`.

cloud-worker (`apps/cloud-worker/src/config/production-guard.ts`):

| Promenljiva                    | Odbija se kad                                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `DEMO_MAIL_ALLOWLIST`          | postavljena, ma koliko kratka                                                                                                  |
| `DATABASE_URL`                 | ako je postavljena: ista pravila kao u cloud-api                                                                               |
| `REDIS_URL`                    | lokalni host, bez lozinke (u adresi ili u `REDIS_PASSWORD`), lozinka kraća od 12 znakova ili probna reč                        |
| `REDIS_HOST`, `REDIS_PASSWORD` | kad `REDIS_URL` nije postavljen: host je lokalni ili nepostavljen (podrazumevano `localhost`), lozinka nepostavljena ili slaba |

Guard workera ne proverava `JWT_SECRET`, `CSRF_SECRET`, `GUEST_QR_SECRET` ni `PIN_LOOKUP_KEY`.

Još nisu spojeni i njihove liste se dodaju ovde kad uđu: admin-web (PR #451, start u produkciji) i
owner-mobile (PR #453, produkcijski build odbija http, localhost i razvojnu konfiguraciju).

### Gateway u restoranu

| Promenljiva                    | Pravilo                                                                                                         |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `CENTRAL_ADMIN_ROOT_KEYSET`    | ključevi produkcijskog Centralnog admina (`GET /v1/keys`); javni test ključ odbija start i pravljenje instalera |
| `FISCAL_PRODUCTION`            | `1` na produkcijskom gateway-u, inače prazno; druga vrednost odbija start                                       |
| `CENTRAL_ADMIN_ALLOW_INSECURE` | ne postavlja se                                                                                                 |

### Centralni Admin (`prod.env` i `app.env`)

| Promenljiva                              | Pravilo                                           |
| ---------------------------------------- | ------------------------------------------------- |
| `IMAGE_TAG`, `APP_ENV_FILE`              | obavezne                                          |
| `TUNNEL_TOKEN`                           | poseban tunel za Centralni Admin                  |
| `POSTGRES_PASSWORD`                      | hex, najmanje 16 znakova (preporuka 48)           |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | obe obavezne ako je `ALERT_PROVIDER=telegram`     |
| `DEMO_ADMIN_TOKEN`                       | ako se koristi, najmanje 32 znaka                 |
| `TRUST_PROXY`, `TRUSTED_PROXY_ADDRESSES` | tačne adrese proxy-ja, ne broj skokova i ne mreža |

Ne postavljaju se: `ADMIN_WEB_INSECURE_COOKIES`, `THROTTLE_MULTIPLIER`, `BILLING_EUR_CASH`.
`TRUST_CF_CONNECTING_IP=true` traži i `TRUST_PROXY`.

### Hotelski sistem

| Promenljiva                                              | Pravilo                                                                                 |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `HOTEL_ENV`, `HUB_ENV`                                   | tačno `production`                                                                      |
| `HOTEL_POSTGRES_PASSWORD`, `HOTEL_HUB_POSTGRES_PASSWORD` | nasumične, ne razvojne (`*_dev`)                                                        |
| `HOTEL_BIND_ADDR`                                        | `127.0.0.1`                                                                             |
| `HOTEL_WEB_ORIGIN`, `HUB_WEB_ORIGIN`                     | samo `https` origin-i, bez zvezdice; `HUB_WEB_ORIGIN` sadrži origin iz `HUB_PUBLIC_URL` |
| `CENTRAL_ADMIN_URL`, `HUB_CENTRAL_ADMIN_URL`             | tačno produkcijska adresa Centralnog admina (`https`)                                   |
| `HOTEL_ROOT_KEYSET`, `HUB_ROOT_KEYSET`                   | produkcijski koren; javni deo mora biti upisan i u kod                                  |
| `HOTEL_SECRET_KEY`                                       | base64url od tačno 32 bajta                                                             |
| `HUB_CENTRAL_ADMIN_TOKEN`                                | servisni token Centralnog admina (`pk_` i 43 znaka)                                     |
| `HUB_INTERNAL_TOKEN`                                     | najmanje 24 znaka (preporuka 43)                                                        |

Ne postavljaju se: `HUB_PAYMENT_PROVIDER`, `HUB_PAYMENT_MOCK_SECRET`, `HOTEL_SMOKE_PASSWORD`,
`CENTRAL_ADMIN_ALLOW_HTTP`, `HUB_CENTRAL_ADMIN_ALLOW_HTTP`. Turnstile ključevi su pravi ili ih nema.
