# MCP automatizacioni ključ za POS cloud-api (2026-12-24)

Izvor zahteva: `management/MCP-SPEC.md`, odeljak "POS (cloud-api)". Vlasnik restorana pravi ključ,
MCP server (`apps/admin-mcp`) ga prosleđuje kao `Authorization: Bearer mk_...`, a cloud-api odlučuje.

## 1. Model

- Ključ pripada jednom restoranu (tenantu) i jednom zaposlenom, vlasniku koji ga je napravio.
  Tenant dolazi iz reda u bazi, nikad iz zaglavlja, tela ili URL-a. Ne postoji ključ preko više restorana.
- Ključ radi u ime tog zaposlenog: `request.employeeId` i `request.tenantId` postavlja `JwtAuthGuard`,
  a dalje idu isti `TenancyGuard`, `LicenceGuard`, `ModuleGuard` i `PermissionGuard` kao za korisnika.
  Dozvole se čitaju iz uloga zaposlenog u trenutku zahteva: skidanje uloge ili deaktivacija odmah sužava
  ključ. Ključ nikad ne daje više od svog zaposlenog.
- Formati: `mk_` + 43 znaka base64url (32 slučajna bajta). Čuva se samo SHA-256 (hex). Prikaz u listi:
  `keyPrefix` (prvih 8 znakova posle `mk_`). Puni ključ se vraća jednom, pri pravljenju.
- Opseg: `read` (samo GET/HEAD/OPTIONS) ili `write` (sve ostalo, uz dozvole zaposlenog).
- Rok: podrazumevano 90 dana, najviše 365. Opoziv: `revoked_at`. Istekao ili opozvan ključ daje 401 isto kao
  loš token (bez razlike u poruci).
- Audit: svaka mutacija preko ključa ide u `audit_logs` sa `actor_type='integration'`, `actor_id=<employeeId>`
  i `metadata = {via:'mcp', keyId}`. Čitanja se ne audituju (kao ni inače); `last_used_at` se osvežava
  najviše jednom u minutu po ključu.

## 2. Rute za ključeve (`/mcp-keys`, modul `identity`)

| Ruta                                             | Dozvola                                                               | Napomena                                                        |
| ------------------------------------------------ | --------------------------------------------------------------------- | --------------------------------------------------------------- |
| `POST /mcp-keys` `{name, scope, expiresInDays?}` | `tenancy.roles.manage` + zaposleni mora imati sistemsku ulogu `owner` | vraća `{id, key, keyPrefix, scope, expiresAt}`, `key` samo ovde |
| `GET /mcp-keys`                                  | isto                                                                  | lista ključeva tenanta, bez heša                                |
| `DELETE /mcp-keys/:id`                           | isto                                                                  | postavlja `revoked_at`; tuđi tenant 404                         |

Ključ ne može da pravi, lista ni opoziva ključeve: rute nose `@RejectApiKey()`, a `JwtAuthGuard` ih odbija
sa 403 kad je pozivalac ključ. Isto važi za rute koje bi ostavile trajan pristup posle opoziva ključa ili falsifikovale odobrenje osobe:
`PUT /employees/:id/pin`, `POST /devices/pairing-codes`, `POST /devices/gateway-claims`,
`POST /devices/terminal-requests/:id/approve`, `POST /onboarding/steps/owner_pin`, `POST /auth/approval-assertion`.
Posle pregleda (#539) ključ ne sme ni: `POST /employees`, dodelu/skidanje uloga, izmenu uloga i njihovih dozvola,
`POST /auth/ws-ticket`, `POST /auth/gateway-assertion`, `PUT /delivery/settings`, izlazne webhook-ove i push tokene,
`GET /tables/:id/qr-token`, niti reaktivaciju zaposlenog (`isActive: true`). `GET /kds/board` sa ključem je `readOnly`
(bez SLA alarma). Ključ važi samo dok je restoran `active` i dok je njegov zaposleni i dalje vlasnik. Odgovori o
zaposlenima nikad ne nose `pinHash`, `pinLookup` ni `passwordHash`.
`POST /mcp-keys` sam upisuje audit bez ključa jer globalni interceptor čuva odgovor u `audit_logs.after`.
Pozivalac mora biti prijavljena osoba (sesija), ne gost i ne terminal.

## 3. Provere koje ne smeju da ruše ili zaobiđu ključ

- `ProxyIdentityGuard`: radi samo ako stigne `x-proxy-identity` zaglavlje. MCP server ga ne šalje, pa prolazi
  kao direktan pozivalac. Ako ga pošalje, važe ista pravila kao danas.
- `CsrfInterceptor`: proverava samo `authMethod === 'cookie'`. Ključ postavlja `authMethod = 'mcp'` i ne nosi
  kolačić, pa CSRF/Origin ne važe, a ne može se zaobići jer kolačić nikad ne postaje ključ.
- Turnstile: postoji samo na rutama za prijavu; ključ ih ne koristi. Prijava i dalje traži Turnstile.
- `ThrottlerGuard` pre `JwtAuthGuard` i dalje broji po IP/pozivaocu; ključ se ne izuzima.

## 4. Šema i migracija 0067

Tabela `mcp_api_keys`: `id`, `tenant_id` (FK, cascade), `employee_id` (FK, cascade), `name`, `key_prefix`,
`key_hash` (unique), `scope` (check read|write), `expires_at`, `revoked_at`, `last_used_at`, `created_at`.
Indeks po `(tenant_id, created_at)`. Migracija ručna, sa `IF NOT EXISTS`, i unos u `_journal.json`.

## 5. Spisak operacija za MCP alate (sve postojeće rute, bez novih pravila)

Alat = jedna ruta; dozvolu proverava cloud-api. Oznaka D = destruktivno (potvrda u MCP serveru).

- Meni i cene: `/catalog/categories` (GET, POST, PATCH, D DELETE, deaktivacija), `/catalog/products`
  (GET, POST, PUT, D DELETE, image, variants), `/catalog/modifier-groups` i `/catalog/modifiers`,
  `/catalog/tax-profiles`, `/catalog/price-lists`. Promena cene = `PUT /catalog/products/:id`.
- Porudžbine i popusti: `/orders` (lista, detalj, stavke, send-to-kitchen, status, void, quantity,
  tip, D cancel, D force-close), `POST /payments/discounts` (popust na porudžbinu), `/payments` (lista,
  D void), `/payments/methods`, `/payments/cash-sessions` (otvaranje, zatvaranje, uskladjivanje, movements).
- Zaposleni i uloge: `/employees` (CRUD, PIN, uloge), `/roles` (CRUD, dozvole), `/roster`, `/shifts`.
- Uredjaji: `/devices` (lista, pairing-codes, terminal-requests approve/reject, D revoke, replace-gateway).
- Lokacije i stolovi: `/locations`, `/areas`, `/tables` (CRUD, status, qr-token), `/legal-entities`.
- Moduli i podešavanja: `/modules` (lista, audit, PATCH), `/tenants` (pregled, branding), `/delivery/settings`,
  fiskalna podešavanja, `/notification-rules`, `/notification-webhook-endpoints`.
- Magacin: `/inventory/*` (jedinice, magacini, dobavljači, artikli, kretanja, narudžbenice, prijemi, popis,
  izveštaj dopune, stanja).
- Izveštaji: `/analytics/*`, `/owner/*`, `/restaurants/*`, `/audit/logs`, `/kds/*`, `/guest-requests`.

Ne ulaze u alate: prijava, registracija, ws-ticket, gateway-assertion, onboarding rute uređaja, `/sync/*`,
`/internal/*`, `/demo-tenants`, `/telemetry`, rute za ključeve.

## 6. Testovi (moraju pasti bez izmene)

1. Servis: pravljenje vraća ključ jednom, u bazi samo heš; ne-vlasnik odbijen; istekao i opozvan ključ ne prolazi;
   ključ drugog tenanta ne vidi niti opoziva tuđe ključeve; deaktiviran zaposleni ne prolazi.
2. Guard: `mk_` sa dobrim ključem postavlja tenant/zaposlenog iz reda (zaglavlje `x-tenant-id` ignorisano);
   `read` odbija POST; `@RejectApiKey` odbija ključ; nepoznat `mk_` 401; kolačić ne postaje ključ.
3. Matrice repoa (`require-permission-coverage`, `mutating-route-classification`, licenčne matrice)
   ostaju zelene sa novim rutama.
