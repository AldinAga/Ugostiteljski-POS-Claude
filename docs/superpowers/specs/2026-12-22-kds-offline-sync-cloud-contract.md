# KDS bez neta: ugovor sinhronizacije (strana cloud-api)

Status: predlog za pregled, revizija 2 (usklađena sa dizajnom table u #321, odeljak 11, i planom
gatewaya u #325). Bez koda. Pisano 2026-12-22 po odluci vlasnika "KDS bez neta: pre prvog
restorana". Ovaj dokument određuje samo ono što cloud-api obećava.

## 1. Osnova: postojeći outbox, ne novi kanal

Gateway šalje događaje na `POST /sync/events` (autentikacija uređaja). Cloud-api dedupira po
`eventId` u `sync_inbox_events` (`onConflictDoNothing`) i odgovara HTTP 200 sa telom
`{status, eventId, reason?, snapshotRequired?}`. Gateway parsira telo, ne samo HTTP kod:

| `status`    | Značenje                                                                  | Šta radi gateway                                            |
| ----------- | ------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `accepted`  | Primenjeno ili već primenjeno (`reason`: `already_applied`, `superseded`) | Beleži `processed_at`, izlazi iz reda                       |
| `duplicate` | Isti `eventId` je već obrađen                                             | Isto kao `accepted`                                         |
| `ignored`   | Prelaz nije moguć (unazad, preskok koji mapa ne dozvoljava)               | Beleži `processed_at`, izlazi iz reda. Nikad ne zaglavljuje |
| `rejected`  | Trajno odbijeno (`reason`: `item_cancelled`, `not_found`)                 | Beleži `processed_at`, upisuje u dnevnik odbijenih          |

Izuzetak je `rejected` sa `reason: licence_blocked`: taj događaj ostaje u redu i šalje se ponovo
kad se licenca vrati. Ako je `snapshotRequired` true, gateway posle pražnjenja reda povlači
snapshot.

## 2. Novi tipovi događaja

| Tip                            | Šta znači                                            | Telo (bitna polja)                                                 |
| ------------------------------ | ---------------------------------------------------- | ------------------------------------------------------------------ |
| `kds.item.bumped.offline`      | Kuhinja je lokalno pomerila stavku                   | `orderId`, `orderItemId`, `toStatus`, `occurredAt`, `baseRevision` |
| `order.status_changed.offline` | Lokalna promena statusa narudžbe (`ready`, `served`) | `orderId`, `toStatus`, `occurredAt`                                |

`recall` se ne sinhronizuje offline. Gateway ga lokalno ne nudi dok je bez veze.

## 3. Idempotencija i redosled

- `eventId` je UUID koji gateway pravi pri lokalnom bump-u i trajno čuva. Ponovno slanje nosi isti
  `eventId`, pa oblak odgovara `duplicate`.
- **Poslovni ključ** je `(tenantId, deviceId, orderItemId, toStatus, baseRevision)`, gde je
  `baseRevision` revizija STAVKE (tačka 4). Dva različita `eventId` sa istim ključem su jedan bump:
  drugi dobija `accepted already_applied`. `tenantId` i `deviceId` dolaze iz kredencijala
  gatewaya, nikad iz tela.
- Nema `localSeq`: envelope ga ne nosi. Redosled daje FIFO po agregatu. **`aggregate_id` u outboxu
  je `orderId`, onaj isti id narudžbe koji oblak zna** (UUID oblačne narudžbe, ne lokalni
  `clientOrderId`), pa je FIFO po narudžbi: gateway šalje događaje iste narudžbe redom i čeka
  odgovor pre sledećeg. Različite narudžbe idu paralelno.
- Telo (`payload`) nosi tačno pet polja: `orderId`, `orderItemId`, `toStatus`, `occurredAt`,
  `baseRevision`. Envelope DTO ima slobodan `payload` objekat (globalni `forbidNonWhitelisted` ga ne
  proverava), pa strogost daje sam handler: nepoznata polja se ignorišu, a nedostajuće ili
  neispravno polje (id nije UUID, `toStatus` nepoznat, `occurredAt` nije ISO UTC) daje
  `rejected`, `invalid_payload`.
- Oblak ne koristi `occurredAt` za redosled, nego za SLA i prikaz (tačka 6).

## 4. Revizija stavke

Dodaje se kolona `production_ticket_items.revision integer not null default 0`, koja raste za 1
na svaku promenu statusa stavke (bump, recall, otkaz). Tabla radi sa tom revizijom, pa je
`baseRevision` revizija stavke koju je gateway poslednju video. Izmena je ručna migracija,
`0066_production_ticket_items_revision.sql` (broj je privremen: numeriše se pri pisanju, posle
poslednje spojene), sa `IF NOT EXISTS` zaštitom i unosom u `meta/_journal.json`.

Stariji `baseRevision` sam ne odbija događaj, jer lokalna kuhinja ne može da zna novu reviziju.
Služi za ključ iz tačke 3 i za odluku da li gateway treba snapshot.

## 5. Odgovori oblaka

Primenjuje se isto što i živi `bumpItem`, u jednoj transakciji, sa uslovnim UPDATE-om nad stavkom
(`WHERE id = ? AND status = <pročitano>`, prazan rezultat znači izgubljena trka).

| Situacija u oblaku                                        | Odgovor                                              |
| --------------------------------------------------------- | ---------------------------------------------------- |
| Stavka već u ciljnom statusu                              | `accepted`, `already_applied`                        |
| Stavka je dalje od cilja                                  | `accepted`, `superseded` (stanje ide samo napred)    |
| Stavka je otkazana ili stornirana (`cancelled`, `voided`) | `rejected`, `item_cancelled`                         |
| Narudžba je plaćena ili zatvorena, a stavka nije otkazana | **primenjuje se**, kao običan bump                   |
| Nedozvoljen prelaz (unazad, nepoznat)                     | `ignored` (200), audit `kds.offline_event_ignored`   |
| Narudžba ne postoji ili je tuđi tenant/lokacija           | `rejected`, `order_not_found` (ne otkriva tuđe)      |
| Stavka ne pripada toj narudžbi ili ne postoji             | `rejected`, `order_not_found` (isti odgovor)         |
| Plaćena/zatvorena narudžba                                | nikad `order_closed`: primenjuje se (V3, dole)       |
| `baseRevision` zastareo, a prelaz je i dalje dozvoljen    | `accepted`; `stale_base_revision` je samo napomena   |
| Suspendovana, opozvana ili otkazana licenca, ili `NONE`   | `rejected`, `licence_blocked` (ostaje u redu)        |
| Pravi istek licence                                       | primenjuje se, kao `bump` posle isteka (#302)        |
| Oblak privremeno ne radi                                  | HTTP 5xx ili timeout, ponavlja se sa istim `eventId` |

Preskok `queued` → `ready` je dozvoljen, jer ga dozvoljava i oblačna mapa prelaza. Gateway koristi
istu mapu.

**Plaćena narudžba ostaje na tabli** dok su njene stavke u pripremi (dizajn V3: tablu određuje
stanje stavki). Zato oblak ne vraća `order_closed` za plaćenu narudžbu. Tabla se skida tek kad je
stavka otkazana ili kad su sve stavke spremne ili otkazane (granica 12 h). Danas
`closeOrderIfFullyPaid` zatvara narudžbu pri punoj naplati, pa tabla i Expo skidaju narudžbu, a
`bump` vraća 400. To je zasebna izmena u kodu (isti PR kao ovaj ugovor ili neposredno pre njega) i
ovaj ugovor je ne zaobilazi: bump zatvorene narudžbe mora biti dozvoljen.

### Oblik stavke u snapshotu (`GET /sync/orders/:orderId/snapshot`)

Postojeći `OrderSnapshot` (order-adoption.service.ts) ostaje: `id`, `status`, `locationId`,
`tableId`, `areaId`, `currency`, `businessDate`, `totalMinor`, `paidMinor`, `adoptedByDeviceId`,
`version`, `payments[]` i `items[]`. Stavka nosi `id`, `productId`, `productName`, `quantity`,
`unitPriceMinor`, `lineTotalMinor`, `status`, `note`, `modifiers[]`. Ovaj ugovor dodaje stavci
`revision` (tačka 4). `items[].status` su oblačne vrednosti stavke; `CloudOrderSnapshot` ih
preslikava u lokalne (`localStatusFor`): `queued` i `preparing` ostaju, `ready` i `served` su
spremno, `cancelled` i `voided` su otkazano. Snapshot se čita bez zaključavanja licencom
(device-credential ruta) i vraća 404 za tuđu narudžbu.

## 6. Vreme i alarmi

- `occurredAt` je ISO 8601 UTC, od gatewaya, koji šalje pouzdan sat. Oblak odbija (kao `ignored`)
  događaj sa `occurredAt` više od 5 minuta u budućnosti.
- SLA i izveštaji koriste `occurredAt` (vreme bump-a), ne vreme prijema, pa kašnjenje sinhronizacije
  ne pravi lažne alarme. Vreme prijema se čuva zasebno u `sync_inbox_events`.
- Događaj stariji od 120 s u trenutku prijema ne pravi `order:ready` ni SLA alarm (kuhinja je to
  već videla lokalno). Stanje se ipak primenjuje.

## 7. Posle oporavka

1. Odgovor nosi `snapshotRequired` (true ako je bilo `ignored`, `superseded` ili `rejected`).
2. Kad je red prazan, gateway zove `GET /sync/orders/:orderId/snapshot` za narudžbe sa takvim
   odgovorom.
3. Odbijeni i ignorisani događaji su vidljivi u oblaku (`sync_inbox_events` sa razlogom, plus
   audit), a gateway ih čuva u dnevniku odbijenih 30 dana.

## 8. Šta ovaj ugovor ne radi

- Ne dozvoljava kreiranje stavki ni narudžbi preko KDS događaja (to su postojeći `order.*.offline`).
- Ne uvodi nova prava za KDS terminal: isti `kds.bump_ticket`, tenant i lokacija iz kredencijala.
- Ne rešava istovremeni bump na dva ekrana iste lokacije: to rešava lokalna tabla (jedan pisac po
  stanici), a u oblaku oba događaja završe kao `already_applied` ili `superseded`.

## 9. Licenca (veza sa #302)

Pravi istek i suspenzija se razlikuju i u HTTP odgovoru: 402 `subscription_expired` samo za pravi
istek, a za suspendovano, opozvano i otkazano novi kod `licence_blocked`. To je izmena u
`LicenceGuard` i `ModuleGuard` (isti `lapsedReadable` flag iz #302), pa ide zajedno sa tim
promenama ili odmah posle njih.
