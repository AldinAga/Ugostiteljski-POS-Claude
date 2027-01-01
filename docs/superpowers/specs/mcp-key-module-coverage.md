# POS MCP ključ: pokrivenost po modulima (2026-12-27)

Izvor: `management/MCP-SPEC.md`, `mcp-api-keys-design.md`, kod na `origin/master`. Čitanje (GET) je
otvoreno za svaki ključ sa opsegom `read`; izmene su zatvorene dok ruta nema `@AllowApiKey` (lista je
prikovana u `api-key-allowlist.spec.ts`). Potvrda za novac i brisanje živi u MCP serveru
(`confirm_token`); cloud-api proverava samo opseg, dozvole zaposlenog, licencu i modul.

| Modul                    | Čitanje | Izmene pre ovog PR-a  | Posle ovog PR-a                               | Ostaje zatvoreno i zašto                                                                                           |
| ------------------------ | ------- | --------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Meni i cene              | da      | da                    | da                                            | poreski profili (fiskalno)                                                                                         |
| Porudžbine               | da      | samo popust           | da: kreiranje, kuhinja, status bez zatvaranja | stavke, zatvaranje, popust, `force-close`, `cancel`, void i količina, napojnica (vlasnik: MCP ne dira novac, #583) |
| Računi i plaćanja        | da      | samo popust           | samo popust                                   | naplata, storno uplate, kasa (novac: čeka odluku vlasnika)                                                         |
| Kuhinja, KDS, stanice    | da      | ne                    | da: stanice, bump, recall                     | `GET /kds/board` ostaje bez SLA alarma                                                                             |
| QR porudžbine i gosti    | da      | ne                    | zahtevi gostiju: potvrda i zatvaranje         | gost rute (bez prijave); `GET /tables/:id/qr-token` zatvoren                                                       |
| Stolovi i prostorije     | da      | da                    | da                                            | QR token                                                                                                           |
| Smene i raspored         | da      | raspored              | raspored                                      | clock-in/out (lična radnja), `force-close` smene                                                                   |
| Kasa (cash sessions)     | da      | ne                    | ne                                            | novac                                                                                                              |
| Izveštaji                | da      | n/a                   | n/a                                           | -                                                                                                                  |
| Fiskalni status          | da      | ne                    | ne                                            | podešavanja fiskala čekaju računovođu                                                                              |
| Licenca restorana        | da      | n/a                   | n/a                                           | `GET /licence/status` je čitanje                                                                                   |
| Zalihe                   | da      | da                    | da                                            | -                                                                                                                  |
| Osoblje i uloge          | da      | izmena i deaktivacija | isto                                          | kreiranje, PIN, uloge, reaktivacija (trajan pristup)                                                               |
| Uređaji                  | da      | ne                    | ne                                            | uparivanje, odobravanje; opoziv i zamena gatewaya čekaju odluku                                                    |
| Lokacije, pravna lica    | da      | ne                    | ne                                            | `settings.manage`, fiskalni podaci; čeka odluku vlasnika                                                           |
| Moduli                   | da      | da (bez core)         | da                                            | core moduli                                                                                                        |
| Obaveštenja i webhookovi | da      | ne                    | ne                                            | izlazni URL i tajna (RejectApiKey)                                                                                 |

## Šta ovaj PR menja

Tri kontrolera dobijaju `@AllowApiKey` (porudžbine uz pet `@RejectApiKey` izuzetaka), KDS i zahtevi gostiju.
Dozvole zaposlenog i licenčne provere važe kao i za osobu, jer ključ radi u ime vlasnika.

## Pitanja vlasniku (odluka, ne kod)

1. Novac: da li ključ sme da naplati račun, stornira uplatu i otvara/zatvara kasu. Predlog: poseban opseg
   `sensitive` (kao u admin-api), zahteva migraciju (provera opsega u `mcp_api_keys`), broj daje chat 9.
2. Uređaji: opoziv uređaja i zamena gatewaya preko ključa (odobravanje i uparivanje ostaju kod osobe).
3. Lokacije i pravna lica: izmena preko ključa (utiče na fiskalne podatke).
4. `force-close` porudžbine i smene: ostaju kod osobe dok ne kažete drugačije.

## Ugovor za chat 2 (MCP server)

Rute ključem dostupne za opseg `write` (tačna lista, ne prefiks): `POST /orders`, `POST /orders/:id/send-to-kitchen`, `PATCH /orders/:id/status` (osim status `closed`), `POST /kds/stations`, `PATCH /kds/stations/:id`, `PATCH /kds/items/:itemId/bump|recall`, `POST /guest-requests/:id/acknowledge|close`.
Zatvoreno ključu (403), jer menja iznos računa ili ga zatvara: `POST /orders/:id/items`, `POST /orders/:id/close`, `POST /payments/discounts`, `PATCH /orders/:id/status` sa `closed`, `force-close`, `cancel`, void i količina stavke, `PATCH /orders/:id/tip`; gašenje modula catalog, orders, payments, cash i receipts. Tenant dolazi iz ključa, nikad iz zahteva.
MCP alat za dodavanje stavki ili zatvaranje računa treba ukloniti.
