# Demo režim i kartično/split plaćanje: inventura stanja i šta fali

**Status:** samo čitanje koda, bez izmena. Osnova je `origin/master` na `dd3253d3` (2026-12-18).
**Metod:** svaka tvrdnja ima `fajl:linija` (putanje od `apps/`). Šta nisam proverio nosi oznaku [NEPROVERENO].
**Važno:** obe stavke feature reda iz memorije ("modifikatori → pozovi konobara → demo → kartica/split") su već
projektovane i najvećim delom isporučene. Postojeći dokumenti:
`docs/superpowers/specs/2026-09-27-demo-tenant-design.md`, `2026-09-29-card-and-split-payment-design.md` i istoimeni planovi
u `docs/superpowers/plans/`. Ovaj dokument ne ponavlja dizajn, nego meri šta je od njega stvarno u masteru i šta ostaje.

Imena chatova po `ORKESTRACIJA.md` (tabla po chatu): 2 Centralni Administrator, 4 Ugostiteljski POS (kasa), 5 Fiskalizacija,
6 KDS, 8 QR meni (guest-web), 9 Cloud API, 10 admin-web, 13 NAS/CI. U zadatku je chat 5 naveden kao site-gateway/kasa-sync;
u tabli je chat 5 "Fiskalizacija". Za site-gateway zato predlažem "chat 5 (fiskal/gateway)" i molim vlasnika da potvrdi.

---

## A. Demo režim

### A.1 Šta postoji

| Oblast | Stanje | Dokaz |
|---|---|---|
| Oznaka demo tenanta | postoji | `tenants.is_demo` (default false), `demo_seeded_at`, `demo_seed_version`: `cloud-api/src/database/schema/index.ts:66-68` |
| Odvajanje od produkcije | postoji, ali samo kao poseban tenant sa flagom, bez odvojene baze | `DemoTenantService.create` pravi novi tenant sa `isDemo: true`, slug `demo-<hex>`: `cloud-api/src/modules/demo-tenant/demo-tenant.service.ts:135-198` |
| Generator scenarija | postoji, deterministički po seed-u, vremena relativna na "sada" | `demo-tenant/scenario/build-demo-scenario.ts`, `demo-scenario.writer.ts` (903 reda) |
| Reset | postoji, u jednoj transakciji, `SELECT ... WHERE is_demo FOR UPDATE` pa brisanje i ponovni upis | `demo-tenant.service.ts:200-235`, `demo-data-purger.ts:16-21` |
| Brisanje celog demoa | postoji, isti guard | `demo-tenant.service.ts:237-242`, `demo-data-purger.ts:43-54` |
| Registar tabela (reset/preserve/global) | postoji, a postgres test poredi sa `information_schema` pa nova tabela obara build | `demo-tenant/demo-table-policy.ts:1-40`, spec `test/postgres/demo-table-policy.postgres.spec.ts` |
| Svež kredencijal po demou i po resetu | postoji, lozinka `Demo-<random>`, PIN-ovi nasumični, prikazuju se jednom | `demo-tenant.service.ts:65-92` |
| Lokalna licenca (sve module, 365 dana, obnova pri resetu) | postoji | `demo-tenant/demo-licence.ts:73-93`, poziv `demo-tenant.service.ts:193,230` |
| Preskakanje parent sync-a licence | postoji | `parent-link/parent-sync.service.ts:126` i `:176` |
| Jedini ulaz | CLI skripta, nema HTTP rute | `cloud-api/src/scripts/demo-tenant.ts:1-15`, `cloud-api/package.json:28` (`db:seed:demo`: create / reset / remove / list) |
| Oznaka u aplikacijama | postoji u admin-web, pos-web, kds-web, guest-web | `admin-web/components/DemoChip.tsx:7`, `DashboardHeader.tsx:36`; `pos-web/src/components/DemoChip.tsx:5` (OrdersPage:140, PaymentPage:328, RecentReceiptsPage:58); `kds-web/src/components/DemoChip.tsx:6`; `guest-web/src/routes/MenuPage.tsx:208` |
| Izvor oznake u klijentima | `GET /auth/me` vraća `tenant.isDemo`; guest-web dobija `isDemo` iz guest sesije | `cloud-api/src/modules/auth/auth.controller.ts:145-157`, `auth/employee.service.ts:212`, `guest/guest.service.ts:97,123` |
| Fiskal u demou | gateway profil `mock` daje račune sa prefiksom `MOCK-` | `site-gateway/src/components/fiscal/mock-provider.ts:1-15`, izbor provajdera `fiscalization.service.ts:824-830` |
| Notifikacije, e-mail, push, webhook | globalni izbor provajdera u workeru, podrazumevano `noop` | `cloud-worker/src/config/index.ts:45,74,94`, fabrika `cloud-worker/src/notifications/webhook-provider.factory.ts:26-37` |
| Test pokrivenost | postoji: izolacija purgera, concurrency, reset, writer, tabele | `cloud-api/test/postgres/demo-*.postgres.spec.ts` (5 fajlova) |
| Docs za vlasnika | prezentacija i uputstvo pominju demo; plan produkcije zabranjuje demo seed u produkciji | `docs/deploy/produkcija-ald1n.md:56,103,115,131,218` |

Pored tenanta pravljenog skriptom postoji i stari "seed" demo tenant (`slug demo`, fiksna lozinka `Demo!1234`):
`cloud-api/src/database/seed.ts:311`, `seed-credentials.ts:22`. NAS deploy ga seeduje kad ga nema:
`infrastructure/nas/remote-deploy.sh:96-103`.

### A.2 Tabela: postoji / delimično / fali

| Zahtev | Ocena | Napomena |
|---|---|---|
| Demo tenant sa flagom | postoji | |
| Zaštita da reset/brisanje nikad ne dotakne pravi tenant | postoji | lock i predikat na `is_demo`, `demo-data-purger.ts:16-21`, `demo-tenant.service.ts:223-228` |
| Reset na svež scenario | postoji | |
| Centralni admin UI za "Napravi / Resetuj / Obriši" | fali | dizajn ga traži (`2026-09-27-demo-tenant-design.md` §3.3, §3.5), ali `apps/` više nema central-admin; kod kaže da je HTTP ruta uklonjena sa starim centralnim adminom (`scripts/demo-tenant.ts:2`). Chat 2 (Centralni Administrator, drugi repo) [NEPROVERENO: da li ga već ima] |
| DEMO oznaka u svim web aplikacijama | postoji | owner-mobile nema oznaku: `grep isDemo apps/owner-mobile` nije dao pogodak |
| Server-side blokada stvarnih spoljnih efekata za demo tenant | fali | `isDemo` se čita samo na 4 mesta: `/auth/me`, guest, parent-sync, seed. Nema provere u fiskalu, webhook/push/e-mail dispatch-u, delivery integracijama ni na plaćanjima |
| Tvrda garancija "Noop/Mock za sve integracije" | delimično | podrazumevano je `noop` i `mock` (vidi gore), ali je izbor globalan po procesu i po gateway profilu, ne po tenantu. Demo na istom worker-u kao produkcija koristi isti provajder kao produkcija |
| Demo integracione konfiguracije se preživljavaju reset | delimično, rizik | `notification_webhook_endpoints` i `delivery_platform_configs` su `preserve`: `demo-table-policy.ts:63,65` |
| Odvojena infrastruktura (druga baza, drugi domen) | fali | isti Postgres i isti API. Plan produkcije zasad rešava samo zabranom seeda u produkciji (`produkcija-ald1n.md:218`) |
| Automatski/zakazani reset | fali | izričito van opsega u dizajnu (§6) |
| Samouslužna prijava za demo | fali | izričito van opsega (§6) |
| Demo u owner-mobile | fali [NEPROVERENO: da li je potrebno] | |
| Demo kartica i split scenario (račun podeljen na više plaćanja) | fali [NEPROVERENO] | `build-demo-scenario.ts` nisam otvorio do kraja; metode CASH i CARD postoje (`demo-menu.ts:203-204`), ali da li ijedna porudžbina ima više plaćanja nisam proverio |

### A.3 Zavisnosti

1. Chat 2 (central admin UI) za dugmad create/reset/remove; do tada skripta na NAS-u.
2. Chat 9 (cloud-api) za server-side guard po tenantu (A.5).
3. Chat 13 (NAS, CI) za pravila deploya: ne seedovati demo u produkciju, ne mešati ga sa produkcionim bazom.
4. Chat 5 (fiskal/gateway) ako se želi da gateway odbije `provider = 'http'` za demo tenant.

### A.4 Rizici

1. **Lažni uspeh fiskala.** Mock daje `MOCK-` brojeve, što je ispravno za demo. Obrnuto je opasno: gateway uparen na demo tenant sa profilom `http` bi poslao stvarne račune poreskoj. Gateway ne zna za `is_demo` ([NEPROVERENO]: da li sinhronizacija profila nosi taj podatak). Zaštita danas je samo operativna.
2. **Stvarne poruke iz demoa.** Ako worker ima `EMAIL_PROVIDER=http`, `PUSH_PROVIDER=expo` ili `WEBHOOK_PROVIDER=http`, demo događaj (npr. alarm razlike u kasi, `raiseCashDifferenceEvent` u `payments/payment.service.ts:623`) ide istim putem kao stvarni. Demo zaposleni imaju adrese tipa `marko@demo.rs` (`demo-menu.ts:291`), pa e-mail ide na tuđu domenu. Webhook endpointi demoa preživljavaju reset.
3. **Poznata lozinka.** Seed tenant ima javnu lozinku `Demo!1234` (repo je public, vidi `ORKESTRACIJA.md` 2026-12-12). `produkcija-ald1n.md:115` kaže da se u produkciji seed i demo prijava isključuju sa `APP_ENV=production`. Ne našao sam kod koji to sprovodi u `seed.ts` (grep na `NODE_ENV|production|ALLOW` u `seed.ts` je prazan), pa je to oslonjeno na deploy skriptu [NEPROVERENO: da li `remote-deploy.sh` ima takvu granu].
4. **Mešanje podataka.** Preserve tabele (`devices`, `tenant_licence_state`, integracije) znače da reset ne vraća demo u čisto stanje ako je neko dodao webhook ili upario pravi uređaj.
5. **Izveštaji.** Analitika čita `orders`/`payments` po tenantu, pa nema curenja u pravi tenant. Zbirni owner izveštaj "svih lokacija" (odluka vlasnika 2026-12-10) treba da isključi demo tenante [NEPROVERENO].

### A.5 Šta fali za pravi demo režim (predlog)

1. **Guard po tenantu u cloud-api:** jedna pomoćna funkcija `assertNotDemoForExternalEffect(tenantId)` koju pozivaju producenti notifikacija/webhooka i delivery integracije; za demo ide direktno u Noop i upisuje red "demo, nije poslato" u `notification_deliveries`, nikad `sent`. Tenant scoping i "claim, ne check-pa-piši" važe: `is_demo` se čita u istom upitu koji bira endpoint, ne u zasebnom proveravanju.
2. **Nikad lažan uspeh:** demo isporuka dobija status koji kaže "demo, preskočeno", ne `delivered`.
3. **Fiskal:** cloud-api šalje gateway-u `isDemo` uz profil (ili gateway odbija `http` kad mu je tenant demo); do tada dokumentovano pravilo za operatera.
4. **Preserve → reset za integracije:** razmotriti da se `notification_webhook_endpoints` i `delivery_platform_configs` demoa brišu pri resetu.
5. **Prod guard seeda:** `seed.ts` odbija da radi kad je `APP_ENV=production`, uz test.
6. **UI u centralnom adminu** (chat 2) i oznaka u owner-mobile (chat 7).
7. **Demo scenario sa split plaćanjem** (zavisi od B), da prodajna prezentacija pokazuje deljenje računa.

### A.6 i B.6 Redosled PR-ova (odluke vlasnika 2026-12-18)

Odluke: kartica ostaje evidencija (bez procesora); podela po stavkama ide pre produkcije; demo sme da šalje e-mail samo na
jednu adresu koju vlasnik zadaje konfiguracijom, a push, webhook i fiskal ostaju blokirani; prvo ide bezbednost demoa.

| Red | PR | Opseg | Dodela |
|---|---|---|---|
| 1 | A1 | Prod guard seeda (`seed.ts` odbija `APP_ENV=production`) + test | chat 9 |
| 2 | A2 | Server-side guard za demo tenant: push, webhook, delivery i fiskalna sinhronizacija blokirani i beleže "demo, preskočeno" (nikad `sent`); e-mail ide samo na adresu iz konfiguracije (npr. `DEMO_EMAIL_ALLOWED_ADDRESS`), a bez nje se ne šalje. `is_demo` se čita u istom upitu koji bira primaoca | chat 9 |
| 3 | A3 | Reset briše `notification_webhook_endpoints` i `delivery_platform_configs` demoa; `demo-table-policy.ts` i postgres test | chat 9 |
| 4 | B1 | Trka u idempotentnom `capturePayment` (`payment.service.ts:174`) + test na pravom Postgresu | chat 9 |
| 5 | B2 | Podela po stavkama, backend: alokacije po `orderItemId` u cloud capture-u, sync događaju i validaciji zbira | cloud chat 9, gateway chat 3 (SQLite kolone i događaj, prvi), dva PR-a |
| 6 | B3 | Podela po stavkama, kasa: UI izbora stavki i račun po osobi (zavisi od odgovora knjigovođe, pitanje 3) | chat 4 (kasa), fiskalni deo chat 5 |
| 7 | B6' | Kasir potvrđuje karticu (eksplicitna potvrda "prošlo na terminalu" umesto automatskog uspeha) i usaglašavanje na kraju smene sa izveštajem terminala (unos zbira kartica, razlika se beleži kao u `raiseCashDifferenceEvent`) | cloud chat 9, UI chat 4, prikaz owner chat 7 |
| 8 | A4 | Fiskal: `isDemo` do gateway-a ili odbijanje `http` profila za demo | chat 5 |
| 9 | A5 | Demo scenario sa više plaćanja i podelom po stavkama | chat 9 |
| 10 | A6 | UI "Demo restorani" u centralnom adminu | chat 2 |
| 11 | A7 | DEMO oznaka u owner-mobile i isključenje iz zbirnog izveštaja | chat 7 + 9 |
| 12 | B5 | Povraćaj posle zatvaranja (`refunded`/`partially_refunded`) | chat 9 + 5 |
| 13 | B8 | Fiskalni račun po osobi (samo uz odgovor knjigovođe; u B3 je ovo isti odgovor) | chat 5 + 4 |
| 14 | B9 | Test vodič i uputstvo za split i karticu | chat 12 |

ODLOŽENO: B4 bakšiš; B6 i B7 (interfejs terminala i procesor), zamenjeni sa B6'.

---

## B. Kartično i split plaćanje

### B.1 Šta postoji (stanje mastera)

| Oblast | Stanje | Dokaz |
|---|---|---|
| Tabela `payments` | postoji: `amount_minor`, `tip_minor` (integer), `method_type`, `status`, `reference` (150), `cash_session_id`, `voided_at` | `cloud-api/src/database/schema/index.ts:913-949` |
| Vrste plaćanja | enum `cash, card, voucher, bank_transfer, online, other` | `schema/index.ts:858-865` |
| Statusi plaćanja | enum `pending, authorized, captured, failed, refunded, partially_refunded, voided`; koristi se samo `captured` i `voided` (insert uvek `captured`) | `schema/index.ts:866-874`, `payments/payment.service.ts:229` |
| Alokacije | `payment_allocations` sa opcionim `orderItemId`, kod upisa podrazumevano jedna alokacija na ceo iznos | `schema/index.ts:951-969`, `payment.service.ts:239-262`, DTO `payment.dto.ts:59` |
| Više plaćanja po računu | postoji (cloud i gateway) | `payment.service.ts:144-308`; gateway `local-order.service.ts:983` |
| Zaštita od prekoračenja | postoji: uslovni UPDATE `paid_minor + amt <= total_minor` i `orderIsOpen()` u istoj transakciji, 409 | `payment.service.ts:1085-1155` |
| Zatvaranje računa | `closeOrderIfFullyPaid` kao drugi claim, jednom troši zalihu | `payment.service.ts:1150-1153`, `orders/close-order` |
| Idempotencija po id-ju, uz proveru tenant+order | postoji; provera je čitanje pre transakcije (PK ipak hvata trku) | `payment.service.ts:174-195` |
| Storno plaćanja pre zatvaranja | postoji: `POST /payments/:id/void`, `payments.void`, audit red, povrat u fioku | `payment.controller.ts:248-258`, `payment.service.ts:1157-1257`, migracija `0035_payment_void_permission.sql` |
| Gateway: kartica oflajn | postoji: `methodType` je `cash` ili `card`, `OVERPAYMENT` / `ORDER_CLOSED` | `site-gateway/src/components/orders/order-routes.ts:570`, `local-order.service.ts:38-40,983-1100`, SQLite verzija 26 (`database/migrate.ts:9`) |
| Gateway: storno | postoji `POST /orders/:id/payments/:paymentId/void`, samo dok je račun otvoren | `order-routes.ts:654`, `local-order.service.ts:1103` |
| Sync (oflajn replay) | postoji: `order.payment_recorded.offline` ide sa `enforceRemaining: false` (novac je već primljen), a `order.payment_voided.offline` dozvoljava storno i na već zatvorenom računu | `sync/sync.service.ts:292-295,618-656,670` |
| POS UI: Gotovina / Kartica | postoji | `pos-web/src/features/payment/AddPaymentPanel.tsx:13`, `routes/PaymentPage.tsx:263-310` |
| POS UI: deljenje | postoji: ceo ostatak, "podeli na N" (2 do 20), proizvoljan iznos; `splitShares` zbir tačan | `AddPaymentPanel.tsx:10-11`, `paymentMath.ts:20,37` |
| POS UI: lista plaćanja i storno | postoji, dugme samo za `payments.void` | `features/payment/PaymentLedger.tsx`, `PaymentPage.tsx:320` |
| Kartica: referenca | opcione poslednje 4 cifre i autorizacioni kod u `reference` | `paymentMath.ts:68-75` |
| Fiskalni račun | jedan račun pri zatvaranju sa svim tenderima (Cash, Card, Voucher, WireTransfer, Other), gateway odbija `PAYMENTS_TOTAL_MISMATCH` | `paymentMath.ts:80-120`, `PaymentPage.tsx:147-195`, `fiscal-routes.ts:23,134` |
| Fiskalni storno posle zatvaranja | postoji kao potpuni storno iz sačuvanog originala; delimičan ne | `fiscal-routes.ts:25-28`, spec `2026-12-08-fiscal-mirror-and-refund-flows-design.md` §1 |
| Izveštaji | postoje: admin-web "Po načinu plaćanja", owner Gotovina/Kartice, rezime kase sa karticama | `admin-web/components/reports/PaymentsByMethodReport.tsx`, `owner-mobile/src/utils/dashboardStats.ts`, `payment.service.ts:841` |
| Bakšiš | delimično: kolona i polje u API-ju postoje, POS UI ga ne unosi (nema `tipMinor` u `AddPaymentPanel.tsx`) | `schema/index.ts` (tip_minor), `order-routes.ts:572` |
| Veza POS gotovine sa kasom (`cashSessionId`) | popravljeno: šalje se kad je smena otvorena | `PaymentPage.tsx:284` (u septembarskom dizajnu je stajalo da fali, §2) |

### B.2 Da li je kartica stvarno integrisana?

Ne. Kartica je evidentirana kao način plaćanja, a ne integrisana. Terminal banke je samostalan, kasir pritisne "Plaćeno na
terminalu" i upiše opcione podatke sa slipa (`2026-09-29-card-and-split-payment-design.md` §3.1, izričito "not integrated";
kod: `paymentMath.ts:62-75`). Nema SDK-a, procesora, 3-D Secure toka, `authorized`/`failed` tranzicije, povraćaja preko
procesora ni usaglašavanja sa izveštajem terminala. Grep na `acquirer|monri|nestpay|payten|stripe|processor` u `apps/` ne daje
nijedan provajder plaćanja (pogoci su KDS/queue "processor", nepovezani). Svako plaćanje je odmah `captured`
(`payment.service.ts:229`), pa sistem ne može da zna da je kartica odbijena. To je poslovna odluka (vidi pitanja), a ne greška, ali
tržišni rizik: kasir može da evidentira karticu koja nije prošla, a fiskalni račun ide u svet. Kontrola je operativna
(sravnjivanje sa izveštajem terminala, `getCashSessionSummary`).

### B.3 Tabela: postoji / delimično / fali

| Zahtev | Ocena |
|---|---|
| Više plaćanja po računu, delimična plaćanja | postoji |
| Zaštita od prekoračenja i dvostrukog zatvaranja | postoji (cloud, gateway) |
| Storno plaćanja pre zatvaranja | postoji |
| Podela po iznosu i po jednakim delovima ("po osobama") | postoji |
| Podela po stavkama | delimično: šema i DTO imaju `orderItemId` u alokacijama, ali POS UI i gateway to ne koriste [NEPROVERENO: gateway `local_payments` kolone] |
| Fiskalni račun po osobi (po plaćanju) | fali; izričito van opsega, jedan račun za sto, pravna potvrda računovođe nije potvrđena u kodu [NEPROVERENO] |
| Povraćaj posle zatvaranja računa (novac) | delimično: fiskalni storno u gateway-u postoji, ali status `refunded`/`partially_refunded` se ne postavlja iz `payments` modula (`grep` van adopcije ga ne koristi), nema toka "vrati karticu" u kasi |
| Integrisan terminal / procesor kartica | fali |
| Stanja `authorized` / `failed` za karticu | fali (enum postoji, kod ne) |
| Bakšiš u POS UI | delimično |
| Oflajn replay plaćanja | postoji, uz uslov da se prekoračenje beleži kao `order.overpaid` audit red, ne odbija |
| Demo scenario sa više plaćanja | fali [NEPROVERENO] |
| Sravnjivanje kartica sa izveštajem terminala | delimično: rezime kase pokazuje zbir, nema uvoza izveštaja |

### B.4 Zavisnosti

1. Fiskal (chat 5): bilo koja promena tendera ili računa po osobi menja `fiscal-routes.ts` i pravila PFR-a; zahteva potvrdu računovođe.
2. Gateway šema (chat 5): svaka nova kolona traži SQLite migraciju (`migrate.ts`, trenutno verzija 26) i sinhronizaciju događaja.
3. Cloud migracije (chat 9): RBAC ključevi kroz migraciju u stilu 0032/0035; sledeća slobodna cifra je [NEPROVERENO] (najviša koju sam video je 0052 u `0052_fiscal_permissions.sql`).
4. POS UI (chat 4): `PaymentPage.tsx` je veliki ekran; redizajn kase "nije njegov" po tabli, pa koordinacija sa vlasnikom redizajna.

### B.5 Rizici

1. **Novac je integer minor.** Sve kolone su `integer` (`schema/index.ts:932-933`). Podela po osobama mora da koristi `splitShares` (ostatak na prvim delovima), ne `Math.round(total / n)`. Procesor kartica obično radi u minor jedinicama; konverzija se radi na granici, ne unutra.
2. **Claim, ne check-pa-piši.** Svako novo mesto koje menja `orders.paid_minor` mora ići kroz `claimOrderPayment` (uslovni UPDATE sa `tenant_id`). Provera idempotencije u `capturePayment` (`:174`) je čitanje pre transakcije; paralelan retry je pokriven primarnim ključem, ali baca grešku umesto idempotentnog odgovora [NEPROVERENO: da li postoji hvatanje te greške].
3. **Tenant scoping.** Novi endpointi (npr. terminalski callback) moraju da dobiju `tenantId` iz autentifikovanog konteksta, nikad iz tela. `paymentMethodId` se već proverava na tenanta (`payment.service.ts:197-209`).
4. **Nikad lažan uspeh.** Pošto je svako plaćanje odmah `captured`, integracija terminala mora uvesti `authorized`/`failed` i ne smeti da zatvori račun dok procesor ne potvrdi; mock procesor u demou i testu mora vraćati vidljivo označen ishod, a nepoznat ishod (timeout) mora biti stanje "neizvesno", ne uspeh ni neuspeh.
5. **Oflajn.** Sync putanja namerno ne odbija prekoračenje (`sync.service.ts:618-656`); kartica odbijena na terminalu a evidentirana kao primljena ostaje trajna greška u knjigama dok se ne stornira.
6. **Fiskal i storno.** Zatvoren račun se ne stornira iz `payments` modula (409, `payment.service.ts:1237-1240`), što je dobro; ali nema toka kojim bi kasir vratio deo plaćanja, samo potpuni fiskalni storno.
7. **Odnos gateway i cloud ukupnog iznosa.** Gateway računa zbir stavki, cloud `orders.total_minor` (rizik iz septembarskog dizajna §5). Nije proveren u ovom pregledu [NEPROVERENO].

## C. Pitanja za vlasnika (odgovori od 2026-12-18)

1. Kartica: **"Ostaje evidencija"**. Kasir potvrđuje, kontrola protiv izveštaja terminala na kraju smene, bez integracije sa procesorom (B6' umesto B6/B7).
2. Podela po stavkama: **"Da, pre produkcije"** (B2/B3).
3. Račun po osobi (fiskal): traži odgovor knjigovođe, vidi ispod. Do odgovora B3 radi samo izbor stavki uz jedan fiskalni račun za sto.
4. Demo: **"Samo na moju adresu"**. E-mail samo na jednu adresu iz konfiguracije; push, webhook i fiskal blokirani (A2).
5. Redosled: **"Prvo demo bezbednost"** (A1 do A3, pa B1 do B3).
6. Bakšiš: odloženo, nije u ovom talasu.
7. Još otvoreno: da li demo treba odvojen domen i bazu; da li chat 3 vodi site-gateway (po dodeli da) a chat 5 samo fiskal; vrednost adrese za `DEMO_EMAIL_ALLOWED_ADDRESS`.

### Pitanje za knjigovođu (pitanje 3)

Nađen je samo ovaj dokument koji ga pominje; zasebnog dokumenta sa pitanjima za knjigovođu nema u ovom repou ni u `D:\Claude\Admin Panel` (pretraga `*.md` po "knjigovođ|računovođ" nije dala takav dokument). Ako vlasnik vodi listu negde drugde, pitanje treba dodati tamo kao pitanje 3. Tekst:

> Kada se račun za sto plaća kombinacijom (gotovina i kartica) i deli među gostima: da li je dozvoljen jedan fiskalni račun sa više načina plaćanja za ceo sto, ili svaki gost mora dobiti poseban fiskalni račun za svoj deo (stavke ili iznos)? Ako poseban, kako se deli porez za stavku koju plaćaju dvoje?

## D. Šta nije provereno

- Da li `build-demo-scenario.ts` pravi porudžbine sa više plaćanja i koje metode koristi.
- Da li `remote-deploy.sh` ili `seed.ts` imaju granu za `APP_ENV=production`.
- Da li gateway dobija `is_demo` ili podrazumevani `provider` fiskalnog profila za nove demo lokacije.
- Da li centralni admin (drugi repo) već ima ekran za demo.
- SQLite kolone `local_payments` za alokacije po stavkama; podudarnost zbira stavki u gateway-u i `orders.total_minor` u cloud-u.
- Najviši broj cloud migracije, i da li `owner.service` isključuje demo iz zbirnog izveštaja.
- Nijedan test nije pokrenut, `pnpm install` nije rađen.
