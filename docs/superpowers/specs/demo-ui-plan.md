# A6: UI "Demo restorani" — plan (samo čitanje koda)

**Namenjeno chatu 2 i chatu 9.** Dodela po odluci orkestratora: A6-0 (backend) = chat 9; A6-1..A6-3 (UI) = chat 2 u Centralnom adminu; admin-web ostaje samo uz postojeći DemoChip. Usklađeno sa ispravkama u `demo-and-split-gap-analysis.md` (odeljak E).

Osnova: `origin/master` na `f551f93f` (fetch urađen 2026-12-19). Putanje su od korena repoa, linije su iz `git show origin/master:<putanja>`.
Šta nisam proverio nosi oznaku [NEPROVERENO].

## 0. Glavni nalaz (menja zadatak)

**Backend za A6 ne postoji kao HTTP.** A1-A3 (#138, #136, #139) su zaštite i reset-politika, ne rute.

- `DemoTenantService` kaže izričito: "driven only by the seed script ... there is no HTTP route"
  (`apps/cloud-api/src/modules/demo-tenant/demo-tenant.service.ts:94-97`).
- Skripta: "jedini ulaz (nema HTTP rute od kada je stari centralni admin uklonjen)" (`apps/cloud-api/src/scripts/demo-tenant.ts:2`).
- U `apps/cloud-api/src` nijedan kontroler ne uvozi `DemoTenantService` (grep po `DemoTenantService` daje samo servis, spec i skriptu).
  `demo-tenant` modul nema ni `*.controller.ts` ni `*.module.ts` (lista fajlova: purger, licence, writer, table-policy, service, scenario/).
- U `apps/` nema `central-admin-web` (postoje: admin-web, cloud-api, cloud-worker, guest-web, kds-web, owner-mobile, pos-web, site-gateway).
  Gap analiza to potvrđuje: "apps/ više nema central-admin", chat 2 radi u drugom repou
  (`docs/superpowers/specs/demo-and-split-gap-analysis.md:50`).
- Stara ruta iz dizajna (`POST/GET /central/demo-tenants`, `POST .../:id/reset`, `DELETE .../:id`) postoji samo u specu
  (`docs/superpowers/specs/2026-09-27-demo-tenant-design.md:46-56`) i nije u kodu.

Dakle: A6 ne može da počne kao čist UI PR. Prvo treba mali backend PR (A6-0, chat 9), inače UI nema šta da zove.

## 1. Šta backend stvarno nudi

### 1.1 Servis (bez HTTP-a), `demo-tenant.service.ts`

| Metoda             | Ulaz                                                                  | Izlaz                                                                                                                             | Greške                                                                                                                                                          | Linije             |
| ------------------ | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `list()`           | nema                                                                  | `DemoTenantView[]`: `id, name, slug, locationId, demoSeededAt, demoSeedVersion, createdAt`; samo `is_demo = true`, najnoviji prvi | nema                                                                                                                                                            | 109-133, tip 35-43 |
| `create({name?})`  | opcioni naziv; podrazumevani je "Demo Restoran & Bar #<4 hex slug-a>" | `DemoCredentials`: `tenantId, name, locationId, ownerEmail, password, demoSeededAt, employees[{code,name,role,pin}]`              | pad generisanja = rollback cele transakcije; nedostaje `PIN_LOOKUP_KEY` odbija operaciju (`requirePinLookupKey`, 83)                                            | 135-198, tip 44-52 |
| `reset(tenantId)`  | id                                                                    | isti `DemoCredentials` sa NOVOM lozinkom i PIN-ovima                                                                              | 404 "Restoran nije pronađen." (246-250); 409 "Samo demo restoran može da se resetuje." za pravi tenant (32, 212, 228); 409 "Demo restoran nema lokaciju." (219) | 200-235            |
| `remove(tenantId)` | id                                                                    | `void`                                                                                                                            | 404 isto; 409 "Samo demo restoran može da se obriše." (33)                                                                                                      | 237-242            |

- Naziv: `demoTenantName()` (26-30). Kredencijali su sveži po demou i po resetu, vide se SAMO u odgovoru, ne čuvaju se (54, 61-64).
- Nema `status` metode. `list()` daje `demoSeededAt` (to je "poslednji reset", `create` ga postavlja isto) i `demoSeedVersion`, ali ne posebno "poslednji reset" naspram "napravljen" (`createdAt` je tu).
- Ne postoji endpoint koji vraća stanje blokada ni adresu za e-mail (vidi 1.4).

### 1.2 Šta reset briše

- Registar `DEMO_TABLE_POLICY` (`demo-table-policy.ts:40-134`): `reset` tabele (porudžbine, plaćanja, meni, zaposleni, uloge, notifikacije...), `preserve` (tenants, legal_entities, locations, devices, device_pairing_codes, terminal_pairing_requests, tenant_module_settings, tenant_licence_state, location_module_settings, notification_rules, audit_logs; 49-66), `global`.
- A3 je u masteru: `notification_webhook_endpoints` i `delivery_platform_configs` su sada `reset` (101-105), komentar kaže da ih scenario ne piše.
- Posledica za UI: reset NE odspaja uparene uređaje (kasa ostaje upareno, spec §3.3), ali SVI zaposleni i PIN-ovi se menjaju, pa se svaki prijavljen demo uređaj/sesija mora ponovo prijaviti [NEPROVERENO: da li reset poništava aktivne JWT sesije; `employees` se brišu pa token upućuje na obrisanog zaposlenog].
- `remove` briše sve, ali `audit_logs` ostaje (FK postaje NULL) (`demo-data-purger.ts:41`).
- Zaštita: `SELECT ... WHERE is_demo FOR UPDATE` u istoj transakciji (`demo-data-purger.ts:16-21`), poruka `NOT_A_DEMO_TENANT_MESSAGE` (9) servis prevodi u 409.

### 1.3 Šta je blokirano u demou (A2 u masteru)

- E-mail, push, webhook: `NotificationDispatchService.externalGate` čita `tenants.is_demo` i vraća `'demo'` ili `'unknown'` (fail closed) (`apps/cloud-api/src/modules/notifications/notification-dispatch.service.ts:245-267`).
  Blokirana isporuka dobija status `failed` sa porukom `demoBlockedReason` (270-283; `packages/contracts/src/demo-mail.ts:54-58`). NIJE "skipped" status: gap analiza je predlagala "demo, preskočeno", a kod upisuje `failed` + tekst greške. UI mora to znati ako ikad prikazuje isporuke.
- Worker odlučuje ponovo po poslu: `apps/cloud-worker/src/workers/NotificationWorker.ts:288`, `delivery.store.ts` (isDemo/demo se pominje).
- E-mail ide samo na jednu adresu: `demoMailRecipient()` (`packages/contracts/src/demo-mail.ts:43-46`), koristi se u dispatch-u (`notification-dispatch.service.ts:373`).
- **Fiskal NIJE blokiran** server-side: grep po `isDemo|is_demo` u `modules/fiscal*`, `modules/delivery*`, `site-gateway/src` nema pogodaka. To je A4 (chat 5/3) i još nije u masteru. Fiskal u demou štiti samo gateway profil `mock` (`site-gateway/src/components/fiscal/mock-provider.ts`, po gap analizi). UI ne sme da tvrdi "fiskal blokiran" dok A4 ne uđe.
- Parent sync preskače demo licencu: `apps/cloud-api/src/modules/parent-link/parent-sync.service.ts:126,176`. Demo ima lokalnu licencu 365 dana, sve module, obnova pri resetu (`demo-licence.ts:21-39,41-50`).

### 1.4 DEMO_EMAIL_ALLOWED_ADDRESS: ime i vidljivost

- **Promenljiva se zove `DEMO_MAIL_ALLOWLIST`, ne `DEMO_EMAIL_ALLOWED_ADDRESS`.** Grep po `DEMO_EMAIL` u celom repou daje 0 pogodaka (osim eventualno docs); `DEMO_MAIL_ALLOWLIST` je u `apps/cloud-api/src/config/config.schema.ts:232,236`, `apps/cloud-api/.env.example:115`, `apps/cloud-worker/src/config/index.ts:162`, `packages/contracts/src/demo-mail.ts:6,20`. Gap analiza i orkestrator koriste staro ime; treba ispraviti.
- Parsira se u `config.schema.ts:236` u `config.demoMail.allowlist` (tip 188-191; `string | null`), nevalidna vrednost = `null` + log greške pri startu (`demo-mail.ts:24-35`).
- **Nijedan endpoint ne vraća adresu ni status.** `GET /auth/me` vraća samo `tenant: { isDemo }` (`apps/cloud-api/src/modules/auth/auth.controller.ts:140-160`). Adresa je samo u env-u i nikad ne ide u UI osim ako chat 9 doda polje (vidi 2).

### 1.5 Ko sme šta (permisije, guard)

- Za demo nema nijedne rute pa ni permisije. Grep po demo u `route-permission-roles.e2e-spec.ts` i migraciji `0032_fail_closed_route_permissions.sql` je samo pominjanje, ne ruta za demo [NEPROVERENO: tačan sadržaj tih pogodaka].
- Tenant-nivo model: `TenantController` je `@SkipTenancy()` + `@RequireModule('tenancy')`, a komentar kaže: nema `POST /tenants`, jer "a tenant token belongs to one tenant, so minting another tenant from it is a platform act: restaurants come from Centralni admin" (`apps/cloud-api/src/modules/tenant/tenant.controller.ts:52-61`). `GET /tenants` vraća samo tenant pozivaoca (63-70).
- Server-to-server obrazac koji već postoji: `ParentLinkJobsController`, `@Controller('internal/jobs')`, `@SkipAuth() @SkipTenancy()`, zaglavlje `x-internal-job-token` provereno `tokensMatch`, 503 kad token nije podešen, 401 kad ne odgovara (`apps/cloud-api/src/modules/parent-link/parent-link-jobs.controller.ts:27-56`). To je najbliži postojeći obrazac za rute koje zove centralni admin.
- `GET /auth/me` i `tenant.isDemo` služe za DemoChip u admin-web (`apps/admin-web/components/DemoChip.tsx:4-32`, `isDemoSession` u `utils/sessionAuth.ts`).

### 1.6 Greške i oblici koje UI mora da obradi (kad rute postoje)

- 404 "Restoran nije pronađen.", 409 "Samo demo restoran može da se resetuje." / "...obriše." / "Demo restoran nema lokaciju.", 500 pad transakcije (nema delimičnog stanja: rollback), i 503/401 za interni token. Poruke su na srpskom iz servisa, UI ih može prikazati kao što jesu.
- Reset je sinhron i može da traje (dizajn §4: "UI shows progress state; endpoint is synchronous", `2026-09-27-demo-tenant-design.md`). Trajanje [NEPROVERENO], nije merено.

## 2. Rupe backenda (zahtev za chat 9, PR "A6-0")

1. **Nema nijedne HTTP rute za demo lifecycle.** Treba kontroler nad `DemoTenantService`: `GET list`, `POST create {name?}`, `POST :id/reset`, `DELETE :id`.
   Predlog: pod `internal/` sa `x-internal-job-token` obrascem iz `parent-link-jobs.controller.ts`, ili pod pravim platformskim auth-om ako centralni admin već ima svoj token [NEPROVERENO: kako centralni admin danas autentifikuje prema cloud-api; `ParentLinkClient` je u suprotnom smeru, cloud-api zove parent].
2. **Nema `demo-tenant.module.ts`** koji registruje servis u Nest-u (servis se pravi ručno u skripti, `scripts/demo-tenant.ts:40`).
3. **Nema `status`/konfiguracija endpointa.** Treba `GET .../demo-config` (ili polje u listi): `{ emailAllowed: boolean, emailAddress: string | null (opciono, maskirano, npr. a***@d***.rs) , pushBlocked: true, webhookBlocked: true, fiscalGuard: 'mock-profile-only' | 'enforced' }`. Adresu čita SERVER iz `config.demoMail.allowlist`; UI nikad ne šalje ni ne unosi adresu. Za A6 dovoljno `emailAllowed` (bool) + maskirana adresa; puna adresa samo ako vlasnik to izričito traži.
4. **`list()` ne vraća "stanje" ni brojače**, samo metapodatke. Za "nema demoa / postoji / poslednji reset" dovoljno je `demoSeededAt` + `createdAt`. Prazan niz = nema demoa. Ne treba poseban status.
5. **`create` nema ograničenje broja demoa.** Svaki klik pravi novi tenant (`slug demo-<hex>`). Treba ili ograničenje na server strani ili UI mora da ga nametne [odluka vlasnika, pitanje 3].
6. **Poslednji reset vs. nastanak**: `demoSeededAt` se postavlja i pri create i pri reset-u. Ako UI treba da razlikuje, treba posebno polje; inače "Poslednji reset: <demoSeededAt>" je tačno za oba.
7. **Idempotencija / dupli klik**: `reset` i `remove` serijalizuju se lock-om, ali `create` nema idempotency ključ; dupli klik pravi dva demoa. UI blokira dugme tokom zahteva; server nema zaštitu.
8. **Audit**: nijedan poziv ne upisuje u `audit_logs` ko je pokrenuo reset/brisanje [NEPROVERENO: purger ne piše audit; komentar `demo-table-policy.ts:64-66` kaže da audit_logs čuva "incl. resets", ali nisam našao kod koji ih upisuje]. Treba ga ako rute postanu javne.
9. **Fiskal (A4) nije u masteru**, pa tekst "fiskal blokiran" mora ostati uslovan na polje iz tačke 3.
10. **Pad `PIN_LOOKUP_KEY`**: create/reset bez ključa bacaju običnu grešku; ruta treba da je prevede u čitljiv 503/500 sa porukom, ne u golu 500.

## 3. Gde UI živi (preporuka)

**Centralni admin (chat 2), ne admin-web.** Razlozi, svi iz koda:

1. Kreiranje demoa je platformska radnja: tenant token pripada jednom tenantu i ne može da napravi drugi (`tenant.controller.ts:59-61`). admin-web radi samo sa tenant tokenom (`auth/me`, `tenants/me/branding`).
2. Dizajn izričito određuje centralni admin: "Demo restorani page ... `Napravi demo restoran`, `Resetuj`, `Obriši`" (`2026-09-27-demo-tenant-design.md:65-69`) i gap analiza dodeljuje A6 chatu 2 (`demo-and-split-gap-analysis.md:102`).
3. Lista demoa je preko svih tenanata (`list()` filtrira samo `is_demo`, ne po pozivaocu, `demo-tenant.service.ts:119-123`), što tenant-scoped admin-web ne sme da vidi.
4. Kredencijali (lozinka vlasnika, PIN-ovi) se prikazuju jednom; to je radnja prodavca, ne vlasnika restorana.
5. U ovom repou nema `apps/central-admin-web`, pa chat 2 radi u drugom repou. Tamo ide ekran; ovde ide samo backend A6-0.

**admin-web ostaje samo kod postojećeg `DemoChip`** (već tu; odluka orkestratora). Ranija opciona ideja o malom read-only baneru u `DashboardHeader` kad je `isDemo` ("Ovo je demo, podaci nisu stvarni"), bez ikakve destruktivne akcije. To je odvojena sitnica, ne deo A6.
Ako vlasnik ipak želi samouslužni "resetuj moj demo" u admin-web, to je novi zahtev: tenant-scoped ruta `POST /demo/reset` sa permisijom (npr. `settings.manage`), koja resetuje samo tenant pozivaoca i samo ako je `is_demo`. Nije u opsegu, a dizajn §6 ga ne traži.

## 4. Ekran: kartica "Demo restoran" (za chat 2; kopirati namenu, ne piksele)

Stanja (iz `list()`, 1.1):

- **Nema demoa**: prazno stanje, jedno dugme "Napravi demo restoran" (opciono polje Naziv, prazno = server daje podrazumevani).
- **Postoji**: red po demou: naziv, slug, DEMO oznaka (ista reč i `role="status"` kao `DemoChip.tsx:10`), "Poslednji reset: <demoSeededAt>" (lokalizovano, Europe/Belgrade), "Napravljen: <createdAt>", dugmad "Resetuj" i "Obriši".
- **Radi se**: dugme onemogućeno, `aria-busy`, tekst "Resetovanje u toku..." (sinhrono, može potrajati).

Akcije:

- "Napravi demo restoran": POST, pa jednokratni panel sa kredencijalima (`ownerEmail`, `password`, tabela `employees` kod/ime/uloga/PIN) sa "Kopiraj" i upozorenjem "Ovo se prikazuje samo jednom". Panel se zatvara navigacijom; ne ide u storage, URL, log ni analitiku.
- "Resetuj": dijalog potvrde, destruktivno (crveno dugme): "Briše sve porudžbine, plaćanja, zaposlene i meni ovog demoa i pravi nove, sa novom lozinkom i PIN-ovima. Uparena kasa ostaje upareno. Svi prijavljeni moraju ponovo da se prijave." Zatim opet jednokratni panel.
- "Obriši": jači dijalog, kuca se naziv (dizajn §3.5), poruka "Briše se ceo demo, ne može da se vrati."

Tekst o blokadama (iz 1.3; prikaz po odgovoru servera, ne tvrdnjama u kodu ekrana):

- "Push i webhook se u demou ne šalju." (A2 u masteru.)
- "E-mail ide samo na adresu koju zadaje server" prikazati samo ako server vrati `emailAllowed: true`; adresa maskirana ili izostavljena. Ako je `false`: "E-mail iz demoa je isključen."
- "Fiskal": prikazati "Račune u demou izdaje probni (mock) fiskal" samo ako server to potvrdi; dok A4 nije u masteru, ne pisati "blokiran".
- Ime promenljive u UI ne ide; operateru se kaže samo ishod.

Tokovi grešaka:

- 403: "Nemate pravo na ovu radnju." (kad centralni admin doda role/permisiju); dugmad se tada ne prikazuju.
- 409 (reset/obriši): prikazati poruku servera ("Samo demo restoran može da se resetuje.") u `role="alert"`; osvežiti listu (tenant možda više nije demo).
- 404: "Demo restoran više ne postoji", ukloniti red, osvežiti listu.
- Mreža/5xx/503: "Nije uspelo, probajte ponovo", stanje demoa se NE menja lokalno; jedino ponovno učitavanje liste je izvor istine.
- Dupli klik: dugme onemogućeno dok traje zahtev (server za create nema zaštitu, tačka 2.7).

A11y: dugmad `min-h-10` (40 px, kao ConfirmDialog `min-h-[40px]`, `ConfirmDialog.tsx:58`); `role="status"` za uspeh i "u toku", `role="alert"` za grešku; fokus pri otvaranju dijaloga na "Odustani" (kao `ConfirmDialog.tsx:34`), vraća se na dugme koje ga je otvorilo; kredencijal-panel dobija fokus pri prikazu; "Kopiraj" javlja rezultat kroz `role="status"`; DEMO oznaka nije samo boja.

Feature flag: nije potreban za UI ako ruta ne postoji dok chat 9 ne spoji A6-0 (ekran bez rute mora prikazati "nedostupno", ne grešku). Predlog: UI se isporučuje tek posle A6-0; ako idu paralelno, ekran iza flaga `demoTenants` (isključen dok ruta ne odgovori 200).

## 5. Test plan

Backend (chat 9, A6-0): unit na kontroleru (token, 401/503), 404/409 prevodi, create vraća kredencijale, list ne vraća lozinke; postojeći postgres testovi purgera važe (`apps/cloud-api/test/postgres/demo-*.postgres.spec.ts`, po gap analizi 5 fajlova). Obavezno mutacioni test: ukloniti proveru tokena -> test mora pasti; ukloniti `is_demo` predikat -> postojeći purger test mora pasti (po `tdd-extras`: proveriti da test nije prazan).

UI (chat 2):

- Unit: prikaz po stanju (prazno / jedan / više), formatiranje datuma, maskiranje adrese, "kredencijali se ne čuvaju" (nema u storage/URL).
- E2E sa mock obrascem #123: `apps/admin-web/e2e/fixtures/backend.ts` je mrežni stand-in sa istim state machine-om (komentar `backend.ts:1-19`), "so a screen that skips a step fails". Isto za centralni admin: mock `list/create/reset/delete` sa stanjem; reset na ne-demo vraća 409; 404 posle brisanja; test za dupli klik (jedan POST).
- Mutacije koje test mora uhvatiti: ukloniti potvrdu pre reseta -> pada; prikazati adresu iz UI umesto iz servera -> pada; prikazati lozinku posle zatvaranja panela -> pada; tvrdnja "fiskal blokiran" bez polja iz servera -> pada.
- a11y provera: fokus u dijalogu, `role="alert"` za 409.

## 6. Podela na PR-ove i procena

| PR   | Šta                                                                                        | Ko                  | Procena      |
| ---- | ------------------------------------------------------------------------------------------ | ------------------- | ------------ |
| A6-0 | Kontroler + modul + token guard nad `DemoTenantService`, `GET demo-config`, audit, testovi | chat 9              | 1 do 1,5 dan |
| A6-1 | Ekran "Demo restorani": lista, prazno stanje, create + jednokratni panel kredencijala      | chat 2 (drugi repo) | 1 dan        |
| A6-2 | Reset i obriši sa dijalozima, tokovi grešaka, e2e mock                                     | chat 2              | 1 dan        |
| A6-3 | Tekst o blokadama iz `demo-config`, uslovno za fiskal (posle A4)                           | chat 2              | 0,5 dan      |
| A6-x | van opsega po odluci orkestratora: admin-web ostaje samo uz DemoChip, bez banera           | n/a                 | n/a          |

Procene su moje, ne merene. Redosled: A6-0 pa A6-1..3.

## 7. Otvorena pitanja

1. Ima li centralni admin (drugi repo) već svoje rute/proces za demo, ili očekuje rute iz cloud-api? Da li ima svoj servis-token ka cloud-api [NEPROVERENO, van repoa].
2. Da li A6-0 ide kao `internal/` ruta sa tokenom, ili centralni admin zove servis na drugi način (npr. direktno CLI na NAS-u)?
3. Ograničenje broja istovremenih demoa (create nema limit).
4. Sme li UI da prikaže adresu za demo e-mail (maskiranu), ili samo "uključeno/isključeno"? Orkestrator kaže "prikaži samo ako server vrati"; potvrditi maskiranje.
5. Ime promenljive: ispravljeno u gap analizi u `DEMO_MAIL_ALLOWLIST` (odeljak E tog dokumenta).
6. Gap analiza je ispravljena: kod upisuje `failed` + poruka (`notification-dispatch.service.ts:270-283`). Otvoreno samo da li chat 9 želi poseban status umesto `failed`.
7. Da li reset treba da poništi aktivne sesije prijavljenih demo korisnika [NEPROVERENO].
8. Zbirni owner izveštaj da isključi demo tenante (A7) [NEPROVERENO, van A6].
