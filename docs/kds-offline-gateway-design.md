# KDS bez interneta: lokalna tabla i red na site-gateway-u

Datum: 2026-12-22. Status: predlog za pregled (chat 3 gateway, chat 5 hard lock, chat 9 cloud-api, chat 13 kds-web),
sa odlukama vlasnika (odeljak 0). Ovaj dokument ne menja kod. Tvrdnje o postojećem kodu su pročitane u `master`
(spojen u ovu granu kao 82172881). Ništa nije pokrenuto; ponašanje je zaključeno iz koda.

Prateći dokumenti, usklađeni u odeljku 11:

- PR #314 (chat 9): `docs/superpowers/specs/2026-12-22-kds-offline-sync-cloud-contract.md`, ugovor sinhronizacije;
- PR #325 (chat 3): `docs/superpowers/specs/2026-12-22-gateway-local-kds-plan.md`, plan lokalnog KDS-a u gateway-u.

## 0. Odluke vlasnika (2026-12-22, preko orkestratora)

| Odluka                   | Sadržaj                                                                                                                                                                                                   | Gde je u dizajnu |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| V1 licenca               | "Da, samo čitanje radi." Posle PRAVOG isteka licence kuhinja i kasa vide i završavaju postojeće narudžbe; bump stavki poslatih pre isteka je dozvoljen. Nove narudžbe i izmene na kasi ostaju zaključane. | 6                |
| V1a blokirana licenca    | Suspendovana, opozvana ili otkazana licenca: sve zaključano, UKLJUČUJUĆI čitanje table. Samo pravi istek čita.                                                                                            | 6                |
| V2 broj narudžbe         | Kuhinja vidi oblačni broj kad ga gateway zna. Do tada `L-12 · čeka oblak`. Kad oblačni broj stigne, menja se u istom redu, bez pomeranja kartice.                                                         | 2.4, 5           |
| V3 plaćena narudžba      | Plaćena narudžba ne nestaje sa table dok sve njene stavke nisu spremne ili otkazane. Plaćena stavka ne sme nestati iz kuhinje, a naplata ne sme zadržati kuvanje. Danas oblak radi suprotno (4.4).        | 2.4, 3.3, 4.4, 8 |
| V4 bump kroz lokalni red | Bump uvek ide kroz lokalni red gateway-a, i kad net radi. Expo i kasa ga vide 1 do 2 s kasnije. Ekran koji je napravio bump odmah prikazuje novo stanje (optimistično).                                   | 2.6, 5           |
| PR #314 (za chat 9)      | `baseRevision` = revizija STAVKE; bez `localSeq`; poslovni konflikt se odgovara sa 200 `ignored`.                                                                                                         | 2.6, 3           |

## 1. Kontekst, ciljevi, neciljevi

### Kako je danas

Nalaz `docs/kds-gateway-cloud-outage.md`: `apps/site-gateway/src/api/cloud-proxy.ts` je čist reverse proxy.
`/api/backend/*` ide na `/api/v1/*` oblaka, `/ws/kds` ide na `/ws/kds` oblaka. Gateway nema svoju KDS tablu, keš ni
red za bump. Kad oblak ne odgovara, tabla ostaje na ekranu (keš u localStorage, 12 h), ali nova narudžba ne stiže, a
bump pada i vraća stavku na stari status.

Kasa je već local-first. `pos-web` (`stores/cart.ts`) šalje kreiranje narudžbe, stavke, storno stavke, slanje u
kuhinju i naplatu na gateway (`components/orders/order-routes.ts`). Gateway piše `local_orders`,
`local_order_items`, `local_payments` i red u `outbox` u jednoj SQLite transakciji. `OutboxWorker` isporučuje
događaje na `POST /api/v1/sync/events`, gde ih `SyncService` primenjuje (`order.created.offline`,
`order.item_added.offline`, `order.sent_to_kitchen.offline`, `order.item_voided.offline`,
`order.payment_recorded.offline`, `order.payment_voided.offline`). Narudžba poslata u kuhinju bez neta zato postoji
na gateway-u. Kuhinja je samo ne vidi.

Šta NE postoji danas (proveriti pre nego što se pretpostavi):

- Gateway ne zna mapiranje proizvod → kuhinjska stanica. `cart.ts` ne šalje `kitchenStation` u
  `POST /orders/:id/items`; oblak ga uzima iz kataloga (`order.service.ts`, `input.kitchenStation ?? product.kitchenStation`).
  U `local_order_items.kitchen_station` je zato `NULL` za stavke sa kase.
- Gateway nema listu stanica (id, kod, naziv, SLA pragovi), stolova ni zona. Lokalna narudžba ima samo
  `local_sequence`, nema oblačni `orderNumber` dok se `order.created.offline` ne primeni.
- Gateway nema production tickete. `BoardItem.id` na tabli je `production_ticket_items.source_order_item_id`, tj.
  id stavke narudžbe, koji je isti na kasi, gateway-u i oblaku (klijentski UUID). Ticket id u oblaku je slučajan
  UUID iz `createProductionTickets` i kds-web ga nikad ne vidi.
- Revizija stavke ne postoji. `production_ticket_items` nema kolonu verzije ni revizije; postoje samo
  `production_tickets.version` (po ticketu) i `orders.revision` (po narudžbi). Odluka za #314 (`baseRevision` =
  revizija stavke) zato traži novu kolonu u oblaku (3.3).
- Ništa ne prenosi KDS stanje iz oblaka na gateway (QR narudžbe, storno iz back-office-a, bump sa sesije koja ne
  ide preko gateway-a). Postoji samo `GET /sync/orders/:orderId/snapshot` za jednu narudžbu (`sync.controller.ts`).
- `local_order_items` nema `sent_at`. Status `sent` se upisuje sa `updated_at`, koji se kasnije menja i stornom.
- `order.sent_to_kitchen.offline` se u oblaku primenjuje sa vremenom sinhronizacije: `applyOrderSentToKitchenOffline`
  ne prosleđuje `occurredAt`, pa ticket dobija `sentAt` = trenutak sinhronizacije.

### Ciljevi

1. Kuhinja vidi narudžbu sa kase u roku od 2 s i kad gateway nema internet.
2. Bump radi bez interneta, preživljava restart gateway-a i stiže u oblak tačno jednom.
3. kds-web ostaje na istim URL-ovima i istom obliku odgovora. Nova polja su opciona; stari kds-web radi sa novim
   gateway-om, novi kds-web radi sa starim gateway-om.
4. Kuhinja nikad ne izgubi stavku koju kuva bez vidljivog traga na ekranu.
5. Jedan put za bump, svaki dan (V4). Put koji se koristi samo u ispadu niko ne testira dok ne zatreba.

### Neciljevi (faza 1)

- QR narudžbe gostiju bez interneta. `guest-web` živi u oblaku.
- Recall bez interneta (isto kao #314 i #325). Recall ide u oblak i radi samo kad je oblak dostupan (2.7).
- Provera PIN-a menadžera bez interneta (`ManagerPinDialog` u `Header.tsx` zove `/employees/verify-manager-pin`,
  poruka `PIN_CLOUD_UNREACHABLE_MESSAGE` već postoji).
- SLA obaveštenja vlasniku (`kds.ticket_critical`) dok je net pao. Lokalna tabla boji kartice, ali ne šalje alarm.
- Obaveštenje kasi "narudžba spremna" (`order:ready`) dok je net pao. Posle oporavka se šalje samo ako je bump mlađi
  od 120 s (3.3, tačka 5).
- Novac, fiskalizacija, cene. KDS ništa od toga ne računa ni ne menja.
- Više gateway-a na istoj lokaciji.

## 2. Kontrakt koji kds-web očekuje od gateway-a

### 2.1 Opšta pravila

- Putanje su iste kao danas i iste kao u #325: kds-web zove `PROXIED_API_BASE` = `/api/backend` (`api/client.ts`)
  i `/ws/kds` (`proxiedWsUrl()`). Gateway registruje svoje rute za ove tačne putanje pre proxy-ja, u scope-u
  proxy-ja posle njegovog `onRequest` hook-a (#325, odeljak 10). Ostatak `/api/backend/*` ide kroz proxy kao danas.
  Chat 3 testom dokazuje da statička ruta pobeđuje `/api/backend/*` wildcard iz `@fastify/http-proxy`.
- Autentikacija: `X-Device-ID` + `X-Device-Credential` kao danas (`core/device-auth.ts`). Tenant i lokacija
  dolaze isključivo iz uređaja. `locationId` iz query-ja je selektor; ako se ne poklapa sa lokacijom uređaja,
  gateway ga zamenjuje lokacijom uređaja, isto kao `KdsController.locationOf`. Bump traži `deviceType = 'kds'`;
  drugi tip dobija 403 `KDS_DEVICE_REQUIRED`.
- Postojeći odgovori za mrtav ili nepovezan uređaj ostaju bajt-za-bajt isti (`DEVICE_UNAUTHORIZED` 401,
  `TERMINAL_NOT_LINKED` 503, `TERMINAL_PENDING` 503), jer ih `utils/deviceRejected.ts` čita po kodu.
- Greške lokalnih KDS ruta imaju oblik oblaka: `{ "statusCode": 409, "code": "KDS_ORDER_CANCELLED", "message": "<srpski tekst>" }`.
  `licenceLockOf` i `isDeviceRejectionBody` čitaju `data.code`, pa isti oblik ne traži izmenu klijenta.
- Svaka lokalna KDS ruta, i GET, prvo proverava stanje licence (6). Gateway-ev hard lock danas propušta svaki GET,
  pa lokalna ruta ne sme da se osloni na njega (V1a).
- Uspešan lokalni upis vraća 2xx tek posle COMMIT-a u SQLite. Neuspeh upisa je 500 `KDS_LOCAL_WRITE_FAILED`, nikad 2xx.

### 2.2 Izvor table: oblak sa lokalnim slojem, ili samo lokalno

Gateway uvek gradi odgovor sam:

1. Proveri licencu (6). Blokirana licenca: 423, kraj. Bez licence: 402 `no_entitlement`, kraj.
2. Pita oblak `GET /api/v1/kds/board` sa identitetom terminala (ista zaglavlja kao proxy), timeout 2500 ms.
3. Uspeh: na odgovor oblaka primeni lokalni sloj (2.3), upiše odgovor u ogledalo i vrati `source: 'cloud'`.
4. Neuspeh bez odgovora, 502/503/504 ili timeout: gradi tablu iz ogledala + lokalnih narudžbi + lokalnog sloja i
   vraća `source: 'local'`. Izbor izvora ima histerezu (#325: 2 neuspeha za prelaz na lokalni izvor; 3 dobra
   heartbeat-a i prazan KDS red za povratak), da tabla ne skače između izvora na lošoj vezi.
5. Odgovor oblaka 402 `subscription_expired`: gateway pamti kod u `local_config` (`kds_cloud_licence_lock` + vreme
   prvog 402), gradi tablu kao u koraku 4 i vraća 200 sa `source: 'local'` i `licenceLock: 'expired'` (V1).
   Zapamćen kod se briše prvim odgovorom oblaka koji nije 402.
6. Odgovor oblaka 402 `no_entitlement` ili 401/403/404 sa kodom se prosleđuje nepromenjen.

### 2.3 Lokalni sloj (overlay)

Primenjuje se i na oblačni i na lokalni odgovor:

- Stavka sa neisporučenim KDS događajem (`kds.item.bumped.offline` u `outbox`, `processed_at IS NULL`, nije
  dead-letter) prikazuje lokalni status i dobija `pendingSync: true`.
- Narudžba sa kase koju oblak još ne zna (`LocalOrderService.isKnownToCloud` = false), sa stavkama u statusu `sent`,
  dodaje se na tablu stanice na koju je proizvod rutiran (ogledalo, 3.4). Dobija `localOnly: true`.
- Stavka stornirana lokalno (`local_order_items.status = 'voided'`) nestaje iz `items` i ide u `cancelledItems` (2.4).
- Oblak pobeđuje za storno i otkaz: stavka koju oblak vrati kao otkazanu ili narudžba koju oblak javi kao
  storniranu/otkazanu se ne vraća lokalnim slojem (pravila u 4).

### 2.4 `GET /api/backend/kds/board?locationId=&stationId=[&businessDate=]`

Odgovor je `BoardResponse` iz `apps/kds-web/src/types/kds.ts`, sa ovim opcionim poljima:

| Polje                           | Tip                    | Značenje                                                                                          |
| ------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------- |
| `source`                        | `'cloud' \| 'local'`   | Odakle je osnova table. Bez polja = stari gateway ili direktan oblak, tumači se kao `'cloud'`.    |
| `lastSyncedAt`                  | `string \| null` (ISO) | Kad je gateway poslednji put dobio tablu ove stanice od oblaka. `null` = nikad.                   |
| `pendingSyncCount`              | `number`               | Neisporučeni `order.*` i `kds.*` događaji ove lokacije u outbox-u.                                |
| `licenceLock`                   | `'expired' \| null`    | Pravi istek koji gateway zna (hard lock ili zapamćen 402 oblaka). Ostali lockovi nemaju tablu.    |
| `BoardOrder.localOnly`          | `boolean`              | Oblak još nema ovu narudžbu.                                                                      |
| `BoardOrder.orderNumberPending` | `boolean`              | `true` dok gateway ne zna oblačni broj; `orderNumber` je tada `L-<local_sequence>` (V2).          |
| `BoardOrder.cancelledItems`     | `CancelledBoardItem[]` | Stavke stornirane posle slanja u kuhinju, prikazuju se 10 min.                                    |
| `BoardItem.pendingSync`         | `boolean`              | Lokalna promena ove stavke još nije potvrđena u oblaku.                                           |
| `BoardItem.revision`            | `number`               | Revizija stavke (`local_kds_items.local_revision`). Samo informativno; kds-web je ne šalje nazad. |

`CancelledBoardItem` = `BoardItem` bez `slaState`, sa `status: 'cancelled'`, `cancelledAt: string`,
`cancelledBy: 'local' | 'cloud'`, `lastKitchenStatus: 'sent' | 'preparing' | 'ready'`. Oblak danas ovo polje
ne šalje (C9-4).

Lokalno izračunata polja: `elapsedSeconds` i `slaState` po satu gateway-a i pragovima stanice iz ogledala, istom
formulom kao `KdsService.computeSlaState`. `readyItems` sadrži stavke koje su postale `ready` pre najviše 300 s
(`RECALL_WINDOW_SECONDS` u `kds.service.ts`).

Filter narudžbi (V3): narudžba je na tabli dok ima bar jednu stavku u `sent` ili `preparing`, ili `ready` stavku u
prozoru od 300 s, i nije stornirana ni otkazana. Naplata (`closed`, lokalno `closed_at IS NOT NULL`) je ne skida.
Stornirana ili otkazana narudžba odlazi sa table, a njene stavke koje su bile u radu idu u `cancelledItems`. Oblak
danas filtrira po statusu narudžbe (`BOARD_ORDER_STATUSES = ['sent','in_progress']`) i skida plaćenu narudžbu;
predlog izmene je u 4.4.

Broj narudžbe (V2): `orderNumber` je oblačni broj čim ga gateway zna (iz `boards` ogledala po `orderId`, posle
primene `order.created.offline`). Do tada je `L-<local_sequence>` sa `orderNumberPending: true`. Kartica se
identifikuje i sortira po `orderId` i vremenu slanja, nikad po broju, pa zamena broja ne pomera karticu. To važi
samo ako oblak čuva stvarno vreme slanja (3.3, tačka 4); sa vremenom sinhronizacije bi kartica skočila.

Polja koja lokalno nisu poznata: `tableName` i `areaName` dolaze iz ogledala stolova (3.4); bez ogledala su `null`.
`guestCount` i `note` dolaze iz `local_orders`. `variantName`, `seatNumber`, `course`, `displayOrder` su `null` za
lokalne narudžbe, jer ih `local_order_items` nema.

Greške: 400 `KDS_STATION_NOT_IN_LOCATION` (stanica iz ogledala ne pripada lokaciji uređaja), 503
`KDS_LOCAL_UNAVAILABLE` (oblak nedostupan i ogledalo stanica nikad nije napunjeno), 402 i 423 po odeljku 6.

### 2.5 `GET /api/backend/kds/stations?locationId=[&includeInactive=]`

Isto pravilo kao 2.2. Odgovor je niz `KDSStation`, pa se ne mogu dodati polja; izvor ide u zaglavlje
`X-KDS-Source: cloud | local`. Bez ogledala: 503 `KDS_LOCAL_UNAVAILABLE`.

### 2.6 `PATCH /api/backend/kds/items/:itemId/bump`

Zahtev: postojeći `BumpRequest` (`orderId`, `toStatus: 'preparing' | 'ready'`, `employeeId?`, `expectedRevision?`),
bez novih polja.

Bump UVEK ide u lokalni red, i kad je oblak dostupan (V4). Gateway u jednoj SQLite transakciji:

1. Proveri licencu (6) i da stavka pripada narudžbi tenanta i lokacije uređaja (ogledalo ili `local_orders`).
   Inače 404.
2. Pročita red iz `local_kds_items`: trenutni status i `local_revision`. To je `baseRevision`. Proveri prelaz po
   istoj tabeli kao `KDS_ITEM_TRANSITIONS`: `queued → preparing | ready`, `preparing → ready` (preskok
   `queued → ready` je dozvoljen, kao u oblaku; odgovor na pitanje iz #314).
3. Uslovni UPDATE je zaštita:
   `UPDATE local_kds_items SET status = :to, local_revision = local_revision + 1, pending_sync = 1 WHERE tenant_id = ? AND item_id = ? AND status = :from AND local_revision = :baseRevision`.
   0 promenjenih redova = neko je pretekao; ponovo pročitaj i odgovori po tabeli ispod.
4. Upiše red u `kds_bump_log` i red u `outbox` (`aggregate_type = 'order'`, `aggregate_id = orderId`,
   `event_type = 'kds.item.bumped.offline'`, payload u 3.2).

Ključ idempotentnosti: `tenantId + deviceId + itemId + toStatus + baseRevision`, jedinstveni indeks u
`kds_bump_log`. Zašto baš ovaj ključ:

- `ticketId` ne ulazi: kds-web ga nema, a lokalni i oblačni ticket nisu isti red. Stavka pripada tačno jednom
  ticketu, pa `itemId` nosi istu informaciju.
- `clientSeq` iz ranije verzije ovog dokumenta je uklonjen. Trebao je samo za ciklus ready → recall → ready, gde bi
  drugi `ready` izgledao kao duplikat. `baseRevision` to pokriva: recall (u oblaku, 2.7) podiže reviziju stavke, pa
  sledeći `ready` ima novi `baseRevision` i novi ključ. kds-web ne mora da čuva brojač.
- `localSeq` ne postoji (odluka za #314). Redosled daje outbox: FIFO po agregatu `order` (3.1).

Posledice za retry i redosled:

- Ponovljen tap ili retry posle timeout-a, kad je prvi upis uspeo: stavka je već u cilju i revizija je porasla, pa
  gateway odgovara 200 `noop` i ne piše ništa. Ako prvi upis nije uspeo, retry je prvi uspešan upis.
- Retry outbox reda nosi isti `eventId` (outbox id), pa oblak odgovara `duplicate`.
- Isti logički bump pod novim `eventId` (operater vrati red u red sa admin strane): oblak vidi da je stavka već u
  cilju ili dalje i odgovara 200 `ignored` (`already_applied` ili `superseded`, 3.3).
- Dva ekrana iste stanice: uslovni UPDATE propusti samo prvi; drugi dobija 200 `noop` sa trenutnim stanjem.
- `expectedRevision` iz tela se ne koristi za odbijanje: stanja idu samo napred, a gateway čita reviziju u istoj
  transakciji. Razlika prema #325 (on predlaže odgovor sa trenutnim stanjem kad je `expectedRevision` stariji) je u
  C3-6.

Odgovori:

| Slučaj                                                                        | Status | Telo                                                                                     |
| ----------------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------- |
| Novi bump primljen                                                            | 202    | `{ itemId, orderId, status, revision, pendingSync: true, source: 'local', licenceLock }` |
| Stavka već u cilju ili dalje (retry, drugi ekran)                             | 200    | `{ itemId, orderId, status: <trenutni>, revision, noop: true }`, bez outbox reda         |
| Prelaz unazad ili nepoznat                                                    | 400    | `KDS_TRANSITION_NOT_ALLOWED`                                                             |
| Stavka ili narudžba ne postoji, ili je drugog tenanta ili lokacije            | 404    | `KDS_ITEM_NOT_FOUND`                                                                     |
| Narudžba stornirana ili otkazana; stavka stornirana (plaćena NIJE greška, V3) | 409    | `KDS_ORDER_CANCELLED` ili `KDS_ITEM_CANCELLED`                                           |
| Licenca: pravi istek, stavka poslata posle isteka                             | 402    | `{ statusCode: 402, code: 'subscription_expired', message }`                             |
| Licenca: nema je                                                              | 402    | `{ statusCode: 402, code: 'no_entitlement', message }`                                   |
| Licenca: blokirana                                                            | 423    | telo hard lock-a (6)                                                                     |
| Upis u SQLite pao                                                             | 500    | `KDS_LOCAL_WRITE_FAILED`                                                                 |

`employeeId` je samo podatak; ovlašćenje je uređaj.

### 2.7 `PATCH /api/backend/kds/items/:itemId/recall`

Recall se ne radi lokalno (#314, #325). Gateway ga prosleđuje oblaku samo kad je oblak dostupan I stavka nema
neisporučen `kds.item.bumped.offline`. Inače 409 `KDS_RECALL_NEEDS_CLOUD`, poruka "Vraćanje stavke radi kad se veza
vrati." Uslov o neisporučenom bump-u postoji zato što bi recall direktno u oblak pretekao `ready` koji još čeka u
redu, pa bi oblak dobio recall pre ready-ja. Posle uspešnog recall-a gateway prepisuje red u `local_kds_items` iz
odgovora oblaka (nova revizija stavke).

### 2.8 `GET /api/backend/kds/expo?locationId=` (faza 3)

Do faze 3 gateway ovu rutu prosleđuje oblaku kao danas (uz proveru licence iz 6). Bez interneta kds-web pokazuje keš
kao sada (`useExpoSync`).

U fazi 3 gateway ima istu rutu, sa istim pravilom izvora kao 2.2. Ogledala tabli ne mogu da posluže kao osnova:
`getBoard` vraća `ready` stavke samo 300 s, a `getExpo` računa iz ticketa koji su `ready` i duže. Zato
`/sync/kds/boards` (3.3, tačka 8) vraća i rezultat `getExpo` za lokaciju, a gateway ga čuva kao `expo` ogledalo.

Lokalni odgovor = `expo` ogledalo, izmenjeno lokalnim bump-ovima, plus narudžbe koje oblak još nema. Gateway nema
tickete, pa za lokalne narudžbe "ticket" znači skup stavki jedne narudžbe poslatih na jednu stanicu istim
`send-to-kitchen` pozivom (isti `round_id`, #325). Polja:

| Polje                                  | Narudžba iz oblaka (ogledalo)                                             | Lokalna narudžba                                                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `ExpoStation.status`                   | iz ogledala; posle lokalnog bump-a ponovo izvedeno iz statusa stavki      | izvedeno iz statusa stavki pravilima `deriveTicketStatus` i `deriveAggregateStatus` (chat 3 ih prenosi sa istim test vektorima) |
| `ExpoStation.ticketCount`              | iz ogledala, ne menja se lokalno                                          | broj različitih `round_id` na toj stanici                                                                                       |
| `ExpoStation.oldestQueuedAt`           | iz ogledala                                                               | najraniji `sent_at` na stanici                                                                                                  |
| `ExpoStation.readyAt`                  | iz ogledala; lokalni bump koji završi stanicu upisuje svoje `ready_at`    | najkasniji `ready_at` stavki kad je stanica cela `ready`, inače `null`                                                          |
| `ExpoOrder.overallState`               | ponovo izvedeno ako se promenila neka stanica                             | izvedeno; nalepnice iz `OVERALL_STATE_LABELS`                                                                                   |
| `ExpoOrder.allReady`, `allReadyAt`     | isto kao `getExpo`: `ready` ili `completed`; najkasniji `readyAt` stanica | isto                                                                                                                            |
| `orderNumber`, `tableName`, `areaName` | iz ogledala                                                               | broj po pravilu V2 (2.4), sto i zona iz `mirror` ogledala                                                                       |

`completed` se lokalno nikad ne proizvodi (ni oblak danas nema prelaz u `completed`). `cancelled` stanica znači da su
sve njene stavke stornirane. Odgovor nosi `source`, `lastSyncedAt` i `licenceLock` na korenu, kao tabla.

### 2.9 WebSocket `/ws/kds` (faza 2)

Protokol ostaje kao u `kds.gateway.ts`:

- klijent → server: `{ type: 'auth', payload: { token } }` kao prvi okvir, pa
  `{ type: 'board:subscribe', payload: { locationId, stationId } }` i `{ type: 'board:snapshot:request' }`;
- server → klijent: `{ type: 'board:sync', payload: <BoardResponse sa poljima iz 2.4> }`.

kds-web smatra vezu živom tek posle prvog okvira servera (`useWebSocket.ts`), pa lokalni WS mora odmah odgovoriti
na `board:subscribe` punim `board:sync`. U fazi 1 lokalnog soketa nema: kad oblak padne, soket umire i kds-web
prelazi na poll od 3 s, koji stiže do lokalne rute (#325).

Ko služi soket. Gateway drži jedan režim po lokaciji, `proxy` ili `local`, sa histerezom:

- `proxy` → `local` samo kad oblak stvarno ne odgovara: neuspeo poziv oblaka bez odgovora ili sa 502/503/504, ili
  pad heartbeat-a. Zaostatak u outbox-u sam po sebi NE menja režim. Svaki bump i dok net radi stoji oko 1 s u redu
  (V4), pa bi pravilo "nema zaostatka" prebacivalo režim posle svakog tapa.
- `local` → `proxy` kad je oblak dostupan bez prekida 30 s I lokacija nema neisporučenih `kds.*` događaja. Gateway
  tada zatvara lokalne sokete kodom 1012; kds-web se sam ponovo poveže (backoff 3 s do 30 s) i dobije snimak iz
  oblaka. #325 umesto zatvaranja predlaže poruku `resync` sa punom tablom (C3-7).
- Režim važi za NOVE konekcije. Već otvoren proxy soket se nikad ne zatvara zbog zaostatka; zatvara ga samo pad
  oblaka, a kds-web se tada poveže na lokalni.
- U režimu `local` gateway šalje `board:sync` posle svakog lokalnog bump-a, slanja u kuhinju sa kase i storna stavke
  na kasi, za svaku pogođenu stanicu.
- U režimu `proxy` kratak prozor u kome snimak oblaka još nema bump iz reda pokriva optimistično stanje u kds-web-u (5).

Autentikacija lokalnog soketa, bez izmene kds-web-a:

- Upgrade nosi `?ticket=` gateway tiketa (`POST /api/ws-ticket`, 30 s, jednokratan), kao danas. On dokazuje uređaj.
- kds-web pre toga traži `POST /api/backend/auth/ws-ticket`. U lokalnom režimu gateway na tu putanju sam odgovara
  lokalnim tiketom `{ ticket: 'gwl_<random>', expiresIn: 30 }`, vezanim za uređaj, jednokratnim, koji važi samo na
  lokalnom soketu. U proxy režimu ta ruta ide u oblak kao danas.
- Lokalni soket bez ispravnog `auth` okvira u roku od 5 s se zatvara kodom 1008, kao u oblaku.
- Tiket izdat u jednom režimu, a iskorišćen u drugom, se odbija (1008); kds-web ponovi pokušaj.
- Pod blokiranom licencom lokalni soket se ne otvara (1008), isto kao čitanje table (V1a).

Napomena za chat 3: `api/websocket.ts` objašnjava da `@fastify/websocket` registrovan van svog scope-a preuzima
upgrade i za proxy rute `/ws/kds`. Lokalni `/ws/kds` i proxy `/ws/kds` na istoj putanji traže jedan handler koji bira
režim po konekciji. To treba dokazati testom po uzoru na `kds-socket-through-gateway.test.ts`.

## 3. Sinhronizacija sa oblakom

### 3.1 Bez novog batch endpointa

Bump koristi postojeći transakcioni outbox i postojeći `POST /api/v1/sync/events` (#314, odeljak 1). Razlozi:

- Deduplikacija već postoji: `sync_inbox_events` ima jedinstveni `(tenant_id, event_id)`, a `event_id` je `outbox.id`,
  napravljen pri bump-u i nikad ponovo generisan.
- Redosled već postoji: `OutboxWorker` šalje red tek kad nijedan raniji neisporučen red istog agregata ne čeka
  (FIFO po `rowid`). Sa `aggregate_type = 'order'` i `aggregate_id = orderId` (kao u #325) bump stiže posle
  `order.created.offline`, `order.item_added.offline` i `order.sent_to_kitchen.offline` iste narudžbe, a dva bump-a
  iste stavke stižu redom kojim su tapnuti. Zato `localSeq` nije potreban.
- Cena agregata `order`: neisporučen KDS događaj drži kasnije događaje te narudžbe, i naplatu. Poslovni konflikti
  zato nikad ne smeju da vrate grešku: oblak na svaki odgovara 200 `ignored` (3.3), pa red ide dalje. Zadržavanje
  ostaje samo za infrastrukturni kvar (5xx), koji bi isto zadržao i naplatu da je stigla prva. Zaglavljen red
  `outbox-status.ts` već prijavljuje i operater ga može preskočiti. Ranija verzija ovog dokumenta je koristila
  poseban agregat `kds_item`; napušten je radi #314/#325 i zato što bi tada bump mogao da stigne pre narudžbe, a #314
  na nepostojeću metu odgovara trajno.
- Retry već postoji: poll 1 s, do 20 redova po krugu, backoff od 2 s do 300 s sa jitterom, beskonačno za mrežu, 5xx,
  401/403/404/408/425/429. Ostali 4xx u oblačnom omotaču idu u dead-letter posle `deadLetterAfterRejections` odbijanja.
- Autentikacija već postoji: `SyncDeviceAuthGuard`, tenant i lokacija iz uređaja.

Procena opterećenja: 2 h ispada, 300 stavki, 2 bump-a po stavci = 600 događaja. Batch endpoint ima smisla tek ako
merenje na stagingu pokaže da pražnjenje traje duže od 5 min.

### 3.2 Payload događaja `kds.item.bumped.offline`

Ime i obavezna polja su iz #314; ostala polja su dodatak ovog dizajna (C9-8).

```json
{
  "orderId": "<orderId>",
  "orderItemId": "<order item id = BoardItem.id>",
  "toStatus": "preparing | ready",
  "occurredAt": "<ISO 8601 sa Z, sat gateway-a u trenutku bump-a>",
  "baseRevision": 3,
  "fromStatus": "queued | preparing",
  "locationId": "<lokacija uređaja>",
  "terminalId": "<cloud_device_id KDS ekrana>",
  "employeeId": null,
  "dedupeKey": "<tenantId>:<deviceId>:<orderItemId>:<toStatus>:<baseRevision>"
}
```

`occurredAt` u telu je ISO sa `Z`. Outbox `created_at` je SQLite format bez zone i ne koristi se za ovo (pitanje iz
#325). `baseRevision` je revizija stavke koju je gateway video pre bump-a (`local_kds_items.local_revision`, koja prati
`cloud_revision` kad oblak javi novu). Recall nema offline događaj. `order.status_changed.offline` iz #314 ovaj dizajn
ne proizvodi: KDS ne menja status narudžbe (C9-9).

### 3.3 Šta chat 9 (cloud-api) mora da isporuči

1. Handler `kds.item.bumped.offline` u `SyncService.applyEvent`. Prolazi kroz `assertEventInDeviceLocation`
   (payload `locationId` i lokacija narudžbe moraju biti lokacija uređaja).
2. Revizija stavke: nova kolona `production_ticket_items.revision` (ceo broj, počinje od 1, +1 na svaki bump,
   recall i storno stavke), vraćena na tabli kao `BoardItem.revision`. Migracija ručno, po uzoru na
   `0017_kds_sla_alert_marker.sql`, sa unosom u `meta/_journal.json`.
3. Neispravan prelaz se ignoriše ili kompenzuje uz audit zapis. Nikad dead-letter, nikad poslovni izuzetak.
   Handler zato ne sme samo da pozove `KdsService.bumpItem`: on danas baca 400 na zatvorenu narudžbu i na prelaz
   unazad, a 400 u omotaču ide u dead-letter. Handler čita stanje u istoj transakciji i bira red iz tabele. Nazivi
   razloga prate #314.

   | Stanje u oblaku pri primeni                                           | Akcija                                                          | Odgovor        | Audit `reason`       |
   | --------------------------------------------------------------------- | --------------------------------------------------------------- | -------------- | -------------------- |
   | stavka je već u `toStatus`                                            | ništa                                                           | 200 `ignored`  | `already_applied`    |
   | stavka je dalje od cilja (prelaz bi bio unazad)                       | ništa, najdalje stanje pobeđuje                                 | 200 `ignored`  | `superseded`         |
   | narudžba ili stavka ne postoji, ili je druge lokacije u istom tenantu | ništa (FIFO po narudžbi garantuje da je narudžba već poslata)   | 200 `ignored`  | `not_found`          |
   | stavka poslata, a nije rutirana ni na jednu stanicu                   | ništa                                                           | 200 `ignored`  | `not_routed`         |
   | narudžba `voided` ili `cancelled`                                     | ništa; kuhinjski rad ostaje zabeležen                           | 200 `ignored`  | `order_cancelled`    |
   | stavka `cancelled`                                                    | ništa; kuhinjski rad ostaje zabeležen                           | 200 `ignored`  | `item_cancelled`     |
   | prelaz nije u `KDS_ITEM_TRANSITIONS` iz drugog razloga                | ništa                                                           | 200 `ignored`  | `invalid_transition` |
   | narudžba `closed` (plaćena), stavka aktivna                           | primeni (V3); status, iznos i plaćanja narudžbe se ne menjaju   | 200 `accepted` | -                    |
   | `baseRevision` manji od revizije u oblaku, prelaz i dalje napred      | primeni (lokalna kuhinja nije mogla da zna novu reviziju, #314) | 200 `accepted` | `stale_base` (info)  |
   | ostalo                                                                | primeni sa `startedAt`/`readyAt` = `occurredAt`, revizija +1    | 200 `accepted` | -                    |
   | `occurredAt` više od 60 s u budućnosti po satu oblaka                 | primeni sa `occurredAt` = sada                                  | 200 `accepted` | `clock_skew`         |

   Jedino pravo odbijanje ostaje bezbednosno: lokacija događaja ili narudžbe nije lokacija uređaja →
   `refuseEvent` 422 (`SYNC_EVENT_LOCATION_MISMATCH`), kao za sve `order.*` događaje. Neočekivana greška baze je 5xx
   i outbox je ponavlja. `expectedRevision` se nikad ne prosleđuje u `bumpRevision`.

   Šta se audit-uje (svaki `ignored` red, `stale_base` i `clock_skew`): u istoj transakciji red u
   `sync_inbox_events` (pa je ponovna isporuka `duplicate`) i red u `audit_logs` sa `actorType: 'device'`,
   `actorId` = uređaj, `action: 'kds.offline_event_ignored'` (za `stale_base`/`clock_skew`:
   `kds.offline_event_adjusted`), `resourceType: 'order_item'`, `resourceId` = orderItemId, a u `metadata`:
   `eventId`, `eventType`, `reason`, `cloudStatus` (status stavke i narudžbe), `cloudRevision`, `baseRevision`,
   `toStatus`, `occurredAt`, `dedupeKey`, `terminalId`, `employeeId`. "Kompenzacija" znači tačno ovo: zapis koji
   menadžer vidi (npr. kuhinja je skuvala stavku otkazane narudžbe). Otpis robe i zalihe se ovde ne menjaju.
   Odgovor `ignored` je novi status pored `accepted`/`duplicate`/`rejected` (C9-2); gateway ga tretira kao isporuku.

4. SLA po vremenu događaja, ne sinhronizacije:
   - `applyOrderSentToKitchenOffline` koristi `parseEventTime(dto.occurredAt)` za `sentAt`/`queuedAt` ticketa;
   - bump koristi `occurredAt` iz tela za `startedAt`/`readyAt`;
   - `elapsedSeconds`, `slaState` i statistika se računaju iz tih vremena.
5. Nikad obaveštenje za zastareo događaj. Prag `KDS_STALE_EVENT_SECONDS = 120`:
   - `notifyOrderReady` (`order:ready` kasi) se ne šalje kad je `occurredAt` bump-a stariji od praga;
   - `raiseTicketCriticalRecovered` se ne šalje za bump stariji od praga;
   - ticket napravljen iz offline događaja čiji je `sentAt` stariji od praga dobija `slaAlertLevel` marker pri
     kreiranju, pa ga `claimAndRaiseCriticalCrossings` nikad ne prijavi;
   - preskočeno obaveštenje se ne gubi bez traga: `audit_logs` red `kds.offline_notification_suppressed`.
6. V3 u oblaku (4.4): tabla i Expo ne skidaju plaćenu narudžbu, `bumpItem` i `recallItem` rade na `closed`
   narudžbi. Stornirana i otkazana ostaju zaključane.
7. V1 u oblaku (6): pod pravim istekom `PATCH /kds/items/:id/bump` radi za stavke čiji je ticket poslat pre isteka.
   Faza 2, osim ako je jeftino uz tačku 6.
8. Endpointi za ogledalo, sa `SyncDeviceAuthGuard`, lokacija iz uređaja, svaki upit filtriran po tenantu:
   - `GET /api/v1/sync/kds/mirror` → `{ fetchedAt, stations: [{ id, code, name, isActive, displayOrder, slaWarningSeconds, slaCriticalSeconds }], tables: [{ id, name, number, areaId }], areas: [{ id, name }], productRouting: [{ productId, kitchenStation }] }`;
   - `GET /api/v1/sync/kds/boards` → `{ fetchedAt, boards: { [stationId]: BoardResponse }, expo: ExpoResponse }` za
     sve aktivne stanice lokacije, istom logikom kao `getBoard` i `getExpo`, bez pokretanja SLA alarma.
9. Testovi u `sync.service.spec.ts` za svaki red tabele iz tačke 3, za tačke 4 i 5 i za audit red, plus test na
   pravom Postgresu (`test:postgres`) da ponovljen `eventId` ne primenjuje prelaz dvaput.

### 3.4 Šta chat 3 (gateway) mora da isporuči

1. Nove SQLite tabele kroz postojeći `database/migrate.ts` (sledeća verzija šeme), svaka sa `tenant_id` i `location_id`:
   - `local_kds_items` (ime i jezgro iz #325): `item_id` PK zajedno sa `tenant_id`, `location_id`, `local_order_id`,
     `station_id`, `round_id`, `status` (`queued|preparing|ready|cancelled`), `local_revision`, `cloud_revision`,
     `pending_sync`, `sent_at`, `started_at`, `ready_at`, `cancelled_at`, `cancelled_by`, `updated_at`. Red nastaje
     u istoj transakciji kao `sendToKitchen`, status `queued`, revizija 1. Stavke iz oblaka dobijaju red pri prvom
     bump-u, sa revizijom iz `BoardItem.revision`;
   - `kds_mirror` (tenant_id, location_id, kind `'mirror' | 'boards' | 'expo'`, payload JSON, fetched_at), PK (tenant_id, location_id, kind);
   - `kds_bump_log` (id, tenant_id, location_id, device_id, order_id, item_id, from_status, to_status,
     base_revision, employee_id, outbox_id, created_at, sync_result `accepted|duplicate|ignored|dead_lettered`,
     sync_reason, synced_at), UNIQUE (tenant_id, device_id, item_id, to_status, base_revision). Ovo je i "dnevnik
     neslaganja" iz #314/#325; čuva se 30 dana;
   - kolona `sent_at` u `local_order_items`, postavljena u `sendToKitchen`.
2. Puni ogledalo dok je oblak dostupan: `mirror` na startu i na 5 min, `boards` i `expo` na 10 s.
3. Rutiranje lokalnih stavki: `local_order_items.kitchen_station` ako postoji, inače `productRouting` iz ogledala,
   inače stavka nije na tabli (isto kao oblak za stavku bez stanice). Broj nerutiranih stavki ide na admin stranu.
   #325 predlaže rezervnu stanicu "sve stavke" (C3-8).
4. Rute iz 2.4 do 2.8, svaka sa proverom licence i za GET (6); lokalni WS i lokalni ws-ticket u fazi 2.
5. `OutboxWorker` posle 2xx čita telo i upisuje `status` i razlog (`accepted`/`duplicate`/`ignored`) u
   `kds_bump_log.sync_result`; za `ignored` sa `order_cancelled`/`item_cancelled`/`not_found` upisuje
   `cancelled_by = 'cloud'` u `local_kds_items`. Danas worker tretira svaki 2xx kao isporuku i ne čita telo (#325).
   "Briše iz reda" iz #314 ovde znači `processed_at`; redovi se nikad ne brišu.
6. `LocalOrderService.markStale` dead-letter-uje neisporučene `order` događaje narudžbe koju oblak javi kao završenu,
   sa razlogom `račun zatvoren u oblaku`. Za `voided`/`cancelled` to sad pokriva i `kds.item.bumped.offline` (isti
   agregat) i u istoj transakciji upisuje `cancelled_by = 'cloud'`, da kartica ostane vidljiva 10 min. Za `closed`
   (plaćeno) KDS događaji ostaju u redu i stavke ostaju na tabli (V3, 4.4).
7. Trajnost: sve gore je u SQLite (WAL) i u `snapshot-worker` kopiji. Restart ne gubi red, ključeve ni ogledalo.

### 3.5 Redosled posle oporavka

1. Heartbeat prolazi; outbox prazni redove FIFO po narudžbi: kreiranje → stavke → slanje u kuhinju → bump → naplata,
   tačno redom kojim su upisani.
2. Gateway osvežava `mirror`, `boards` i `expo`. Tabla prelazi na `source: 'cloud'` po histerezi iz 2.2; lokalni
   sloj drži neisporučene bump-ove (`pendingSync: true`).
3. Za narudžbu koja je dobila `ignored` sa razlogom koji menja tablu, gateway zove postojeći
   `GET /sync/orders/:orderId/snapshot` i prepisuje `local_kds_items` (isto kao `snapshotRequired` u #314).
4. Posle 30 s dostupnosti i bez neisporučenih `kds.*` događaja, gateway zatvara lokalne sokete (1012) i WS ide kroz
   proxy (2.9).
5. Zaglavljen red (oblak stalno vraća 500) drži svoju narudžbu. `outbox-status.ts` ga prijavljuje kao stuck i
   operater ga može preskočiti. Za to vreme tabla je tačna, jer sloj pokazuje lokalni status.

## 4. Konflikti

### 4.1 Mašina stanja

Redosled: `queued` (na tabli `sent`) < `preparing` < `ready`. `cancelled` je završno stanje i pobeđuje sve. Pravila:

| Pravilo                                                                                                 | Gde važi                    |
| ------------------------------------------------------------------------------------------------------- | --------------------------- |
| Najdalje stanje pobeđuje za bump. Bump na stanje ≤ trenutnom je no-op.                                  | gateway (2.6), oblak (3.3)  |
| Oblak pobeđuje za storno stavke i storno/otkaz narudžbe. Naplata nije otkaz (V3).                       | gateway sloj, oblak handler |
| Recall je jedini prelaz unazad, samo u oblaku, samo kad nema neisporučenog bump-a te stavke.            | gateway (2.7), oblak        |
| Stavka koja je bila `preparing` ili `ready` i onda otkazana ostaje 10 min na ekranu u `cancelledItems`. | gateway, kds-web            |
| Oblak ne menja količinu ni napomenu iz gateway događaja; KDS događaji nose samo status.                 | oblak                       |

### 4.2 Slučajevi

| Slučaj                                                                                  | Razrešenje                                                                                                   | Šta kuvar vidi                                        |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| Isti bump dvaput (dupli tap, retry posle timeout-a)                                     | stavka već u cilju → 200 `noop`, jedan outbox red                                                            | ništa novo                                            |
| Dva ekrana iste stanice, oba preko gateway-a                                            | uslovni UPDATE u SQLite; drugi dobija 200 `noop` ili 400                                                     | stavka na trenutnom statusu                           |
| Bump lokalno, a oblak je u međuvremenu dobio bump sa sesije koja ne ide preko gateway-a | najdalje stanje; oblak dalje → `ignored superseded`                                                          | posle oporavka tabla oblaka                           |
| Storno stavke na kasi (preko gateway-a) dok kuhinja kuva                                | lokalno odmah `cancelled`; oblak dobija `order.item_voided.offline`                                          | crvena traka "Stornirano" 10 min                      |
| Storno ili otkaz u back-office-u dok je net pao, kuhinja već kuva                       | sync: `ignored` + audit `item_cancelled` / `order_cancelled`; `markStale` za lokalne narudžbe                | kartica "Otkazano u oblaku" 10 min, posle oporavka    |
| Narudžba plaćena na kasi pre nego što je kuhinja završila                               | V3: ostaje na tabli dok sve stavke nisu `ready` ili otkazane; bump se primenjuje i lokalno i u oblaku        | kartica ostaje, bez zvuka "uklonjeno"                 |
| Recall dok bump te stavke čeka u redu                                                   | 409 `KDS_RECALL_NEEDS_CLOUD`                                                                                 | poruka "Vraćanje stavke radi kad se veza vrati."      |
| Količina promenjena u oblaku dok je net pao                                             | oblak pobeđuje; lokalna tabla do oporavka pokazuje staru količinu                                            | nova količina posle oporavka (bez isticanja u fazi 1) |
| Gateway pao usred bump-a                                                                | transakcija nije commit-ovana → kds-web dobio grešku i vraća status; commit-ovana → posle restarta red stoji | isto kao pre pada                                     |

### 4.3 Kako gateway saznaje za otkaz koji je napravljen u oblaku

Za lokalne narudžbe: postojeća putanja `GET /orders/open` + `markStale`, i `boards` ogledalo. Za narudžbe nastale u
oblaku: kad narudžba sa lokalnim stanjem `preparing`/`ready` nestane iz `boards`, gateway pita postojeći
`GET /sync/orders/:orderId/snapshot`. `voided`/`cancelled` → `cancelled_by = 'cloud'` i traka 10 min. `closed` ne
znači otkaz (V3): stavke ostaju na lokalnoj tabli dok ih kuhinja ne završi.

`markStale` danas tretira `closed` iz oblaka kao "završeno" i dead-letter-uje neisporučene događaje (`order-routes.ts`,
`isFinishedInCloud`). Chat 3 mora da razdvoji: plaćen račun se više ne nudi kasi, ali njegovi KDS događaji ostaju u
redu i stavke ostaju na tabli. Dead-letter KDS događaja važi samo za `voided`/`cancelled`.

### 4.4 Plaćena narudžba ostaje u kuhinji (V3)

Danas u oblaku, pročitano u kodu:

- puna naplata zatvara narudžbu: `PaymentService` poziva `closeOrderIfFullyPaid`, status postaje `closed`;
- `getBoard` i `getExpo` uzimaju samo narudžbe sa statusom iz `BOARD_ORDER_STATUSES = ['sent','in_progress']`, pa
  plaćena narudžba odmah nestaje sa table i sa Expo-a, i kad stavke još nisu skuvane;
- `bumpItem` i `recallItem` bacaju 400 za `closed`/`voided`/`cancelled`, pa kuvar ne može ni da je završi.

To je suprotno odluci V3. Predlog izmene za chat 9:

1. Tablu i Expo određuje stanje ticket stavki, ne status narudžbe. Narudžba je vidljiva ako ima ticket stavku u
   `queued`/`preparing` ili `ready` u prozoru od 300 s, i status narudžbe NIJE `voided`/`cancelled`. `closed`,
   `ready`, `served` je ne skidaju.
2. Granica, da se ne vrate stare narudžbe: ticket `sentAt` u poslednjih 12 h (isto koliko kds-web čuva keš). Bez
   granice bi se na tablu vratila svaka ranije plaćena narudžba čije stavke nikad nisu bump-ovane (rizik 6).
3. `bumpItem`/`recallItem` dozvoljavaju `closed`; i dalje odbijaju `voided`/`cancelled`.
4. Bump na plaćenoj narudžbi ne menja `orders.status`, iznose ni plaćanja. Menja ticket stavku, `order_items.status`,
   istoriju i `orders.revision` (kao danas). Chat 9 proverava da `recordItemTransition` i `bumpRevision` ne diraju
   zatvoren račun na drugi način (C9-7).
5. Gateway primenjuje isto pravilo na lokalnu tablu (2.4), a sync handler primenjuje bump na `closed` (3.3). #314 i
   #325 danas za `closed` predviđaju odbijanje i skidanje sa table; to se menja (odeljak 11).

Test koji dokazuje V3, po slojevima:

- Oblak (jest + `test:postgres`):
  1. narudžba sa dve stavke poslatim u kuhinju, puna naplata → status `closed`;
  2. `getBoard` i `getExpo` i dalje vraćaju narudžbu sa obe stavke;
  3. bump obe na `ready` uspeva; `orders.status` ostaje `closed`, zbir plaćanja i `totalMinor` nepromenjeni;
  4. posle 300 s (lažni sat) narudžba nestaje sa table;
  5. storno narudžbe umesto naplate → nestaje odmah, bump vraća 400;
  6. plaćena narudžba starija od 12 h sa `queued` stavkom se ne vraća;
  7. mutacija: vratiti stari filter `BOARD_ORDER_STATUSES` → koraci 2 i 3 padaju.
- Sync: `kds.item.bumped.offline` na `closed` narudžbi → `accepted`, prelaz primenjen.
- Gateway (vitest, SQLite): lokalna narudžba sa `closed_at` i stavkama u `queued` ostaje na lokalnoj tabli; bump
  prolazi; `markStale` sa `closed` iz oblaka ne dead-letter-uje KDS događaje.
- kds-web (vitest e2e po uzoru na `gatewayCloudOutage.e2e.test.tsx`): tabla sa narudžbom, pa ista tabla sa
  `status: 'closed'` → kartica ostaje, nema `kds:board-changed` sa `removedCount > 0` (nema zvuka), bump radi.
- Staging (faza 4): kasa naplati pre nego što kuhinja završi, sa netom i bez neta → kartica ostaje do `ready`.

## 5. Šta se menja u kds-web-u (chat 13, opis bez koda)

- `types/kds.ts`: opciona polja iz 2.4 (`source`, `lastSyncedAt`, `pendingSyncCount`, `licenceLock`, `localOnly`,
  `orderNumberPending`, `cancelledItems`, `pendingSync`, `revision`) i tip `CancelledBoardItem`. `BumpRequest` ostaje
  isti; `clientSeq` iz ranije verzije je uklonjen.
- `api/endpoints.ts`: bez promene putanja.
- `stores/kdsStore.ts`, optimistično stanje sa lokalnim redom (V4). `bumpItem` već danas radi ovo: odmah postavi novi
  status, upiše `pendingBumps[itemId] = { to, from }` i `bumpingIds` (blokira dupli tap), pa pošalje PATCH. Novo
  ponašanje po odgovoru gateway-a:

  | Odgovor                                      | Šta store radi                                                                                                     |
  | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
  | 202 (u redu je)                              | zadrži novi status; upiše `queuedBumps[itemId] = { to, at }`; skine `bumpingIds`                                   |
  | 200 `noop`                                   | postavi status iz odgovora (može biti dalje od cilja, drugi ekran); bez `queuedBumps`                              |
  | 400, 404, 409                                | vrati na `pendingBumps[itemId].from` (poslednji status koji je server javio, kao danas); poruka po kodu            |
  | 402, 423                                     | vrati status; postavi lock (402 `subscription_expired`/`no_entitlement`; 423 blokirana licenca, vidi ispod)        |
  | 500 `KDS_LOCAL_WRITE_FAILED`, mreža, timeout | vrati status. kds-web nema svoj red: ako gateway nije potvrdio upis, bump nije zapamćen nigde i kuvar tapne ponovo |

  Posle 202 rollback-a više nema. Ako oblak kasnije događaj ignoriše (`superseded`, `order_cancelled`...), ekran se
  izravna sa sledećom tablom: `queuedBumps` drži lokalni cilj dok tabla ne pokaže isti ili dalji status, dok stavka
  ne nestane, dok ne pređe u `cancelledItems` ili najviše 10 min. To pokriva i prozor od 1 do 2 s u kome snimak oblaka
  (WS u proxy režimu) još nema bump iz reda.

- Licenca u store-u: danas svaki uspešan bump briše `licenceLocked` ("oblak je prihvatio upis"). 202 iz lokalnog reda
  to ne dokazuje. Novo pravilo: kad odgovor ili tabla imaju polje `licenceLock`, store postavlja `licenceLocked` na tu
  vrednost; kad polja nema (direktan oblak, stari gateway), ponašanje ostaje kao danas.
- `utils/licenceLock.ts` i obrada 423: gateway pod blokiranom licencom vraća 423 sa telom hard lock-a
  (`reasonCode` `ENTITLEMENT_SUSPENDED`, `INSTALLATION_REVOKED`, `CLOCK_TAMPER_SUSPECTED`). kds-web ga prepoznaje po
  statusu i `reasonCode`, prikazuje "Licenca je blokirana (suspendovana ili opozvana). Sve je zaključano. Obratite se
  podršci." i NE prikazuje tablu ni keš (`restoreCachedBoard` se ne zove, keš table se briše) (V1a). Za
  `'expired'` tekst dobija rečenicu "Postojeće narudžbe možete završiti." (V1). Dugmad za bump danas ne zavise od
  locka (`Station.tsx` koristi `licenceLocked` samo za baner i prazan ekran), pa tu nema izmene.
- Tekstovi za `KDS_ORDER_CANCELLED`, `KDS_ITEM_CANCELLED`, `KDS_RECALL_NEEDS_CLOUD`, `KDS_LOCAL_WRITE_FAILED`.
- V2: kartica sa `orderNumberPending` prikazuje `L-12 · čeka oblak`. React ključ kartice ostaje `orderId`, pa zamena
  broja menja tekst u istom redu. `sortOrders` ne gleda broj.
- V3: `setBoard` već broji uklonjene narudžbe po `orderId`; plaćena narudžba ostaje u odgovoru, pa nema zvuka
  "uklonjeno". Izmena koda nije potrebna, samo test (4.4).
- `hooks/useBoardSync.ts`: `source: 'local'` je živa tabla. Ne postavlja grešku, ne pali alarm prekida veze, poll
  ostaje na `autoRefreshInterval` dok WS radi. Opšti tekst "Nije moguće učitati narudžbe" postaje
  `cloudFailureMessage`, kao na Expo-u (sitnica iz nalaza o ispadu).
- `hooks/useExpoSync.ts`: čita `source` i `lastSyncedAt` (faza 3).
- `utils/boardCache.ts`: bez promene. Lokalna tabla se čuva kao i oblačna; `cachedAt` i dalje znači samo "snimak sa
  ovog ekrana".
- UI:
  - čip u zaglavlju: `Povezano` / `Lokalno (bez interneta)` / `Bez veze`;
  - baner na `source: 'local'`: "Radimo bez interneta. Narudžbe sa kase stižu, bump se čuva na gateway-u i šalje
    kad se veza vrati. Poslednje usklađivanje HH:MM.";
  - stavka sa `pendingSync`: mala ikona sata;
  - narudžba sa `localOnly`: oznaka "Lokalno";
  - `cancelledItems`: precrtana stavka i crvena traka "Stornirano" / "Otkazano u oblaku".
- Ne menja se: `useWebSocket.ts`, `utils/wsAuth.ts`, `utils/sessionAuth.ts`, `utils/deviceRejected.ts`.

## 6. Licenca

- Postoje dva nezavisna locka. Hard lock gateway-a (`components/hard-lock.ts`) gateway računa sam, i bez interneta,
  iz licence instalacije. `LicenceGuard` oblaka vraća 402 na svaku rutu osim `GET /licence/status` i ruta sa
  `@SkipAuth()`; gateway za njega zna samo iz poslednjeg odgovora oblaka (2.2). Važi stroži od dva.
- Politika (V1, V1a). Samo pravi istek dozvoljava čitanje i završavanje:

  | Izvor               | Razlog (`reasonCode` iz `hard-lock.ts`)                                                        | Čitanje table, stanica, expo, WS | Bump                                                                   |
  | ------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------- | ---------------------------------------------------------------------- |
  | hard lock gateway-a | `ENTITLEMENT_EXPIRED`                                                                          | da, `licenceLock: 'expired'`     | da, za stavke poslate pre `lockedAt`; inače 402 `subscription_expired` |
  | hard lock gateway-a | `ENTITLEMENT_MISSING`, `ENTITLEMENT_MISSING_OFFLINE`                                           | ne, 402 `no_entitlement`         | ne, 402 `no_entitlement`                                               |
  | hard lock gateway-a | `ENTITLEMENT_SUSPENDED`, `INSTALLATION_REVOKED`, `CLOCK_TAMPER_SUSPECTED`, svaka nova vrednost | ne, 423 (telo hard lock-a)       | ne, 423                                                                |
  | zapamćen 402 oblaka | `subscription_expired`                                                                         | da, lokalna tabla (2.2, korak 5) | da, za stavke koje su bile na tabli pre prvog 402; inače 402           |
  | zapamćen 402 oblaka | `no_entitlement`                                                                               | ne, 402 prosleđen                | ne, 402                                                                |

  Ovo je isto mapiranje kao u #325, odeljak 7. Oblak danas ima samo `subscription_expired` i `no_entitlement` i ne
  razlikuje suspendovanu ili otkazanu licencu od isteka (C9-5).

- "Poslato pre `lockedAt`": `lockedAt` je donja granica početka locka (ugovor u `HardLockState`). Stavka se računa
  kao poslata pre locka samo kad je `sent_at + 1 s < lockedAt`; bez `lockedAt` bump je odbijen. Za stavke iz oblaka
  važi `sentAt` iz ogledala. Nove narudžbe ionako ne nastaju pod hard lock-om (`POST /orders` nije na listi).
- `/sync/events` je `@SkipAuth()`, pa ga `LicenceGuard` preskače. Bump dozvoljen po ovoj tabeli stiže u oblak i posle
  isteka. Za blokiranu licencu #314 predviđa odgovor `licence` i zadržavanje događaja u redu (C9-10).
- Oblak treba da sledi isto pravilo za `PATCH /kds/items/:id/bump` (3.3, tačka 7).

### 6.1 Zahtev za chat 5 (hard lock, posle #278)

Hard lock danas propušta svaki `GET`/`HEAD`/`OPTIONS` pre bilo kakve provere (`hardLockMiddleware`), a svaki
ne-GET van liste dobija 423. Za V1 i V1a treba:

1. Blokirana licenca (`ENTITLEMENT_SUSPENDED`, `INSTALLATION_REVOKED`, `CLOCK_TAMPER_SUSPECTED`, nepoznat razlog):
   odbij i `GET` na `/api/backend/*`, `/ws/kds` i lokalnim KDS rutama, 423 sa istim telom kao danas. Ostaju otvoreni:
   `EXEMPT_ROUTES` (health, pairing adopt i requests, hard-lock refresh, cloud-link), `GET /api/backend/licence/status`
   i statički fajlovi aplikacija (da ekran može da prikaže poruku).
2. Pravi istek (`ENTITLEMENT_EXPIRED`): dodaj u `ALLOWLISTED_ROUTES` red
   `{ method: 'PATCH', path: /^\/api\/backend\/kds\/items\/[^/]+\/bump$/, action: 'finish_kitchen_item' }` i akciju
   `finish_kitchen_item` u podrazumevanu listu. Odgovor na pitanje iz #325: unosi u `ALLOWLISTED_ROUTES` su već
   regularni izrazi (npr. `/^\/orders\/[^/]+\/payments$/`), pa šablon sa id-jem radi. Proveru "poslato pre
   `lockedAt`" radi lokalna ruta (chat 3), jer hard lock ne čita telo.
3. Pod istekom odgovor za KDS rute je 402 `subscription_expired`, ne 423 (#325 predlaže isto), jer kds-web čita 402.

Do izmene hard lock-a lokalne KDS rute same proveravaju licencu i za GET (2.1). Da li `onRequest` hook hard lock-a
uopšte vidi rute u scope-u proxy-ja je pitanje iz #325; po pravilima Fastify-ja hook sa korena važi i za podscope,
ali to nije provereno pokretanjem (C3-3).

## 7. Bezbednost, tenant izolacija, novac

- Svaki SQLite upit u novim tabelama filtrira po `tenant_id` i `location_id` uređaja. Strani id daje 404, isto kao
  nepostojeći, da ruta ne bi otkrivala postojanje (obrazac `LocalOrderService.getById(id, { tenantId })`).
- Stanica iz query-ja je selektor: mora postojati u ogledalu lokacije uređaja.
- Ključ idempotentnosti sadrži `tenantId` i `deviceId`, pa jedan uređaj ne može da "ponovi" tuđi bump.
- Gateway ne dobija nove tajne. Ogledalo sadrži stanice, stolove, zone i rutiranje proizvoda, bez cena, zaposlenih,
  PIN-ova i tokena. Lokalni ws-tiket `gwl_` se drži samo u memoriji, 30 s, i ne prolazi do oblaka.
- Akter u oblaku je uređaj (`authenticatedDeviceId`). `employeeId` iz tela je zabeležen kao tvrdnja, nije ovlašćenje.
- KDS ne dira novac. Događaji `kds.*` ne nose iznose, ne menjaju `local_payments`, ne zatvaraju narudžbu i ne
  pokreću fiskalizaciju. Dele agregat `order` sa naplatom, pa oblak na svaki poslovni konflikt odgovara 200 (3.1, 3.3)
  da KDS nikad ne zadrži sinhronizaciju novca. `BoardItemModifier.priceDeltaMinor` se kopira radi prikaza i ne računa se.
- Pod blokiranom licencom gateway ne vraća ni čitanje (V1a), a kds-web briše keš table (5).
- Logovi gateway-a ne sadrže kredencijal uređaja ni tiket (isto pravilo kao `OutboxWorker`).

## 8. Faze i testovi

| Faza | Ko          | Isporuka                                                                                                                                                                                                                        | Zavisi od  |
| ---- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| 0    | svi         | usklađivanje sa #314 i #325 (odeljak 11), zamrzavanje polja, kodova i payload-a                                                                                                                                                 | -          |
| 1    | chat 9      | revizija stavke + migracija; V3 u oblaku (4.4) sa testom; handler `kds.item.bumped.offline` po tabeli 3.3 (200 `ignored` + audit); vremena iz `occurredAt`; prag zastarelih obaveštenja; `/sync/kds/mirror`, `/sync/kds/boards` | 0          |
| 1    | chat 13     | opciona polja, optimistično stanje sa `queuedBumps` i pravilima rollback-a (5), 423 blokirane licence bez table, V2 oznaka broja, V3 test, UI oznake; radi i sa starim gateway-om                                               | 0          |
| 1    | chat 5      | zahtev 6.1: GET pod blokiranom licencom, bump pod istekom (posle #278)                                                                                                                                                          | 0          |
| 2    | chat 3      | `local_kds_items`, `kds_mirror`, `kds_bump_log`; lokalni sloj; rute 2.4 do 2.8 sa proverom licence; outbox događaj; čitanje tela odgovora; V3 u `markStale`; V2 zamena broja                                                    | 1 (chat 9) |
| 2    | chat 3      | lokalni `/ws/kds` i lokalni ws-ticket, prebacivanje režima                                                                                                                                                                      | 2          |
| 2    | chat 9      | V1 u oblaku: bump pod pravim istekom za stavke poslate pre isteka (ranije ako je jeftino)                                                                                                                                       | 1          |
| 3    | chat 3 + 13 | Expo lokalno, `cancelledItems` za otkaze iz oblaka                                                                                                                                                                              | 2          |
| 4    | chat 13     | vežba ispada na NAS stagingu sa pravim gateway-om i kasom                                                                                                                                                                       | 3          |

Testovi koje svaka strana isporučuje:

- Chat 3 (vitest, better-sqlite3 na fajlu):
  - lokalna tabla iz ogledala i lokalnih narudžbi;
  - sloj preko odgovora oblaka;
  - bump: jedan outbox red; retry posle uspeha daje 200 `noop` bez novog reda; ključ sa `baseRevision`;
  - dva ekrana, jedan uslovni UPDATE pobeđuje (mutacija: ukloniti uslov `status`/`local_revision` → test pada);
  - izolacija: obrisati `tenant_id` filter i dokazati da test pada; isto za `location_id`;
  - restart: zatvoriti i otvoriti isti DB fajl, red i ključevi ostaju;
  - licenca po tabeli iz 6: `ENTITLEMENT_EXPIRED` + stavka pre `lockedAt` → 202, posle → 402; `ENTITLEMENT_SUSPENDED`
    → 423 i za `GET` table; `ENTITLEMENT_MISSING` → 402 i za `GET`; bez `lockedAt` → 402;
  - recall: sa neisporučenim bump-om → 409 `KDS_RECALL_NEEDS_CLOUD`; bez njega → prosleđen oblaku;
  - odgovor `ignored` sa `order_cancelled` → `kds_bump_log.sync_result = 'ignored'`, stavka u `cancelledItems`;
  - V2: kad `boards` ogledalo donese oblačni broj, `orderNumber` se menja, `orderNumberPending` pada, redosled isti;
  - V3: testovi iz 4.4;
  - statička ruta pobeđuje proxy wildcard;
  - histereza izvora table i (faza 2) WS režima;
  - zapamćen 402 oblaka: `subscription_expired` → tabla 200 sa `licenceLock`, bump stavke sa table pre prvog 402
    prolazi; `no_entitlement` → 402 prosleđen.

  Lažni oblak je HTTP server u testu koji se gasi i pali, po uzoru na `chaos-outbox-redelivery.test.ts`.

- Chat 9 (jest): svaki red tabele iz 3.3 kao poseban test, sa proverom audit reda i statusa `ignored`; nijedan
  poslovni konflikt ne vraća 4xx; ticket iz offline događaja ima `sentAt` = `occurredAt`; nema `order:ready` ni SLA
  alarma za događaj stariji od 120 s, a postoji `kds.offline_notification_suppressed`; revizija stavke raste na bump,
  recall i storno; filter lokacije uklonjen → test pada; V3 testovi iz 4.4; Postgres tier za ponovljeni `eventId`.
- Chat 13 (vitest): `kdsStore` po tabeli iz 5 (202 zadrži, `noop` postavi, 4xx/5xx/mreža vrate na `from`,
  `queuedBumps` drži status pod starijim snimkom i pušta ga kad tabla stigne ili pređe cilj); `licenceLock` iz
  odgovora; 423 blokirane licence briše tablu i keš; e2e po uzoru na `gatewayCloudOutage.e2e.test.tsx` sa lažnim
  axios adapterom koji vraća `source: 'local'`; V2: `L-12 · čeka oblak` pa oblačni broj u istom DOM čvoru; V3 test iz 4.4.
- Chat 5: blokirana licenca odbija `GET /api/backend/kds/board` (423); `ENTITLEMENT_EXPIRED` pušta
  `PATCH /api/backend/kds/items/<id>/bump`, a drugi PATCH ostaje zaključan; exempt rute rade pod oba locka.
- E2E bez živog oblaka: gateway sa `CLOUD_API_URL` na lažni oblak koji beleži `/sync/events`. Scenario:
  1. oblak gore, kasa šalje narudžbu, KDS je vidi;
  2. oblak dole, kasa šalje novu narudžbu, KDS je vidi za manje od 2 s sa oznakom "Lokalno";
  3. bump `preparing`, pa `ready`; ekran pokazuje novo stanje odmah;
  4. restart gateway-a, stavka ostaje `ready`;
  5. oblak gore; lažni oblak primi `order.created.offline`, `order.item_added.offline`,
     `order.sent_to_kitchen.offline`, pa dva `kds.item.bumped.offline`, tim redom, svaki `eventId` tačno jednom;
  6. WS prelazi na proxy tek posle 30 s dostupnosti i praznog KDS reda (faza 2);
  7. kasa naplati narudžbu pre nego što kuhinja završi (sa netom i bez neta): kartica ostaje do `ready` (V3);
  8. lažni oblak vrati `ignored` sa `order_cancelled`: gateway upiše `sync_result`, ništa u dead-letter-u, naplata
     iste narudžbe posle toga prolazi.

## 9. Rizici

| Rizik                                                                                              | Verovatnoća               | Uticaj                                                                      | Rešenje u dizajnu                                                                                                                                          |
| -------------------------------------------------------------------------------------------------- | ------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Neispravan prelaz posle sinhronizacije (unazad, otkazana narudžba ili stavka, nepostojeća meta)    | visoka                    | srednji: oblak ne zna stanje kuhinje, dead-letter lista puna, naplata stoji | handler ignoriše ili kompenzuje uz audit `kds.offline_event_ignored`, odgovor 200 `ignored`, nikad dead-letter ni poslovni izuzetak (3.3, tačka 3)         |
| Lažni SLA alarmi i zakasneli `order:ready` posle sinhronizacije                                    | visoka                    | srednji: vlasnik i kasa dobijaju obaveštenja za hranu koja je odavno izneta | vremena iz `occurredAt`; nikad `order:ready`, SLA alarm ni "recovered" za događaj stariji od 120 s; marker pri kreiranju ticketa; audit (3.3, tačke 4 i 5) |
| Stavka bez rute (ogledalo zastarelo, proizvod bez `kitchenStation`) se ne pojavi na lokalnoj tabli | srednja                   | visok: kuhinja ne skuva                                                     | ogledalo na 5 min, brojač nerutiranih na admin strani; rezervna stanica iz #325 kao opcija (C3-8)                                                          |
| Kartica skače: oblačni broj zameni `L-12`, ili snimak oblaka stigne pre isporuke bump-a            | srednja                   | nizak: zabuna, kuvar tapne ponovo                                           | ključ i redosled po `orderId` i vremenu slanja iz `occurredAt` (V2); optimistično stanje sa `queuedBumps`; histereza izvora                                |
| Curenje između tenanta ili lokacija kroz nove SQLite upite                                         | niska                     | visok                                                                       | filter u svakom upitu, test sa obrisanim filterom, `tenant-isolation-reviewer` pre merge-a                                                                 |
| Novi filter table u oblaku (V3) vrati stare plaćene narudžbe čije stavke nikad nisu bump-ovane     | visoka bez granice        | srednji: tabla puna starih kartica                                          | granica `sentAt` 12 h, test "stara plaćena narudžba se ne vraća" (4.4)                                                                                     |
| KDS događaj u agregatu `order` zadrži naplatu iste narudžbe (stalni 5xx u novom handleru)          | niska                     | visok: novac kasni u oblaku                                                 | svi poslovni ishodi su 200; testovi po redu tabele 3.3; stuck izveštaj i preskakanje u `outbox-status.ts`                                                  |
| Licenca: blokirana licenca i dalje čita (hard lock pušta GET), ili pravi istek zaključa kuvanje    | srednja do izmene chata 5 | srednji                                                                     | lokalne KDS rute same proveravaju licencu i za GET; zahtev 6.1 za chat 5; kds-web briše keš na 423; test po razlogu                                        |

## 10. Otvorena pitanja

V1 do V4 i V1a su zatvoreni odlukom vlasnika (odeljak 0). Ostaju pitanja koja orkestrator prosleđuje.

Za chat 3:

- C3-1: Da li statička Fastify ruta za `/api/backend/kds/board` pobeđuje `@fastify/http-proxy` wildcard u istoj
  instanci? #325 kaže da (pročitano, nije pokrenuto).
- C3-2: Može li jedan handler na `/ws/kds` po konekciji da bira proxy ili lokalni soket, s obzirom na upozorenje o
  `@fastify/websocket` u `api/websocket.ts`?
- C3-3: Da li `onRequest` hook hard lock-a vidi rute u scope-u proxy-ja (pitanje iz #325)? Dok se ne dokaže testom,
  lokalne rute same proveravaju licencu.
- C3-4: Čitanje tela 2xx u `OutboxWorker`-u (`ignored` + razlog) bez menjanja ponašanja za postojeće `order.*` događaje.
- C3-5: Razdvajanje `closed` od `voided`/`cancelled` u `markStale` i `GET /orders/open` (4.3): da li menja nešto za
  kasu osim KDS događaja?
- C3-6: Odgovor na zastareo `expectedRevision` iz tela (razlika prema #325, odeljak 11).
- C3-7: Promena izvora na otvorenom soketu: zatvaranje sa 1012 (ovaj dizajn) ili poruka `resync` (#325)? `resync` traži
  izmenu kds-web-a, 1012 ne traži.
- C3-8: Rezervna stanica "sve stavke" za nerutirane stavke (#325) ili samo brojač na admin strani (ovaj dizajn)?

Za chat 9:

- C9-1: Da li `/sync/kds/boards` na 10 s po lokaciji opterećuje bazu više od današnjeg poll-a ekrana (2 do 3 s po
  ekranu kroz proxy)?
- C9-2: Status `ignored`: proširenje `SyncIngestResult`, ili `accepted` sa razlogom kao u #314
  (`already_applied`/`superseded`)? Gateway treba samo 2xx, status i razlog.
- C9-3: Recall iz oblaka ne proverava prozor od 300 s ni danas (prozor postoji samo u prikazu `readyItems`). Ostaje li tako?
- C9-4: Da li i oblačni `getBoard` treba da vraća `cancelledItems`, da trag storna postoji i kad net radi?
- C9-5: Da li `tenant_licence_state` razlikuje suspendovanu ili otkazanu licencu od isteka? `LicenceGuard` danas šalje
  samo `subscription_expired` i `no_entitlement`, pa V1/V1a u oblaku ne mogu da razlikuju "pravi istek".
- C9-6: Za V1 u oblaku treba trenutak isteka, da se uporedi sa `sentAt` ticketa. Da li ga `tenant_licence_state` čuva?
- C9-7: Da li `recordItemTransition` ili `bumpRevision` menjaju još nešto na `closed` narudžbi (status, zatvaranje
  smene, fiskalni tok)? V3 traži da bump plaćene narudžbe ne dira novac ni račun.
- C9-8: Dodatna polja u telu (`fromStatus`, `locationId`, `terminalId`, `employeeId`, `dedupeKey`) uz polja iz #314.
- C9-9: Ko proizvodi `order.status_changed.offline` iz #314? Ovaj dizajn ga ne proizvodi, jer KDS ne menja status narudžbe.
- C9-10: Blokirana licenca: #314 vraća `rejected`/`licence` i gateway drži događaj u redu. U agregatu `order` to drži
  i naplatu te narudžbe. Predlog: 200 `ignored` sa `licence` + audit, bez zadržavanja.

## 11. Usklađivanje sa #314 i #325

Preuzeto u ovaj dizajn: putanje ruta; ime događaja `kds.item.bumped.offline` i polja `orderId`, `orderItemId`,
`toStatus`, `occurredAt`, `baseRevision`; `eventId` = outbox id napravljen pri bump-u; agregat `order` sa FIFO
redosledom bez `localSeq`; ime tabele `local_kds_items` i njeno jezgro; recall samo u oblaku; preskok
`queued → ready`; dnevnik neslaganja 30 dana; histereza izvora table; mapiranje licence na 402/423.

Razlike koje ostaju (orkestrator odlučuje ili prosleđuje):

| Tema                                  | #314 / #325                                                               | Ovaj dizajn                                                          | Pitanje                       |
| ------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------- |
| Plaćena (`closed`) narudžba           | #314: `rejected order_closed`; #325: stavka napušta tablu sa obaveštenjem | V3: bump se primenjuje, narudžba ostaje na tabli                     | V3 (vlasnik je odlučio), C9-7 |
| Ishod poslovnog konflikta             | #314: `accepted` sa razlogom ili trajan `rejected`                        | 200 `ignored` sa razlogom + audit (odluka za #314)                   | C9-2                          |
| `baseRevision`                        | #314: revizija narudžbe; #325: otvoreno                                   | revizija stavke (odluka); kolona ne postoji, dodaje je chat 9        | -                             |
| Bump kad oblak radi                   | #325: proxy u oblak, lokalno samo u ispadu                                | uvek lokalni red (V4)                                                | -                             |
| `occurredAt` u budućnosti             | #314: odbij preko 5 min                                                   | primeni sa "sada" + audit `clock_skew` preko 60 s                    | C9-2                          |
| Zastareo `expectedRevision` sa ekrana | #325: vrati trenutno stanje (409-stil)                                    | ne koristi se; revizija se čita u transakciji                        | C3-6                          |
| Promena izvora na soketu              | #325: poruka `resync`                                                     | zatvaranje 1012                                                      | C3-7                          |
| Nerutirana stavka                     | #325: rezervna stanica "sve stavke"                                       | nije na tabli, brojač na admin strani                                | C3-8                          |
| `order.status_changed.offline`        | #314: postoji                                                             | ne proizvodi se                                                      | C9-9                          |
| Blokirana licenca u sync-u            | #314: `rejected licence`, drži u redu                                     | 200 `ignored licence` + audit                                        | C9-10                         |
| Posle oporavka                        | #314: `serverNow`, `snapshotRequired` u odgovoru                          | snapshot po narudžbi sa `ignored` ishodom; `boards` ogledalo na 10 s | C9-2                          |
| Ogledalo stanica, stolova, rutiranja  | #325: keš poslednjeg `GET /kds/board` i `GET /kds/stations` (pitanje)     | novi `/sync/kds/mirror` i `/sync/kds/boards`                         | C9-1                          |
