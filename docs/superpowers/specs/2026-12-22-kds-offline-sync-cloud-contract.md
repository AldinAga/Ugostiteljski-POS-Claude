# KDS bez neta: ugovor sinhronizacije (strana cloud-api)

Status: revizija 3 (2026-12-22). Usklađena sa dizajnom `docs/kds-offline-gateway-design.md`
(odeljci 2.4, 2.6, 2.7, 3.2, 3.3, 4.4 i 6) i planom gatewaya. Revizija 3 rešava 13 neusklađenosti koje je
našao chat 6 (#357); odluke su u odeljku 10, a tamo gde ovaj dokument i dizajn govore različito, važi ovaj
dokument. Bez koda. Pisano 2026-12-22 po odluci vlasnika "KDS bez neta: pre prvog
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

Izuzetak su blokirana licenca i `NONE`: oblak ne odgovara telom sa statusom nego HTTP 402
(`licence_blocked` sa `reason`, ili `no_entitlement`). Gateway taj događaj DRŽI u redu: tretira ga kao
privremenu grešku (backoff, nikad dead-letter, ne troši broj pokušaja) i šalje ponovo kad se licenca vrati
(odeljak 10, tačka 7). Ako je `snapshotRequired` true, gateway posle pražnjenja reda povlači snapshot.

## 2. Novi tipovi događaja

| Tip                       | Šta znači                          | Telo (bitna polja)                                                 |
| ------------------------- | ---------------------------------- | ------------------------------------------------------------------ |
| `kds.item.bumped.offline` | Kuhinja je lokalno pomerila stavku | `orderId`, `orderItemId`, `toStatus`, `occurredAt`, `baseRevision` |

`order.status_changed.offline` NIJE deo ove faze: oblak za njega nema handler i gateway ga ne šalje.
Status narudžbe (`ready`, `served`) oblak izvodi iz bump-ova stavki, kao i danas.

`recall` se ne sinhronizuje offline. Gateway ga ne šalje kao događaj; lokalna ruta odgovara 409
`KDS_RECALL_NEEDS_CLOUD` osim kad je oblak dostupan i stavka nema neisporučen bump (dizajn 2.7). kds-web
sakriva dugme "Vrati" dok `source` nije `cloud` ili je `pendingSync` true za tu stavku, a 409 ipak
prikazuje kao poruku (odeljak 10, tačka 13).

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
- Telo (`payload`) ima pet OBAVEZNIH polja: `orderId`, `orderItemId`, `toStatus`, `occurredAt`,
  `baseRevision`. Gateway sme da doda `locationId`, `fromStatus`, `terminalId`, `employeeId` i
  `dedupeKey` (dizajn 3.2): oblak ih ne koristi za odluku, nego samo upisuje u audit; lokacija se uvek
  uzima iz kredencijala uređaja, a `locationId` iz tela koji se razlikuje od nje daje `rejected`,
  `order_not_found`. Envelope DTO ima slobodan `payload` objekat (globalni `forbidNonWhitelisted` ga ne
  proverava), pa strogost daje sam handler: nepoznata polja se ignorišu, a nedostajuće ili
  neispravno polje (id nije UUID, `toStatus` nepoznat, `occurredAt` nije ISO UTC) daje
  `rejected`, `invalid_payload`.
- Oblak ne koristi `occurredAt` za redosled, nego za SLA i prikaz (tačka 6).

## 4. Revizija stavke

Dodaje se kolona `production_ticket_items.revision integer not null default 1` (postojeći redovi dobijaju
1, kao i `local_revision` na gatewayu), koja raste za 1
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
| Suspendovana, opozvana ili otkazana licenca, ili `NONE`   | HTTP 402 `licence_blocked` / `no_entitlement`: DRŽI  |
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

- `occurredAt` je ISO 8601 UTC. Gateway ga pre slanja steže na svoj sat (`clampOccurredAt`). Oblak
  tolerise do 5 minuta u budućnosti; za veće odstupanje PRIMENJUJE prelaz (stanje je važnije od sata),
  uzima vreme prijema umesto `occurredAt`, odgovara `accepted` sa `reason: clock_skew` i piše audit
  `kds.offline_event_adjusted`. Oblak više ne odbacuje događaj zbog sata.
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
promenama ili odmah posle njih. Spojeno: #341 (kod `licence_blocked` i `reason`) i #302 (čitanje i
završavanje posle pravog isteka).

## 10. Revizija 3: odluke po tačkama neusklađenosti (chat 6, #357)

Pravilo: važi ovaj dokument; gde je ćutao ili je bio očigledno pogrešan, ovde je dopunjen. Kod
usklađuju chat 3 (gateway) i chat 6 (kds-web), a cloud strana ide u `feat/kds-offline-sync-cloud`.

| #   | Pitanje                                                    | Odluka                                                                                                                                                                                                                                                                                                                                                                                                 |
| --- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | `localOnly`: narudžba ili stavka                           | Samo na narudžbi (`BoardOrder.localOnly`). Stavka nema to polje; stavke lokalne narudžbe nasleđuju stanje od nje. Oblak ga nikad ne šalje, polje je samo gatewayovo.                                                                                                                                                                                                                                   |
| 2   | `orderNumberPending`, `pendingSyncCount`, `cancelledItems` | Gatewayova polja, opciona za kds-web. Oblak ih ne šalje (`cancelledItems` oblak može da doda kasnije, C9-4, istog oblika). Bez polja kds-web ponaša kao da su `false`, `0` i prazna lista.                                                                                                                                                                                                             |
| 3   | Status u 200 `noop` odgovoru                               | HTTP odgovori gatewaya za bump koriste rečnik table: `sent`, `preparing`, `ready` (`sent` je oblačno `queued`). `queued` postoji samo u događaju i u snapshotu oblaka; preslikavanje je `localStatusFor` i obrnuto.                                                                                                                                                                                    |
| 4   | Konflikt: `accepted`/`rejected` ili 200 `ignored`          | Važi odeljak 5 ovog dokumenta: `already_applied` i `superseded` su `accepted`, nedozvoljen prelaz je `ignored`, otkazana stavka i nepoznata narudžba su `rejected`. Dizajn 3.3 (sve `ignored`) je zastareo. Za gateway su sva četiri statusa isto: događaj izlazi iz reda, a `local_kds_items.sync_result` je `accepted`, `duplicate` ili `ignored` (`rejected` se upisuje kao `ignored` sa razlogom). |
| 5   | Početna revizija                                           | 1 (kolona `default 1`, postojeći redovi 1). Raste za 1 na bump, recall i storno stavke.                                                                                                                                                                                                                                                                                                                |
| 6   | `occurredAt` u budućnosti                                  | Gateway ga steže na svoj sat. Oblak tolerise 5 minuta; preko toga primenjuje prelaz sa vremenom prijema i `accepted`, `clock_skew` (odeljak 6). Ne odbacuje događaj.                                                                                                                                                                                                                                   |
| 7   | Licenca u syncu                                            | Blokirana licenca i `NONE`: oblak odgovara HTTP 402 (`licence_blocked` ili `no_entitlement`) i NE upisuje red u `sync_inbox_events`; gateway događaj DRŽI i ponavlja sa backoff-om, bez dead-lettera. Pravi istek: prelaz se primenjuje. Nikad `ignored` zbog licence.                                                                                                                                 |
| 8   | Licenca u kds-web                                          | Obe putanje vode u isti "blokirano": gatewayov 423 (`reasonCode` `ENTITLEMENT_SUSPENDED`, `INSTALLATION_REVOKED`, `CLOCK_TAMPER_SUSPECTED`) i oblačni 402 `licence_blocked` (sa `reason`). 402 `subscription_expired` je istek (čitanje radi), 402 `no_entitlement` je zasebna poruka. Gateway pod blokiranom licencom ne vraća tablu.                                                                 |
| 9   | Polja `payload`-a                                          | Pet obaveznih (odeljak 3); gateway sme da doda `locationId`, `fromStatus`, `terminalId`, `employeeId`, `dedupeKey`. Oblak ih ne koristi za odluku.                                                                                                                                                                                                                                                     |
| 10  | `order.status_changed.offline`                             | Nije u ovoj fazi (odeljak 2). Gateway ga ne šalje; oblak nema handler.                                                                                                                                                                                                                                                                                                                                 |
| 11  | `snapshotRequired`                                         | `true` za `accepted/superseded`, `ignored` i `rejected`; `false` za `accepted/already_applied`, `duplicate` i držanje zbog licence. Gateway povlači snapshot kad se red te narudžbe isprazni.                                                                                                                                                                                                          |
| 12  | Zastareo odeljak 11 dizajna                                | Dizajn je preuređen: pozivi na "odeljak 11" čitaju se kao dizajn 2.4, 2.6, 3.2, 3.3, 4.4 i 6. Ovaj dokument ih više ne navodi pod starim brojem.                                                                                                                                                                                                                                                       |
| 13  | Recall bez veze                                            | Nema offline događaja. Lokalna ruta daje 409 `KDS_RECALL_NEEDS_CLOUD` ("Vraćanje stavke radi kad se veza vrati.") kad oblak nije dostupan ili stavka ima neisporučen bump. kds-web sakriva dugme dok `source` nije `cloud` ili je `pendingSync`; "ne nudi" znači UI, a 409 je zaštita.                                                                                                                 |

Gateway u telu 202 odgovora na bump šalje `pendingSync: true` (dizajn 2.6). Cloud kod koji tek treba
da prati ove odluke (moja grana): tačka 6 (primeni umesto `ignored occurred_in_future`), tačka 7
(402 umesto `rejected licence_blocked`), tačka 5 (kolona `revision`, još nije napisana).
