# Produkcija na NAS-u pod ald1n.com (predlog)

Datum: 2026-12-10. Status: predlog. Ništa od ovoga nije primenjeno: nema DNS izmena, izmena rutera,
sertifikata ni deploya. Svaki korak iz odeljka 9 traži vlasnikovu potvrdu.

Smer koji je vlasnik dao: glavni domen je `ald1n.com`, svaka usluga dobija svoj poddomen, a sve živi na
NAS-u (Synology DS920+, 192.168.1.199). Ovaj dokument nadograđuje
`docs/superpowers/plans/2026-12-09-https-pos-ald1n-com.md` (Caddy, `pos.ald1n.com`) i ne menja njegove izbore
(Caddy na 18080/18443, ruter prosleđuje 80 i 443).

## 1. Poddomeni

Šema je `<usluga>.ald1n.com` za produkciju i `<usluga>.stg.ald1n.com` za staging. Staging ostaje
dostupan samo iz LAN-a (Pi-hole vraća interne adrese), pa mu javni DNS zapisi ne trebaju. Jedan
džoker-sertifikat bi tražio DNS-01 izazov, a unlimited.rs nema poznat API, zato ide jedan sertifikat po
imenu preko HTTP-01.

| Poddomen              | Usluga                                              | Javno?                        | Upstream (NAS)         |
| --------------------- | --------------------------------------------------- | ----------------------------- | ---------------------- |
| `pos.ald1n.com`       | cloud-api: `/api/v1`, `/updates`, `/ws`, `/uploads` | da, jedino ovo je obavezno    | 127.0.0.1:23000 (prod) |
| `admin.ald1n.com`     | admin-web (Upravljanje lokalom)                     | opciono, tek posle odeljka 6  | 127.0.0.1:23001        |
| `kasa.ald1n.com`      | pos-web                                             | opciono                       | 127.0.0.1:28081        |
| `kuhinja.ald1n.com`   | kds-web                                             | opciono                       | 127.0.0.1:28082        |
| `meni.ald1n.com`      | guest-web (QR meni)                                 | da, kad se QR kodovi štampaju | 127.0.0.1:23005        |
| `vlasnik.ald1n.com`   | owner-mobile web                                    | opciono                       | 127.0.0.1:23006        |
| `centralni.ald1n.com` | Centralni admin (web + API)                         | ne, LAN ili VPN               | 3100 / 4100            |
| `hotel.ald1n.com`     | Hotelski sistem                                     | odluka vlasnika               | 4200 / 4201            |

Gateway u restoranu ne dobija javni poddomen: on zove `pos.ald1n.com` prema napolje, a kasa i kuhinja
mu pristupaju iz lokala.

Poddomeni označeni kao opcioni se ne otvaraju dok se ne reši odeljak 6 (CORS, bundle-ovi, demo podaci).
Prva faza je samo `pos.ald1n.com` i, kad zatreba, `meni.ald1n.com`.

## 2. Reverse proxy i TLS

Caddy ostaje: kontejner `pos-https-claude` u host mreži, Let's Encrypt (HTTP-01), `infrastructure/https/`.
Za svaki novi poddomen u `Caddyfile` dolazi po jedan blok sa istim zaglavljima kao `pos.ald1n.com`.

Dva uslova u cloud-api, bez kojih proxy ne radi kako treba:

1. `TRUST_PROXY_HOPS=1` u produkcijskom `.env`. Bez toga cloud-api vidi IP kontejnera umesto klijenta, pa
   throttling i audit log ne vrede. Vrednost se čita u `apps/cloud-api/src/config/config.schema.ts`
   (podrazumevano 0).
2. `PUBLIC_BASE_URL=https://pos.ald1n.com`. Staging ima `http://192.168.1.199:13000`; logo restorana i
   manifest ažuriranja grade URL iz ove vrednosti.

`CORS_ORIGINS` u produkciji su samo https adrese poddomena iz odeljka 1 koji su stvarno otvoreni. Nikad
`http://192.168.1.199:...` i nikad `*`.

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
| Kontejneri       | `pos-*-claude`                                | `pos-*-prod`                                                     |
| Baza             | `pos-postgres-claude`, volumen `claude-pos_*` | `pos-postgres-prod`, svoj volumen, bez seed-a                    |
| Redis            | `pos-redis-claude`                            | `pos-redis-prod`, svoj volumen                                   |
| Tajne            | `/volume1/ci/pos/staging.env` (mode 600)      | `/volume1/prod/pos/prod.env` (mode 600), druge vrednosti za sve  |
| `APP_ENV`        | `development`                                 | `production`; seed i demo prijava isključeni                     |
| Deploy           | `infrastructure/nas/deploy.sh`                | isti skript sa `TARGET=prod`, vidi ispod                         |

Pravila odvajanja:

- Nijedna tajna nije zajednička: JWT, ključ za potpisivanje entitlement-a, token izdavača manifesta,
  lozinka baze. `gen-secrets.js` pravi nove za `prod.env`; staging vrednosti se nikad ne kopiraju.
- Produkcijski portovi se vezuju na `127.0.0.1` (`127.0.0.1:23000:3000`), jer ih samo Caddy sme
  zvati. Tako i greška u ruteru ne izlaže aplikaciju mimo TLS-a.
- Baza i redis ne objavljuju port, kao i na stagingu.
- Produkcijska baza se pravi praznom migracijom. Migracija `0050` (`delivery_platform_configs`) na
  produkciji ne postoji još ništa da duplira, pa duplikata nema; provera duplikata se radi na stagingu
  pre njegovog deploya.

Izmena `deploy.sh` (nije urađena): parametar `TARGET=staging|prod` bira koren, compose projekat, env fajl
i ime kontejnera. Za `prod` obavezno traži zelen CI za taj SHA bez izuzetka (`SKIP_CI_GATE` se za prod ne
prihvata), pravi `pg_dump` pre pokretanja i zahteva da je isti SHA prethodno prošao na stagingu.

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

Probni restore: jednom mesečno, ručno ili iz GitHub Actions kroz SSH, vratiti poslednji dnevni dump
u prazan privremeni Postgres, pokrenuti `infrastructure/backup/restore-drill-checks.sql` i uporediti broj
redova u `orders`, `payments`, `tenants` sa produkcijom. Backup koji nije vraćen nije backup; prvi probni
restore se radi pre nego što u produkciju uđe prvi pravi račun.

## 6. Šta mora da se reši pre javnog otvaranja

Iz plana, odeljak 8, i iz stanja bundle-ova:

- Frontend bundle-ovi (`admin-web`, `pos-web`, `kds-web`, `guest-web`, `owner-mobile`) imaju
  `NEXT_PUBLIC_API_URL` i slične vrednosti ugrađene u build. Za svaki poddomen se gradi poseban
  produkcijski bundle sa `https://pos.ald1n.com`, a staging bundle-ovi se ne ponovo koriste.
- Demo seed, `LEGACY_PIN_LOGIN_ENABLED` i poznate lozinke ne smeju postojati u produkcijskoj bazi.
  Preduslov je guard u seed skriptu koji odbija rad pod `APP_ENV=production` (vidi listu otvorenih
  stavki u `ORKESTRACIJA.md`).
- Veza sa Centralnim adminom: produkcija dobija svog „roditelja“ (zaseban proizvod i servisni tokeni u
  Centralnom adminu), ne staging tokene.
- Rate limit na Caddy-ju za `/api/v1/auth/*` (modul `caddy-ratelimit` nije u osnovnom image-u; ako se
  ne gradi poseban image, ostaje throttling u cloud-api uz `TRUST_PROXY_HOPS=1`).

## 7. Rizici jedne kućne mašine

| Rizik                                 | Posledica                                                    | Ublažavanje                                                                                                               |
| ------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Nestanak struje                       | cloud-api nedostupan; kase rade lokalno preko gatewaya       | UPS sa DSM integracijom (bezbedno gašenje), gateway nastavlja offline, red se prazni po povratku                          |
| Pad interneta ili promena javne IP    | restorani ne mogu u oblak; `pos.ald1n.com` pokazuje u prazno | gateway je offline-first; DDNS ili statična IP (pitanje vlasniku); eventualno LTE rezervni link                           |
| CGNAT ili ISP blokira 80/443          | Let's Encrypt ne može da izda sertifikat                     | provere iz plana (odeljak 2); rezerva Cloudflare Tunnel samo za poddomene                                                 |
| Kvar diska (DS920+ ima RAID u DSM-u?) | gubitak baze                                                 | SHR/RAID 1 ako postoje dva diska; to nije backup, backup je odeljak 5                                                     |
| Kvar celog NAS-a                      | potpuni prekid dok se ne nabavi nova mašina                  | šifrovan dump van kuće + dokumentovan restore na drugoj mašini; vreme oporavka se meri na probi                           |
| Greška pri deploy-u na produkciju     | prekid rada                                                  | gate na zelen CI + isti SHA prošao staging + backup pre starta + `incident-bad-release-rollback.md`                       |
| Kompromitacija NAS-a (jedna meta)     | pristup bazi svih restorana                                  | zaštitni zid, ažuriranja DSM-a, 2FA, odvojeni korisnici, tajne van image-a, VPN za administraciju                         |
| Isti NAS drži staging i produkciju    | staging build oduzima RAM i disk produkciji                  | builder izvan radnog vremena restorana; ograničenja memorije po kontejneru; ako se ponavlja, produkcija na zasebnu mašinu |
| Isticanje sertifikata                 | https prestaje da radi                                       | Caddy obnavlja sam; spoljni monitor na health URL (pitanje vlasniku iz plana, tačka 9)                                    |

Iskreno: za ugostiteljske lokale koji plaćaju za uslugu, jedna kućna mašina bez UPS-a i bez backup-a van
kuće nije produkcija. Prvi plaćeni klijent treba da sačeka UPS, backup van kuće i izveden probni restore.

## 8. Pitanja za vlasnika

1. Statična ili dinamička javna IP? Ako dinamička, statična od ISP-a ili DDNS?
2. Koji poddomeni idu u prvu fazu: samo `pos` ili i `meni`?
3. Da li se admin-web (`admin.ald1n.com`) otvara javno, ili ostaje LAN/VPN?
4. Gde idu backup-i van kuće (B2, Hetzner, drugo) i ko drži ključ za šifrovanje?
5. Ima li NAS UPS? Ima li DS920+ dva diska u RAID-u?
6. Hotelski sistem i Centralni admin: javno ili samo LAN/VPN?
7. Produkcija na istom NAS-u dok nema plaćenih klijenata, ili odmah na zasebnoj mašini?

## 9. Redosled (svaki korak traži potvrdu vlasnika)

1. Odgovori na odeljak 8.
2. DNS: A zapis `pos` i, kad zatreba, ostali, u unlimited.rs panelu (radi vlasnik).
3. Ruter: spolja 80 -> NAS:18080, 443 -> NAS:18443 (radi vlasnik).
4. NAS: `claude-https` (Caddy) sa staging sertifikatom, pa pravim; zatim `claude-pos-prod` sa praznom bazom.
5. Izmena `deploy.sh` (`TARGET=prod`) i guard u seed skriptu, kao PR sa testovima.
6. Prvi probni restore iz odeljka 5, pa tek onda prvi pravi tenant.
