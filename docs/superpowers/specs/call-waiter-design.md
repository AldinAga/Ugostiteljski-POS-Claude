# Pozovi konobara / Zatraži račun: stanje i put do cilja

Date: 2026-12-18. Status: proposal (spec only, no code in this change). This document does not replace
`2026-09-26-guest-requests-design.md`; it records what that design became in code and what is still missing.
Every "exists" claim below names the file it was read in, in branch `docs/call-waiter-design` cut from `origin/master` (dd3253d3).
Nothing was run: no test, no staging check.

## 1. Cilj

Gost za stolom pritisne dugme u QR meniju, osoblje to vidi i čuje, jedan konobar potvrdi "preuzeto", gost vidi "Konobar dolazi",
a zahtev se zatvara. Ako niko ne odgovori, sistem to mora da primeti (eskalacija) i ne sme da laže gostu da je nešto uspelo.

## 2. Šta je već implementirano

Backend, `apps/cloud-api/src/modules/guest-requests/`:

- Tabela `guest_requests`: `schema/index.ts` (oko reda 3338) i migracija `database/migrations/0031_guest_requests.sql`.
  Kolone `id, tenant_id, location_id, table_id, type (call_waiter | request_bill), status (open | acknowledged), created_at,
  acknowledged_at, acknowledged_by`. CHECK na type, status i konzistentnost (`open` znači `acknowledged_at IS NULL`).
  Parcijalni unikatni indeks `(tenant_id, table_id, type) WHERE status = 'open'`, plus dva pomoćna indeksa.
- `POST /guest/requests` i `GET /guest/requests` (`guest-requests-guest.controller.ts`): samo gost token, sto se čita iz claim-a
  `guestTableId` (`guest-principal.ts`, `requireGuestTable`), telo nosi samo `type`. Idempotentno: drugi poziv vraća postojeći
  otvoren zahtev sa 200, novi je 201. `GET` vraća zahteve tog stola iz poslednja 2 sata.
- Rate limit: `guest-request-throttle.guard.ts`, po stolu (tenant + guestTableId), 5/min za kreiranje, 30/min za listu; uz to grubi
  IP limit 300/min na kontroleru. Brojač je u memoriji procesa.
- `GET /guest-requests?locationId&status=open` i `POST /guest-requests/:id/acknowledge` (`guest-requests-staff.controller.ts`):
  odbija gost token (`requireStaffPrincipal`), uslovni UPDATE `status='open'` daje jednog pobednika, drugi dobija 409
  "Zahtev je već preuzet", tuđ id je 404 (`guest-requests.service.ts`). Permisije: `orders.create` (gost), `orders.read` (osoblje),
  modul `orders`.
- Realtime: `guest-requests-events.service.ts` emituje, `kds/kds.gateway.ts` šalje `guest-request:created` i
  `guest-request:acknowledged` pretplaćenim osoblje soketima (poruka `guest-requests:subscribe`, mora `orders.read`, gost soket je odbijen).
- Push vlasniku: `GuestRequestsService.notifyCreated` diže događaj `guest.request_created` (pravilo u
  `notifications/notification-rule-engine.service.ts`, kanali in_app i push, bez cooldown-a). Samo za kreiranje, ne za preuzimanje.
- Vlasnički pregled: `owner/owner-live.service.ts` broji otvorene zahteve po lokaciji (`openGuestRequests`), prikaz u
  `apps/owner-mobile/src/screens/DashboardScreen.tsx`.
- Demo podaci: `demo-tenant/scenario/build-demo-scenario.ts`.

Gost, `apps/guest-web/`:

- `components/GuestRequestBar.tsx` (dva dugmeta u lepljivom podnožju, stanja idle, sending, open, acknowledged) i
  `stores/guestRequests.ts`. Tekstovi "Konobar je pozvan", "Račun je zatražen", "Konobar dolazi", "Nije uspelo — pokušajte ponovo".
  Anketiranje `GET /guest/requests` svakih 10 s samo dok je neki zahtev otvoren. Gost nema WebSocket.
- 401 briše sesiju i vraća gosta na ponovno skeniranje QR-a.
- i18n: `i18n/messages.ts`, ključevi `request.*` postoje na SR, EN i DE.

Kasa, `apps/pos-web/src/`:

- `stores/guestRequests.ts` (otvoreni zahtevi, dedup, spajanje WS i REST snimka, 409/404 se tretira kao "već preuzeto"),
  `hooks/useGuestRequestsRefresh.ts` (REST svakih 15 s), `hooks/useOrderReadyNotifications.ts` (WS pretplata i prijem),
  `components/GuestRequestsPanel.tsx`, `components/FloorPlan.tsx` (bedž na stolu), `components/GuestRequestIcon.tsx`.
- Toast ostaje dok neko ne pritisne "Preuzeto" (`persistent: true`), jedan zvuk po seriji.
- Zvuk: `utils/chime.ts`, Web Audio dvotonski signal, `AudioContext` se budi prvim dodirom ili tasterom (`installChimeUnlock`),
  greška zvuka se guta.
- Testovi: 5 fajlova u `modules/guest-requests/*.spec.ts`, `kds/kds.gateway.guest-requests.spec.ts`,
  `common/guards/guest-token-containment.e2e-spec.ts`, Postgres nivo `apps/cloud-api/test/postgres/guest-requests.postgres.spec.ts`,
  `pos-web` `stores/guestRequests.test.ts` i `hooks/useGuestRequestsRefresh.test.ts`, `guest-web` `stores/guestRequests.test.ts`.

## 3. Šta nedostaje do cilja

Ovo je procena iz čitanja koda, ne iz pokretanja.

1. Eskalacija bez odgovora ne postoji. Nema vremenskog praga, drugog zvuka, ni obaveštenja vlasniku ili šefu smene za zahtev koji visi.
2. Nema "zatvaranja" posle preuzimanja. Status ima samo `open` i `acknowledged`; preuzet zahtev nikad ne postaje "obavljen" i ne
   ističe. Gost ostaje na "Konobar dolazi" do 2 sata (prozor liste), a novi zahtev istog tipa je moguć tek jer indeks gleda samo `open`.
3. Nema mutiranja zvuka u pos-web (u `utils/chime.ts` i oko njega nema podešavanja). Nema ni zvučne politike za slučaj da konobar
   još nije dodirnuo ekran (zvuk tada ćuti, vidi se samo toast).
4. KDS (`apps/kds-web`) ne zna za zahteve gostiju. Grep po `kds-web/src` nalazi samo `guestCount` u pripremnim karticama. KDS gateway
   (`/ws/kds`) je samo transport.
5. Nema ograničenja po sesiji niti kratkog cooldown-a posle preuzimanja: gost može odmah da pošalje novi zahtev istog tipa čim je
   prethodni preuzet, a limit je samo 5/min po stolu. Brojač je u memoriji jednog procesa, pa ne važi preko više instanci i nestaje pri restartu.
6. Gost ne vidi šta se desilo ako je offline: poruka greške postoji, ali nema razlike između "nema mreže" i "server greška", niti
   automatskog ponavljanja.
7. Kasa nema vidljiv prikaz "WS pao, radim na pollingu". Ponovno povezivanje WS-a postoji (`ws.onclose` u `useOrderReadyNotifications.ts`),
   ali stanje nije prikazano osoblju.
8. pos-web tekstovi zahteva su tvrdo kodirani na srpskom (`guestRequestMessage`, `REQUEST_TEXT` u `FloorPlan.tsx`, naslov u
   `GuestRequestsPanel.tsx`). Nema EN/DE za osoblje.
9. Push vlasniku postoji samo za kreiranje; nema za preuzimanje ni za eskalaciju.
10. Komentar u `guest-request-throttle.guard.ts` kaže da kontroler nosi `@SkipThrottle()`, a kontroler stvarno nosi `@Throttle(300/min)`.
    Komentar je zastareo, ponašanje je ono iz koda.

## 4. Tok

Gost, kasa i potvrda, kako je danas i kako treba da bude:

1. Gost dodirne dugme. `POST /guest/requests`. Dugme je "Šaljem…", pa "Konobar je pozvan" tek kad server vrati 200 ili 201 (danas tako radi).
2. Server upisuje red, emituje WS događaj, diže push vlasniku. Kasa dobija toast, zvuk, bedž na stolu (danas radi).
3. Konobar dodirne "Preuzeto". `POST /guest-requests/:id/acknowledge`. Pobednik dobija 200, ostali 409 i bedž nestaje svuda (danas radi).
4. Gost pri sledećem poll-u vidi "Konobar dolazi" (danas radi, do 10 s kašnjenja).
5. Novo: zatvaranje. Zahtev prelazi `acknowledged` u `closed` (vidi odeljak 5) kad konobar dodirne "Gotovo", kad se račun za sto plati
   ili zatvori, ili posle isteka (predlog 15 min od preuzimanja). Gost tada vidi osnovna dugmad ponovo.
6. Novo: eskalacija. Ako zahtev ostane `open` duže od praga (predlog 90 s), kasa dobija drugi, drugačiji zvuk i crveni bedž, a vlasnik
   push `guest.request_escalated`. Posle drugog praga (predlog 4 min) obaveštava se i vlasnik na telefonu ponovo, jednom.

## 5. Tabela i događaj

Postojeće kolone ostaju. Predlog dodataka, jedna migracija (sledeći broj posle `0058`, ručno pisana po kućnom stilu):

- `status` proširiti CHECK-om na `open, acknowledged, closed`; `closed_at timestamptz null`; `closed_reason text null` (`done`, `bill_paid`, `expired`).
- `escalated_at timestamptz null` (jednom postavljeno, služi za dedup eskalacije).
- Uskladiti postojeći CHECK `(status = 'open') = (acknowledged_at IS NULL)`: za `closed` mora da važi `acknowledged_at IS NOT NULL OR closed_reason = 'expired'`.
  Ovo treba proveriti na Postgres nivou pre migracije, jer je trenutni CHECK u `0031` strog.
- Parcijalni unikatni indeks ostaje na `status = 'open'` (jedan otvoren po stolu i tipu).
- Tenant scoping: sve nove putanje čitaju `tenantId` iz tokena i uvek ga stavljaju u WHERE (kao danas); nova eskalaciona petlja radi po tenantu i lokaciji, nikad globalno bez tenant uslova u upitu koji menja redove.
- Novi događaji preko `GuestRequestsEventsService`: `guest-request:escalated`, `guest-request:closed`. KdsGateway ih prosleđuje isto kao postojeća dva.

## 6. Endpoint

Postojeći ostaju nepromenjeni. Dodaje se:

- `POST /guest-requests/:id/close` (osoblje, `orders.read`, ista 404/409 semantika, uslovni UPDATE `status='acknowledged'`).
- Eskalacija nije endpoint nego pozadinski posao (isti obrazac kao ostali radnici u `apps/cloud-api`, treba potvrditi koji scheduler se koristi; ovo
  nije pročitano u ovoj izradi).
- Rate limit: ostaje 5/min po stolu za kreiranje. Predlog dodatka: cooldown od 60 s po (sto, tip) posle `acknowledged`, da gost ne može
  odmah ponovo zvati. Server odgovara 429 sa `Retry-After`, gost vidi poruku sa odbrojavanjem.
- Token stola: već je claim `guestTableId` u gost tokenu (`auth-token.service.ts`), život sesije 3 h (`GUEST_SESSION_TTL_SECONDS` u `guest/guest.service.ts`).
- Dedup otvorenog zahteva: već rešen indeksom i petljom od dva pokušaja u `createForTable`.
- Brojač limita premestiti iz memorije procesa u deljeni sloj tek kad se cloud-api pokrene u više instanci (danas nije potrebno; vidi otvoreno pitanje 4).

## 7. Prikaz na kasi i na KDS-u

Kasa: postoji (toast, bedž na `FloorPlan`, panel). Dodati: brojač otvorenih u zaglavlju, crveno stanje za eskalirane, dugme "Gotovo" u panelu,
indikator "uživo / osvežavanje na 15 s" kad je WS pao.

KDS: ne postoji. Odluka vlasnika (pitanje 1) da li kuhinja uopšte treba da vidi pozive konobara. Ako da, najmanja izmena je traka na vrhu
`kds-web` sa tekstom stola, bez zvuka i bez dugmeta za preuzimanje (preuzima samo kasa), preko postojeće WS veze koju KDS već ima.

## 8. Zvuk

Postojeće: Web Audio, jedan signal po seriji, buđenje `AudioContext`-a prvim dodirom (`pos-web/src/utils/chime.ts`).
Predlog: podešavanje "Zvuk poziva" (uključeno, isključeno) u lokalnom skladištu uređaja, a eskalacija koristi drugi, jači signal koji ponavlja
na 30 s dok je zahtev eskaliran. Ako je `AudioContext` i dalje `suspended` (niko nije dodirnuo ekran), kasa prikazuje traku "Dodirnite za zvuk"
umesto da ćuti. Zvuk nikad ne sme da blokira toast; greška se guta kao i danas.

## 9. Preuzeto i rok bez odgovora

Preuzimanje: kao danas (jedan pobednik, 409 za ostale). Rok: `open` duže od 90 s postavlja `escalated_at` i šalje događaj; duže od 4 min šalje
vlasniku push. Brojevi su predlog i treba ih potvrditi (pitanje 2). Zahtev koji nikad niko ne preuzme ističe posle 30 min kao `closed/expired`
da gost ne ostane zaključan.

## 10. Zaštita od zloupotrebe

- Tuđi sto: nemoguć po konstrukciji, sto dolazi iz potpisanog tokena, a `resolveTable` filtrira po tenantu i aktivnosti stola/zone.
- Lažni pozivi: deljeni QR kod koji neko fotografiše važi dok je token stola u opticaju; sesija traje 3 h. Predlog: ograničenje od 6 zahteva
  po sesiji i po satu, 429 posle toga, i oznaka u `GuestRequestView` za osoblje "gost je poslao N poziva za 10 min".
- Cooldown posle preuzimanja (odeljak 6).
- Gost soket ne postoji i WS gost je odbijen (`kds.gateway.ts`), pa gost ne može da čita tuđe zahteve.
- Ne postoji mehanizam da vlasnik blokira QR token stola odmah; to je otvoreno pitanje 3.

## 11. Offline ponašanje

Gost bez mreže: dugme ne sme da pređe u "pozvan". Danas se to poštuje (promena stanja tek posle odgovora servera). Dodati razliku u poruci:
"Nema veze sa internetom, konobar nije pozvan" (offline, `navigator.onLine` i neuspeh mreže) naspram "Nije uspelo, pokušajte ponovo" (server).
Bez tihog ponavljanja u pozadini, da gost ne dobije poziv posle pola sata. Dodir ostaje jedini okidač.
Osoblje: WS pada na REST polling svakih 15 s, što već postoji. Dodati vidljivu oznaku stanja veze.
Nema offline putanje preko `site-gateway` za goste (van opsega, kao i u starom speku).

## 12. Pristupačnost i i18n

Gost: dugmad su prava `button` sa `aria-busy`, `aria-live="polite"` i porukom greške sa `role="alert"` (već u `GuestRequestBar.tsx`). Proveriti
kontrast i minimalnu visinu 48 px, ostale sigurnosne stvari stoje u starom speku. Pulsiranje bedža mora da poštuje `prefers-reduced-motion`
(stari spek to traži; u ovoj izradi CSS nije proveren).
Kasa: bedž je zasebno dugme sa `aria-label` (`FloorPlan.tsx`). Zvučni signal ne sme biti jedini nosilac informacije (toast i bedž ostaju).
i18n: guest-web ima SR/EN/DE. pos-web nema; novi i postojeći tekstovi zahteva za osoblje (`guestRequestMessage`, `REQUEST_TEXT`, naslov panela,
"Preuzeto", nove poruke eskalacije) treba prevesti na SR, EN, DE. Nove gost poruke: `request.offline`, `request.cooldown`, `request.tooMany`,
`request.closed` u sva tri jezika, a `i18n.test.ts` u guest-web proverava da svi jezici imaju iste ključeve.

## 13. Testovi i migracija

- cloud-api (Jest): `close` uslovni UPDATE i 409; eskalacija se okida jednom (`escalated_at`); cooldown daje 429 sa `Retry-After`; tenant scoping
  nove putanje; gost token ne može na `close`.
- Postgres nivo (`test/postgres/guest-requests.postgres.spec.ts`): novi CHECK, parcijalni indeks i dalje jedan otvoren, istovremeno `close` ima jednog pobednika,
  migracija se primenjuje na bazi sa starim redovima.
- pos-web (Vitest): store za eskalirano stanje, zvuk se ne pokreće u mute režimu, oznaka veze.
- guest-web (Vitest): razlika offline i greška servera, cooldown prikaz, ključevi u sva tri jezika.
- Testovi moraju da padnu bez izmene koju provere (mutaciona provera), posebno cooldown i eskalacija.
- Migracija: ručno pisana SQL + journal zapis, `/create-migration` iz repoa, isti stil kao `0031`.
- Ništa od ovoga nije napisano ni pokrenuto.

## 14. Otvorena pitanja za vlasnika

1. Da li kuhinja (KDS) treba da vidi pozive konobara, ili samo kasa i telefon vlasnika?
2. Pragovi eskalacije: 90 s i 4 min su predlog. Koji su pravi za vaše lokale?
3. Da li vlasnik treba da može da isključi ili zameni QR token stola odmah, ako ga neko zloupotrebljava?
4. Da li cloud-api radi u jednoj instanci i ostaće tako? Od toga zavisi da li brojač limita treba iz memorije u bazu.
5. Ko zatvara zahtev: konobar dugmetom "Gotovo", automatski kad se račun plati, ili oba?
6. Treba li osoblju prikaz na srpskom, engleskom i nemačkom, ili samo srpski za sad?

## Sažetak

1. Funkcija već radi od kraja do kraja: gost, cloud-api, WS push i kasa postoje u master grani, sa testovima na tri nivoa.
2. Postoje tabela `guest_requests` (migracija 0031), `POST/GET /guest/requests`, preuzimanje sa jednim pobednikom i 409.
3. Sto dolazi samo iz tokena (`guestTableId`), dedup radi parcijalni indeks, limit je 5/min po stolu u memoriji procesa.
4. Kasa ima toast, zvuk (Web Audio), bedž na stolu i REST polling na 15 s kao rezervu za WS.
5. Nedostaju eskalacija bez odgovora, zatvaranje posle preuzimanja, mutiranje zvuka i cooldown posle preuzimanja.
6. KDS ne zna za zahteve gostiju, a pos-web tekstovi su samo na srpskom (guest-web ima SR/EN/DE).
7. Predlog: status `closed`, `escalated_at`, `POST /guest-requests/:id/close`, pragovi 90 s i 4 min, poruke za offline i cooldown.
8. Ništa nije pokrenuto ni testirano u ovoj izradi; pragovi i KDS odluka čekaju vlasnika (odeljak 14).
