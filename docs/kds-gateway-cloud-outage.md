# KDS kroz gateway kada oblak nije dostupan

Pitanje: gateway u restoranu radi (LAN), a veza gatewaya sa cloud-api je pala. Da li KDS nastavlja da radi?

Kratak odgovor: tabla ostaje i radi iz lokalne kopije, ali sa ograničenjima. Uputstvo za osoblje je u `docs/kds-uputstvo-bez-interneta.md`. Dizajn lokalne table je u `docs/kds-offline-gateway-design.md`.

Ranija verzija ovog dokumenta tvrdila je da gateway nema svoj KDS board ni red za bump. To više ne važi: gateway drži lokalnu tablu i kopiju aktivnih narudžbi iz oblaka (tabele `kds_cloud_mirror_*`).

## Šta gateway radi

- Dok je oblak živ, gateway proxy-juje KDS pozive u oblak i preko njih puni lokalnu kopiju aktivnih narudžbi po stanici (`kds_cloud_mirror_state`, `_orders`, `_items`, sa vremenom poslednje dobre kopije).
- Kad oblak ne odgovara, `GET /kds/board` služi lokalnu tablu. Odgovor nosi `source: 'local'` (i zaglavlje `x-kds-source: local`), `lastSyncedAt` (vreme poslednje dobre kopije, ili `null`) i `mirrorEmpty: true` samo kad kopija nikad nije napunjena. Stavke iz kopije nose `mirrored: true`.
- Bump stavke iz kopije dok nema oblaka (`preparing` ili `ready`) gateway stavlja u isti izlazni red kao i lokalne stavke (događaj `kds.item.bumped.offline`, id narudžbe i stavke su oblačni) i odgovara 202 sa `pendingSync: true`. Tabla odmah pokazuje novi status, označen kao "nije poslato", sve dok oblak ne odgovori; ako oblak odbije događaj (`item_cancelled`, `order_not_found`, `no_kitchen_ticket`, `invalid_payload`) ili ga ignoriše (`transition_not_allowed`), stavka dobija `syncFailed` i kratak razlog. Isti status ponovo je 200 `noop`, a korak unazad je 409 `KDS_TRANSITION_NOT_ALLOWED`. Kad oblak odgovara, bump ide direktno u oblak kao i pre. Bump stavki koje su nastale lokalno ide kroz isti red (opis u dizajn dokumentu).
- Kopija se seče po starosti osvežavanja: kopija koja nije osvežena duže od `MIRROR_MAX_AGE_HOURS` (12 h, `apps/site-gateway/src/components/kds/kds-cloud-mirror.ts`) smatra se zastarelom i briše se, i pri upisu i pri čitanju. Znači da posle više od 12 h bez veze tabla u prekidu postaje prazna. Završene (spremne) stavke ostaju u kopiji još 15 min (`MIRROR_FINISHED_RETENTION_MINUTES`), jedan odgovor table nosi najviše 300 narudžbi. Prazan mirror viđen na stagingu ispravljen je u #406 (uzrok: seč po starosti, prema orkestratoru).
- Gateway sam odgovara i na `TERMINAL_NOT_LINKED` / `TERMINAL_PENDING` (503), `DEVICE_UNAUTHORIZED` (401) i 401 bez koda (oblak je odbio kredencijal samog gatewaya; KDS to prikazuje kao "Gateway nije povezan sa oblakom. Obratite se menadžeru.", što nije pad interneta). Pad interneta ne tretira se kao mrtav uređaj; kredencijal ostaje.

## Šta KDS (kds-web) tada radi

Provereno uživo na test gateway-u 23.12.2026 (staging `43b82820`, oblak prekinut samo za taj gateway):

- Naslov postaje "Lokalna tabla", a zaglavlje "Nije uživo od HH:MM" (crveno). Dok je izvor lokalan, nikad "Uživo".
- Narudžbe iz kopije ostaju na tabli sa svim stavkama (tri narudžbe, pet stavki ostalo je na ekranu).
- Bump stavke iz oblaka vraća gore navedeni 503; kds-web pokazuje poruku gateway-a umesto opšte greške, a stavka ostaje u starom stanju (ova obrada ušla je u #409).
- `POST /auth/ws-ticket` (oblakov tiket za `/ws/kds`) vraća 500 dok nema oblaka. kds-web to prima tiho: bez greške na ekranu, ponovni pokušaji idu sa backoff-om (3 s do 30 s), a polling table (3 s) nastavlja. Gateway ima i svoj soket za taj slučaj, `/ws/kds-local` (odeljak ispod); koristi ga samo klijent koji ga zna, a ostali ekrani ostaju na pollingu.
- Kad oblak ponovo odgovori, zaglavlje se vraća na "Uživo" i tabla se osveži bez ručnog reload-a.

Iz koda i testova (nije viđeno uživo): ekran restartovan u prekidu prikazuje poslednji sačuvan snimak iz localStorage ("Poslednje stanje HH:MM ... Nije uživo", keš 12 h); prazna lokalna kopija sa `mirrorEmpty: true` piše "Lokalna kopija još nije popunjena. Sačekaj vezu sa oblakom."; dugme za označavanje je onemogućeno na stavci sa `mirrored: true` dok je izvor lokalan.

## Soket bez oblaka: `/ws/kds-local`

Bez oblaka kuhinjski ekran nije imao soket, pa je tablu čitao pollingom na 3 s. Gateway sada ima svoj soket iz sopstvenih podataka (`apps/site-gateway/src/api/kds-local-socket.ts`). Oblak se za njega nikad ne zove.

- **Prijava.** Ekran traži gateway tiket (`POST /api/ws-ticket`, jednokratan, 30 s) i otvara `/ws/kds-local?ticket=`. Tenant i lokacija se uzimaju iz uređaja kome je tiket izdat, nikad iz okvira. Okvir `auth` se prima i ignoriše.
- **Okviri.** Klijent šalje `board:subscribe` sa `{locationId, stationId}` i `board:snapshot:request`. Server šalje `board:sync` (isto telo kao `GET /api/backend/kds/board`, uključujući `source: 'local'`, `lastSyncedAt`, `mirrorEmpty`, `licenceLock`) i `order:updated` samo sa `orderId` kad se red u kuhinji promeni; ekran tada ponovo čita tablu. Ako se u jednom krugu promeni više od 20 narudžbi, stiže jedna nova tabla.
- **Šta se proverava, kao na REST rutama.** Origin (4403), uređaj sa lokacijom, da gateway nije opozvan i da uređaj nije "na čekanju" ili nepovezan (4403, razlog je REST kod: `TERMINAL_NOT_LINKED` / `TERMINAL_PENDING`), licenca (4423), da oblak nije odbio taj ekran (4403), najviše 8 soketa po uređaju (4429), okvir do 4 KB (1009), neispravan okvir (4400). Uređaj se pri svakom slanju i pingu čita iz baze iznova, pa ekran odjavljen preko `DELETE /api/pairing/devices/:id` dobija 4403 umesto nove table. Soket bez odgovora na ping (25 s) se prekida, pa mrtvi ekrani ne pune limit.
- **Licenca.** Običan istek pretplate ostavlja tablu čitljivom (`licenceLock: 'expired'`), a tiket se i tada izdaje: `POST /api/ws-ticket` ide kroz isti kuhinjski gate kao ostala čitanja. Blokirana licenca (suspendovana, opozvana, otkazana) dobija 423, a neaktivirana 402.
- **Promene.** Gateway ih hvata ispitivanjem lokalne tabele na 500 ms, i to samo dok je neki ekran povezan. Ograničenje: kasnije se može zameniti događajem iz mesta gde se red upisuje.

Nije provereno uživo: testovi vode pravi gateway sa pravim `ws` klijentima nad SQLite-om, ali nijedan pravi kuhinjski ekran ni Windows servis. Klijentska strana (kds-web) je posebna promena.

## Poznata ograničenja

- Stavke iz oblaka ne mogu da se označe dok nema veze.
- Nove narudžbe sa kase u prekidu (lokalni broj "L-12 · čeka oblak") i označavanje stavki nastalih u prekidu prema dizajnu rade preko lokalnog reda, ali to još nije viđeno uživo.
- Cloud build kds-web-a posle potpunog offline reload-a vodi na `/login`, jer je `/auth/me` NetworkOnly i sesija postoji samo kao HttpOnly kolačić. Ovo se ne odnosi na ekran koji se služi preko gateway-a, ali se odnosi na cloud build. Ovo je trenutno ponašanje (nalaz iz PR-a #390); vlasnik o tome nije odlučio, a vodi se kao otvoreno pitanje sa preporukom da ostane kakvo jeste.

## Nije provereno

Pun tok sa novom narudžbom sa kase u prekidu i sinhronizacijom posle povratka veze nije viđen uživo.
