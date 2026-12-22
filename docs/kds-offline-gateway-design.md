# KDS bez interneta: lokalna tabla i red na site-gateway-u

Datum: 2026-12-22. Status: predlog za pregled (chat 3 gateway, chat 9 cloud-api, chat 13 kds-web), sa odlukama
vlasnika V1 do V3 (odeljak 0). Ovaj dokument ne menja kod. Tvrdnje o postojećem kodu su pročitane u `master`
(157a45ea, zatim spojen u ovu granu kao 38ed7fb6). Ništa nije pokrenuto; ponašanje je zaključeno iz koda.

## 0. Odluke vlasnika (2026-12-22, preko orkestratora)

| Odluka              | Sadržaj                                                                                                                                                                                                                                                                | Gde je u dizajnu |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| V1 licenca          | "Da, samo čitanje radi." Posle PRAVOG isteka licence kuhinja i kasa vide i završavaju postojeće narudžbe; bump stavki poslatih pre isteka je dozvoljen. Nove narudžbe i izmene na kasi ostaju zaključane. Suspendovana, opozvana ili otkazana licenca: sve zaključano. | 6, 2.6, 3.3      |
| V2 broj narudžbe    | Kuhinja vidi oblačni broj kad ga gateway zna. Do tada `L-12 · čeka oblak`. Kad oblačni broj stigne, menja se u istom redu, bez pomeranja kartice.                                                                                                                      | 2.4, 5           |
| V3 plaćena narudžba | Plaćena narudžba ne nestaje sa table dok sve njene stavke nisu spremne ili otkazane. Plaćena stavka ne sme nestati iz kuhinje, a naplata ne sme zadržati kuvanje. Danas oblak radi suprotno (4.4).                                                                     | 2.4, 3.3, 4.4, 8 |

## 1. Kontekst, ciljevi, neciljevi

### Kako je danas

Nalaz `docs/kds-gateway-cloud-outage.md` (sada u masteru):
`apps/site-gateway/src/api/cloud-proxy.ts` je čist reverse proxy. `/api/backend/*` ide na `/api/v1/*` oblaka,
`/ws/kds` ide na `/ws/kds` oblaka. Gateway nema svoju KDS tablu, keš ni red za bump. Kad oblak ne odgovara, tabla
ostaje na ekranu (keš u localStorage, 12 h), ali nova narudžba ne stiže, a bump pada i vraća stavku na stari status.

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
- Ništa ne prenosi KDS stanje iz oblaka na gateway (QR narudžbe, storno iz back-office-a, bump sa sesije koja ne
  ide preko gateway-a). Postoji samo `GET /sync/orders/:orderId/snapshot` za jednu narudžbu (`sync.controller.ts`).
- `local_order_items` nema `sent_at`. Status `sent` se upisuje sa `updated_at`, koji se kasnije menja i stornom.
- `order.sent_to_kitchen.offline` se u oblaku primenjuje sa vremenom sinhronizacije: `applyOrderSentToKitchenOffline`
  ne prosleđuje `occurredAt`, pa ticket dobija `sentAt` = trenutak sinhronizacije.

### Ciljevi

1. Kuhinja vidi narudžbu sa kase u roku od 2 s i kad gateway nema internet.
2. Bump i recall rade bez interneta, preživljavaju restart gateway-a i stižu u oblak tačno jednom.
3. kds-web ostaje na istim URL-ovima i istom obliku odgovora. Nova polja su opciona; stari kds-web radi sa novim
   gateway-om, novi kds-web radi sa starim gateway-om.
4. Kuhinja nikad ne izgubi stavku koju kuva bez vidljivog traga na ekranu.
5. Jedan put za bump, svaki dan. Put koji se koristi samo u ispadu niko ne testira dok ne zatreba.

### Neciljevi (faza 1)

- QR narudžbe gostiju bez interneta. `guest-web` živi u oblaku.
- Provera PIN-a menadžera bez interneta (`ManagerPinDialog` u `Header.tsx` zove `/employees/verify-manager-pin`,
  poruka `PIN_CLOUD_UNREACHABLE_MESSAGE` već postoji).
- SLA obaveštenja vlasniku (`kds.ticket_critical`) dok je net pao. Lokalna tabla boji kartice, ali ne šalje alarm.
- Obaveštenje kasi "narudžba spremna" (`order:ready`) dok je net pao. Posle oporavka se šalje samo ako je bump mlađi od 120 s (3.3, tačka 5).
- Novac, fiskalizacija, cene. KDS ništa od toga ne računa ni ne menja.
- Više gateway-a na istoj lokaciji.

## 2. Kontrakt koji kds-web očekuje od gateway-a

### 2.1 Opšta pravila

- Putanje su iste kao danas: kds-web zove `PROXIED_API_BASE` = `/api/backend` (`api/client.ts`) i
  `/ws/kds` (`proxiedWsUrl()`). Gateway registruje svoje rute za ove tačne putanje pre proxy-ja. Ostatak
  `/api/backend/*` ide kroz proxy kao danas. Chat 3 mora testom da dokaže da statička ruta pobeđuje
  `/api/backend/*` wildcard iz `@fastify/http-proxy`.
- Autentikacija: `X-Device-ID` + `X-Device-Credential` kao danas (`core/device-auth.ts`). Tenant i lokacija
  dolaze isključivo iz uređaja. `locationId` iz query-ja je selektor; ako se ne poklapa sa lokacijom uređaja,
  gateway ga zamenjuje lokacijom uređaja, isto kao `KdsController.locationOf`. Bump i recall traže
  `deviceType = 'kds'`; drugi tip dobija 403 `KDS_DEVICE_REQUIRED`.
- Postojeći odgovori za mrtav ili nepovezan uređaj ostaju bajt-za-bajt isti (`DEVICE_UNAUTHORIZED` 401,
  `TERMINAL_NOT_LINKED` 503, `TERMINAL_PENDING` 503), jer ih `utils/deviceRejected.ts` čita po kodu.
- Greške lokalnih KDS ruta imaju oblik oblaka: `{ "statusCode": 409, "code": "KDS_ORDER_CANCELLED", "message": "<srpski tekst>" }`.
  `licenceLockOf` i `isDeviceRejectionBody` čitaju `data.code`, pa isti oblik ne traži izmenu klijenta.
- Uspešan lokalni upis vraća 2xx tek posle COMMIT-a u SQLite. Neuspeh upisa je 500 `KDS_LOCAL_WRITE_FAILED`, nikad 2xx.

### 2.2 Izvor table: oblak sa lokalnim slojem, ili samo lokalno

Gateway uvek gradi odgovor sam:

1. Pita oblak `GET /api/v1/kds/board` sa identitetom terminala (isti zaglavlja kao proxy), timeout 2500 ms.
2. Uspeh: na odgovor oblaka primeni lokalni sloj (2.3), upiše odgovor u ogledalo i vrati `source: 'cloud'`.
3. Neuspeh bez odgovora, 502/503/504 ili timeout: gradi tablu iz ogledala + lokalnih narudžbi + lokalnog sloja i
   vraća `source: 'local'`. Posle takvog neuspeha gateway 15 s ne pita oblak za tablu, da bi poll od 3 s ostao brz.
4. Odgovor oblaka 402 (`LicenceGuard`, kod `subscription_expired` ili `no_entitlement`): gateway pamti kod u
   `local_config` (`kds_cloud_licence_lock` + vreme prvog 402), gradi tablu kao u koraku 3 i vraća 200 sa
   `source: 'local'` i `licenceLock` (6). Tabla tako ostaje čitljiva pod lockom. Zapamćen kod se briše prvim
   odgovorom oblaka koji nije 402.
5. Odgovor oblaka 401/403/404 sa kodom se prosleđuje nepromenjen (to nije ispad; kds-web već zna šta da radi).

### 2.3 Lokalni sloj (overlay)

Primenjuje se i na oblačni i na lokalni odgovor:

- Stavka sa neisporučenim KDS događajem (bump ili recall u `outbox`, `processed_at IS NULL`, nije dead-letter)
  prikazuje lokalni status i dobija `pendingSync: true`.
- Narudžba sa kase koju oblak još ne zna (`LocalOrderService.isKnownToCloud` = false), sa stavkama u statusu `sent`,
  dodaje se na tablu stanice na koju je proizvod rutiran (ogledalo, 3.4). Dobija `localOnly: true`.
- Stavka stornirana lokalno (`local_order_items.status = 'voided'`) nestaje iz `items` i ide u `cancelledItems` (2.4).
- Oblak pobeđuje za storno i otkaz: stavka koju oblak vrati kao otkazanu ili narudžba koje više nema na oblačnoj tabli
  se ne vraća lokalnim slojem (pravila u 4).

### 2.4 `GET /api/backend/kds/board?locationId=&stationId=[&businessDate=]`

Odgovor je `BoardResponse` iz `apps/kds-web/src/types/kds.ts`, sa ovim opcionim poljima:

| Polje                           | Tip                                        | Značenje                                                                                                      |
| ------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `source`                        | `'cloud' \| 'local'`                       | Odakle je osnova table. Bez polja = stari gateway ili direktan oblak, tumači se kao `'cloud'`.                |
| `lastSyncedAt`                  | `string \| null` (ISO)                     | Kad je gateway poslednji put dobio tablu ove stanice od oblaka. `null` = nikad.                               |
| `pendingSyncCount`              | `number`                                   | Neisporučeni `order.*` i `kds.*` događaji ove lokacije u outbox-u.                                            |
| `licenceLock`                   | `'expired' \| 'none' \| 'blocked' \| null` | Lock koji gateway zna (hard lock gateway-a ili zapamćen 402 oblaka), vidi 6. `null` = gateway ne zna za lock. |
| `BoardOrder.localOnly`          | `boolean`                                  | Oblak još nema ovu narudžbu.                                                                                  |
| `BoardOrder.orderNumberPending` | `boolean`                                  | `true` dok gateway ne zna oblačni broj; `orderNumber` je tada `L-<local_sequence>` (V2).                      |
| `BoardOrder.cancelledItems`     | `CancelledBoardItem[]`                     | Stavke stornirane posle slanja u kuhinju, prikazuju se 10 min.                                                |
| `BoardItem.pendingSync`         | `boolean`                                  | Lokalna promena ove stavke još nije potvrđena u oblaku.                                                       |

`CancelledBoardItem` = `BoardItem` bez `slaState`, sa `status: 'cancelled'`, `cancelledAt: string`,
`cancelledBy: 'local' | 'cloud'`, `lastKitchenStatus: 'sent' | 'preparing' | 'ready'`. Oblak danas ovo polje
ne šalje (pitanje C9-4).

Lokalno izračunata polja: `elapsedSeconds` i `slaState` po satu gateway-a i pragovima stanice iz ogledala, istom
formulom kao `KdsService.computeSlaState`. `readyItems` sadrži stavke koje su lokalno postale `ready` pre najviše
300 s (`RECALL_WINDOW_SECONDS` u `kds.service.ts`).

Filter narudžbi (V3): narudžba je na tabli dok ima bar jednu stavku u `sent` ili `preparing`, ili `ready` stavku u
prozoru od 300 s, i nije stornirana ni otkazana. Naplata (`closed`, lokalno `closed_at IS NOT NULL`) je ne skida.
Stornirana ili otkazana narudžba odlazi sa table, a njene stavke koje su bile u radu idu u `cancelledItems`. Oblak
danas filtrira po statusu narudžbe (`BOARD_ORDER_STATUSES = ['sent','in_progress']`) i skida plaćenu narudžbu; predlog
izmene je u 4.4.

Broj narudžbe (V2): `orderNumber` je oblačni broj čim ga gateway zna (iz `boards` ogledala po `orderId`, posle
primene `order.created.offline`). Do tada je `L-<local_sequence>` sa `orderNumberPending: true`. Kartica se
identifikuje i sortira po `orderId` i vremenu slanja, nikad po broju, pa zamena broja ne pomera karticu. To važi
samo ako oblak čuva stvarno vreme slanja (3.3, pravilo o `occurredAt`); sa vremenom sinhronizacije bi kartica
skočila na kraj reda.

Polja koja lokalno nisu poznata: `tableName` i `areaName` dolaze iz ogledala stolova (3.4); bez ogledala su `null`.
`guestCount` i `note` dolaze iz `local_orders`. `variantName`, `seatNumber`, `course`, `displayOrder` su `null` za
lokalne narudžbe, jer ih `local_order_items` nema.

Greške: 400 `KDS_STATION_NOT_IN_LOCATION` (stanica iz ogledala ne pripada lokaciji uređaja), 503
`KDS_LOCAL_UNAVAILABLE` (oblak nedostupan i ogledalo stanica nikad nije napunjeno: gateway ne zna ni da stanica postoji).

### 2.5 `GET /api/backend/kds/stations?locationId=[&includeInactive=]`

Isto pravilo kao 2.2. Odgovor je niz `KDSStation`, pa se ne mogu dodati polja; izvor ide u zaglavlje
`X-KDS-Source: cloud | local`. Bez ogledala: 503 `KDS_LOCAL_UNAVAILABLE`.

### 2.6 `PATCH /api/backend/kds/items/:itemId/bump`

Zahtev: postojeći `BumpRequest` (`orderId`, `toStatus: 'preparing' | 'ready'`, `employeeId?`, `expectedRevision?`)
plus novo opciono polje `clientSeq: number` (ceo broj ≥ 1).

Bump UVEK ide u lokalni red, i kad je oblak dostupan (cilj 5). Gateway u jednoj SQLite transakciji:

1. Proveri da stavka pripada narudžbi tenanta i lokacije uređaja (ogledalo ili `local_orders`). Inače 404.
2. Pročita trenutni lokalni status (sloj iz 2.3) i proveri prelaz po istoj tabeli kao `KDS_ITEM_TRANSITIONS`:
   `sent → preparing | ready`, `preparing → ready`.
3. Uslovni UPDATE je zaštita: `UPDATE kds_item_state SET status = :to ... WHERE tenant_id = ? AND item_id = ? AND status = :from`.
   0 promenjenih redova = neko je pretekao; ponovo pročitaj i odgovori po pravilima ispod.
4. Upiše red u `kds_bump_log` i red u `outbox` (`aggregate_type = 'kds_item'`, `aggregate_id = itemId`,
   `event_type = 'kds.item_bumped.offline'`). Zašto poseban agregat, a ne `order`: vidi 3.1.

Ključ idempotentnosti: `tenantId + deviceId + itemId + toStatus + clientSeq`, jedinstveni indeks u `kds_bump_log`.
`ticketId` iz prvobitnog predloga je izostavljen: kds-web ga nema, a lokalni i oblačni ticket nisu isti red. Stavka
pripada tačno jednom ticketu, pa `itemId` nosi istu informaciju. `clientSeq` je potreban samo za ciklus
ready → recall → ready, gde bi drugi `ready` inače izgledao kao duplikat. Ako `clientSeq` nedostaje (stari kds-web),
gateway umesto njega koristi broj recall-ova te stavke (`kds_item_state.recall_count`). Ako kds-web izgubi brojač
(obrisan localStorage), sudar ključa je moguć samo za istu stavku i isti cilj, a to je ionako ponovljen bump.

Odgovori:

| Slučaj                                                                                 | Status | Telo                                                                                                             |
| -------------------------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------- |
| Novi bump primljen                                                                     | 202    | `{ itemId, orderId, status, pendingSync: true, source: 'local', clientSeq, replayed: false, licenceLock: null }` |
| Isti ključ ponovo (retry)                                                              | 202    | isto telo kao prvi put, `replayed: true`, bez novog outbox reda                                                  |
| Stavka već u cilju ili dalje (drugi ekran je pretekao)                                 | 200    | `{ ..., status: <trenutni>, replayed: false, noop: true }`, bez outbox reda                                      |
| Prelaz unazad ili nepoznat                                                             | 400    | `KDS_TRANSITION_NOT_ALLOWED`                                                                                     |
| Stavka ili narudžba ne postoji, ili je drugog tenanta ili lokacije                     | 404    | `KDS_ITEM_NOT_FOUND`                                                                                             |
| Narudžba stornirana ili otkazana; stavka stornirana (plaćena narudžba NIJE greška, V3) | 409    | `KDS_ORDER_CANCELLED` ili `KDS_ITEM_CANCELLED`                                                                   |
| Licenca: pravi istek, stavka poslata pre isteka (V1)                                   | 202    | kao novi bump, `licenceLock: 'expired'`                                                                          |
| Licenca: stavka poslata posle isteka, nema licence, ili blokirana                      | 402    | `{ statusCode: 402, code: 'subscription_expired' \| 'no_entitlement' \| 'licence_blocked', message }`            |
| Upis u SQLite pao                                                                      | 500    | `KDS_LOCAL_WRITE_FAILED`                                                                                         |

`expectedRevision` se prihvata i ignoriše: gateway nema reviziju narudžbe, a događaj ga ne prenosi, da oblak ne
bi vratio 409 iz `bumpRevision`. `employeeId` je samo podatak; ovlašćenje je uređaj.

### 2.7 `PATCH /api/backend/kds/items/:itemId/recall`

Zahtev: postojeći `RecallRequest` plus `clientSeq`. Isti tok kao bump, `event_type = 'kds.item_recalled.offline'`.
Dozvoljeno samo iz `ready` i samo ako je stavka lokalno postala `ready` pre najviše 300 s po satu gateway-a.
Van prozora: 409 `KDS_RECALL_WINDOW_CLOSED`. Recall je jedini prelaz unazad i jedini izuzetak od pravila
"najdalje stanje pobeđuje" (vidi 4.2).

### 2.8 `GET /api/backend/kds/expo?locationId=` (faza 3)

Do faze 3 gateway ovu rutu prosleđuje oblaku kao danas. Bez interneta kds-web pokazuje keš kao sada
(`useExpoSync`).

U fazi 3 gateway ima istu rutu, sa istim pravilom izvora kao 2.2. Ogledala tabli ne mogu da posluže kao osnova:
`getBoard` vraća `ready` stavke samo 300 s, a `getExpo` računa iz ticketa koji su `ready` i duže. Zato
`/sync/kds/boards` (3.3, tačka 8) vraća i rezultat `getExpo` za lokaciju, a gateway ga čuva kao `expo` ogledalo.

Lokalni odgovor = `expo` ogledalo, izmenjeno lokalnim bump-ovima, plus narudžbe koje oblak još nema. Gateway nema
tickete, pa za lokalne narudžbe "ticket" znači skup stavki jedne narudžbe poslatih na jednu stanicu istim
`send-to-kitchen` pozivom (isti `local_order_items.sent_at`). Polja:

| Polje                                  | Narudžba iz oblaka (ogledalo)                                             | Lokalna narudžba                                                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `ExpoStation.status`                   | iz ogledala; posle lokalnog bump-a ponovo izvedeno iz statusa stavki      | izvedeno iz statusa stavki pravilima `deriveTicketStatus` i `deriveAggregateStatus` (chat 3 ih prenosi sa istim test vektorima) |
| `ExpoStation.ticketCount`              | iz ogledala, ne menja se lokalno                                          | broj različitih `sent_at` na toj stanici                                                                                        |
| `ExpoStation.oldestQueuedAt`           | iz ogledala                                                               | najraniji `sent_at` na stanici                                                                                                  |
| `ExpoStation.readyAt`                  | iz ogledala; lokalni bump koji završi stanicu upisuje svoje `ready_at`    | najkasniji `ready_at` stavki kad je stanica cela `ready`, inače `null`                                                          |
| `ExpoOrder.overallState`               | ponovo izvedeno ako se promenila neka stanica                             | izvedeno; nalepnice iz `OVERALL_STATE_LABELS`                                                                                   |
| `ExpoOrder.allReady`, `allReadyAt`     | isto kao `getExpo`: `ready` ili `completed`; najkasniji `readyAt` stanica | isto                                                                                                                            |
| `orderNumber`, `tableName`, `areaName` | iz ogledala                                                               | broj po pravilu V2 (2.4), sto i zona iz `mirror` ogledala                                                                       |

`completed` se lokalno nikad ne proizvodi (ni oblak danas nema prelaz u `completed`). `cancelled` stanica znači da su
sve njene stavke stornirane. Odgovor nosi `source`, `lastSyncedAt` i `licenceLock` na korenu, kao tabla.

### 2.9 WebSocket `/ws/kds`

Protokol ostaje kao u `kds.gateway.ts`:

- klijent → server: `{ type: 'auth', payload: { token } }` kao prvi okvir, pa
  `{ type: 'board:subscribe', payload: { locationId, stationId } }` i `{ type: 'board:snapshot:request' }`;
- server → klijent: `{ type: 'board:sync', payload: <BoardResponse sa poljima iz 2.4> }`.

kds-web smatra vezu živom tek posle prvog okvira servera (`useWebSocket.ts`), pa lokalni WS mora odmah odgovoriti
na `board:subscribe` punim `board:sync`.

Ko služi socket. Gateway drži jedan režim po lokaciji, `proxy` ili `local`, sa histerezom:

- `proxy` → `local` samo kad oblak stvarno ne odgovara: neuspeo poziv oblaka bez odgovora ili sa 502/503/504, ili
  pad heartbeat-a. Zaostatak u outbox-u sam po sebi NE menja režim. Svaki bump i dok net radi stoji oko 1 s u redu, pa
  bi pravilo "nema zaostatka" prebacivalo režim posle svakog tapa.
- `local` → `proxy` kad je oblak dostupan bez prekida 30 s I lokacija nema neisporučenih `kds.*` događaja. Gateway
  tada zatvara lokalne sokete kodom 1012; kds-web se sam ponovo poveže (backoff 3 s do 30 s) i dobije snimak iz oblaka.
- Režim važi za NOVE konekcije. Već otvoren proxy soket se nikad ne zatvara zbog zaostatka; zatvara ga samo pad oblaka,
  a kds-web se tada poveže na lokalni.
- U režimu `local` gateway šalje `board:sync` posle svakog lokalnog bump-a, recall-a, slanja u kuhinju sa kase i
  storna stavke na kasi, za svaku pogođenu stanicu.
- U režimu `proxy` kratak prozor u kome snimak oblaka još nema bump iz reda pokriva `queuedBumps` u kds-web-u (5).

Autentikacija lokalnog soketa, bez izmene kds-web-a:

- Upgrade nosi `?ticket=` gateway tiketa (`POST /api/ws-ticket`, 30 s, jednokratan), kao danas. On dokazuje uređaj.
- kds-web pre toga traži `POST /api/backend/auth/ws-ticket`. U lokalnom režimu gateway na tu putanju sam odgovara
  lokalnim tiketom `{ ticket: 'gwl_<random>', expiresIn: 30 }`, vezanim za uređaj, jednokratnim, koji važi samo na
  lokalnom soketu. U proxy režimu ta ruta ide u oblak kao danas.
- Lokalni soket bez ispravnog `auth` okvira u roku od 5 s se zatvara kodom 1008, kao u oblaku.
- Tiket izdat u jednom režimu, a iskorišćen u drugom, se odbija (1008); kds-web ponovi pokušaj.

Napomena za chat 3: `api/websocket.ts` objašnjava da `@fastify/websocket` registrovan van svog scope-a preuzima
upgrade i za proxy rute `/ws/kds`. Lokalni `/ws/kds` i proxy `/ws/kds` na istoj putanji traže jedan handler koji bira
režim po konekciji. To treba dokazati testom po uzoru na `kds-socket-through-gateway.test.ts`.

## 3. Sinhronizacija sa oblakom

### 3.1 Bez novog batch endpointa

Bump i recall koriste postojeći transakcioni outbox i postojeći `POST /api/v1/sync/events`. Razlozi:

- Deduplikacija već postoji: `sync_inbox_events` ima jedinstveni `(tenant_id, event_id)`, a `event_id` je `outbox.id`.
- Redosled već postoji, na dva nivoa:
  - `OutboxWorker` šalje red tek kad nijedan raniji neisporučen red istog agregata ne čeka (FIFO po `rowid`). Sa
    `aggregate_type = 'kds_item'` i `aggregate_id = itemId` bump i recall iste stavke stižu redom kojim su tapnuti.
  - Oblak vraća 404 za događaj čija narudžba ili stavka još nije stigla, a outbox ga ponavlja
    (`sync.service.ts`, `RETRYABLE_4XX` u `outbox-worker.ts`). Tako bump čeka `order.sent_to_kitchen.offline`.
- Zašto agregat `kds_item`, a ne `order`: sa `order` bi neisporučen KDS događaj držao sve kasnije događaje narudžbe,
  uključujući naplatu. Greška u novom handleru (stalni 5xx) bi tada zaustavila sinhronizaciju novca za svaku
  bump-ovanu narudžbu. Cena izbora: KDS događaj može da stigne pre slanja u kuhinju, dobije 404 i čeka backoff
  (do 300 s, postojeće ponašanje). Za kuhinju to ne menja ništa, jer lokalna tabla već pokazuje lokalni status.
- Retry već postoji: poll 1 s, do 20 redova po krugu, backoff od 2 s do 300 s sa jitterom, beskonačno za mrežu, 5xx,
  401/403/404/408/425/429. Ostali 4xx u oblačnom omotaču idu u dead-letter posle `deadLetterAfterRejections` odbijanja.
- Autentikacija već postoji: `SyncDeviceAuthGuard`, tenant i lokacija iz uređaja.

Procena opterećenja: 2 h ispada, 300 stavki, 2 bump-a po stavci = 600 događaja. Batch endpoint ima smisla tek ako
merenje na stagingu pokaže da pražnjenje traje duže od 5 min.

### 3.2 Payload događaja

`kds.item_bumped.offline`:

```json
{
  "clientOrderId": "<orderId>",
  "itemId": "<order item id>",
  "toStatus": "preparing | ready",
  "fromStatus": "sent | preparing",
  "tenantId": "<tenant uređaja>",
  "locationId": "<lokacija uređaja>",
  "terminalId": "<cloud_device_id KDS ekrana>",
  "employeeId": null,
  "clientSeq": 7,
  "dedupeKey": "<tenantId>:<deviceId>:<itemId>:<toStatus>:<clientSeq>",
  "bumpedAt": "<ISO, sat gateway-a>"
}
```

`kds.item_recalled.offline` ima isti oblik, bez `toStatus`/`fromStatus`, sa `readyAt` (kad je stavka lokalno postala
ready), `recalledAt` i `reason`. Oblak deduplikuje po `eventId`; `dedupeKey` služi za audit i za proveru sudara.

### 3.3 Šta chat 9 (cloud-api) mora da isporuči

1. Dva handlera u `SyncService.applyEvent`: `kds.item_bumped.offline` i `kds.item_recalled.offline`. Oba prolaze kroz
   `assertEventInDeviceLocation` (payload `locationId` i lokacija narudžbe moraju biti lokacija uređaja).
2. Neispravan prelaz se ignoriše ili kompenzuje uz audit zapis. Nikad dead-letter, nikad poslovni izuzetak (rizik 1).
   Handler zato ne sme samo da pozove `KdsService.bumpItem`: on danas baca 400 na zatvorenu narudžbu i na prelaz
   unazad, a 400 u omotaču ide u dead-letter. Handler čita stanje u istoj transakciji i bira red iz tabele:

   | Stanje u oblaku pri primeni                                         | Akcija                                                                      | Odgovor `/sync/events` | Audit `reason`        |
   | ------------------------------------------------------------------- | --------------------------------------------------------------------------- | ---------------------- | --------------------- |
   | narudžba ili ticket stavka još ne postoji, `bumpedAt` mlađi od 24 h | čekaj: `NotFoundException` (ovo je redosled, ne odbijanje; outbox ponavlja) | 404                    | -                     |
   | isto, `bumpedAt` stariji od 24 h                                    | ignoriši                                                                    | 200 `ignored`          | `KDS_TARGET_MISSING`  |
   | stavka poslata, a nije rutirana ni na jednu stanicu                 | ignoriši                                                                    | 200 `ignored`          | `KDS_ITEM_NOT_ROUTED` |
   | narudžba `voided` ili `cancelled`                                   | ignoriši; kuhinjski rad ostaje zabeležen                                    | 200 `ignored`          | `KDS_ORDER_CANCELLED` |
   | ticket stavka `cancelled`                                           | ignoriši; kuhinjski rad ostaje zabeležen                                    | 200 `ignored`          | `KDS_ITEM_CANCELLED`  |
   | oblak je već u cilju ili dalje (prelaz bi bio unazad ili isti)      | ignoriši (najdalje stanje pobeđuje)                                         | 200 `ignored`          | `KDS_SUPERSEDED`      |
   | narudžba `closed` (plaćena), stavka aktivna                         | primeni (V3); status, iznos i plaćanja narudžbe se ne menjaju               | 200 `accepted`         | -                     |
   | ostalo                                                              | primeni sa `startedAt`/`readyAt` = `bumpedAt`                               | 200 `accepted`         | -                     |
   | `bumpedAt` više od 60 s u budućnosti po satu oblaka                 | primeni sa `bumpedAt` = sada                                                | 200 `accepted`         | `KDS_CLOCK_SKEW`      |

   Jedino pravo odbijanje ostaje bezbednosno: lokacija događaja ili narudžbe nije lokacija uređaja →
   `refuseEvent` 422 (`SYNC_EVENT_LOCATION_MISMATCH`), kao za sve `order.*` događaje. Neočekivana greška baze je 5xx i
   outbox je ponavlja. `expectedRevision` se nikad ne prosleđuje.

   Šta se audit-uje (svaki `ignored` red, i `KDS_CLOCK_SKEW`): u istoj transakciji red u `sync_inbox_events` (pa je
   ponovna isporuka `duplicate`) i red u `audit_logs` sa `actorType: 'device'`, `actorId` = uređaj,
   `action: 'kds.offline_event_ignored'`, `resourceType: 'order_item'`, `resourceId` = itemId, a u `metadata`:
   `eventId`, `eventType`, `reason`, `cloudStatus` (status stavke i narudžbe u oblaku), `eventToStatus`, `bumpedAt`,
   `dedupeKey`, `terminalId`, `employeeId`. "Kompenzacija" znači tačno ovo: zapis koji menadžer vidi (npr. kuhinja je
   skuvala stavku otkazane narudžbe). Otpis robe i zalihe se ovde ne menjaju. Odgovor `ignored` je novi status pored
   `accepted`/`duplicate`/`rejected`; outbox ga tretira kao isporuku (svaki 2xx).

3. Recall handler, isti obrazac: primeni `ready → preparing` samo ako je ticket stavka u oblaku `ready`; inače
   `ignored` sa `KDS_RECALL_NOT_READY`. Prozor od 300 s je proveren na gateway-u u trenutku recall-a. `recallItem`
   danas ne proverava prozor (samo briše `readyAt`), pa ga handler ne sme dodati prema vremenu sinhronizacije.
4. SLA po vremenu događaja, ne sinhronizacije (rizik 2):
   - `applyOrderSentToKitchenOffline` koristi `parseEventTime(dto.occurredAt)` za `sentAt`/`queuedAt` ticketa;
   - bump koristi `bumpedAt` za `startedAt`/`readyAt`, recall `recalledAt`;
   - `elapsedSeconds`, `slaState` i statistika se računaju iz tih vremena.
5. Nikad obaveštenje za zastareo događaj. Prag `KDS_STALE_EVENT_SECONDS = 120`:
   - `notifyOrderReady` (`order:ready` kasi) se ne šalje kad je `bumpedAt` stariji od praga;
   - `raiseTicketCriticalRecovered` se ne šalje za bump stariji od praga;
   - ticket napravljen iz offline događaja čiji je `sentAt` stariji od praga dobija `slaAlertLevel` marker pri
     kreiranju, pa ga `claimAndRaiseCriticalCrossings` nikad ne prijavi;
   - preskočeno obaveštenje se ne gubi bez traga: `audit_logs` red `kds.offline_notification_suppressed`.
6. V3 u oblaku (4.4): tabla i Expo ne skidaju plaćenu narudžbu, `bumpItem` i `recallItem` rade na `closed`
   narudžbi. Stornirana i otkazana ostaju zaključane.
7. V1 u oblaku (6): pod pravim istekom `PATCH /kds/items/:id/bump` i `.../recall` rade za stavke čiji je ticket
   poslat pre isteka. Faza 2, osim ako je jeftino uz tačku 6.
8. Novi endpoint za ogledalo, sa `SyncDeviceAuthGuard`, lokacija iz uređaja, svaki upit filtriran po tenantu:
   - `GET /api/v1/sync/kds/mirror` → `{ fetchedAt, stations: [{ id, code, name, isActive, displayOrder, slaWarningSeconds, slaCriticalSeconds }], tables: [{ id, name, number, areaId }], areas: [{ id, name }], productRouting: [{ productId, kitchenStation }] }`;
   - `GET /api/v1/sync/kds/boards` → `{ fetchedAt, boards: { [stationId]: BoardResponse }, expo: ExpoResponse }` za
     sve aktivne stanice lokacije, istom logikom kao `getBoard` i `getExpo`, bez pokretanja SLA alarma.
9. Testovi u `sync.service.spec.ts` za svaki red tabele iz tačke 2, za tačke 3 do 5 i za audit red, plus test na pravom Postgresu (`test:postgres`)
   da ponovljen `eventId` ne primenjuje prelaz dvaput.

### 3.4 Šta chat 3 (gateway) mora da isporuči

1. Nove SQLite tabele kroz postojeći `database/migrate.ts` (sledeća verzija šeme), svaka sa `tenant_id` i `location_id`:
   - `kds_mirror` (tenant_id, location_id, kind `'mirror' | 'boards' | 'expo'`, payload JSON, fetched_at), PK (tenant_id, location_id, kind);
   - `kds_item_state` (tenant_id, location_id, order_id, item_id, station_id, status `sent|preparing|ready|cancelled`,
     sent_at, started_at, ready_at, cancelled_at, cancelled_by, recall_count, updated_at), PK (tenant_id, item_id);
   - `kds_bump_log` (id, tenant_id, location_id, device_id, order_id, item_id, kind `bump|recall`, from_status,
     to_status, client_seq, employee_id, outbox_id, created_at, sync_result `accepted|duplicate|ignored|dead_lettered`,
     sync_reason, synced_at), UNIQUE (tenant_id, device_id, item_id, to_status, client_seq);
   - kolona `sent_at` u `local_order_items`, postavljena u `sendToKitchen`.
2. Puni ogledalo dok je oblak dostupan: `mirror` na startu i na 5 min, `boards` na 10 s.
3. Rutiranje lokalnih stavki: `local_order_items.kitchen_station` ako postoji, inače `productRouting` iz ogledala,
   inače stavka nije na tabli (isto kao oblak za stavku bez stanice). Broj nerutiranih stavki ide na admin stranu.
4. Rute iz 2.4 do 2.9, lokalni WS i lokalni ws-ticket.
5. `OutboxWorker` posle 2xx upisuje `status` i razlog iz tela (`accepted`/`duplicate`/`ignored`) u
   `kds_bump_log.sync_result`. Danas worker samo označava red isporučenim; ne čuva telo (proveriti u
   `outbox-worker.ts`).
6. `LocalOrderService.markStale` dead-letter-uje neisporučene događaje sa `aggregate_type = 'order'` narudžbe koju
   oblak javi kao završenu, sa razlogom `račun zatvoren u oblaku`. `kds_item` događaji te narudžbe nisu pokriveni.
   Za `voided`/`cancelled` markStale treba da dead-letter-uje i njih (preko `kds_bump_log.order_id`) i u istoj
   transakciji upiše `cancelled_by = 'cloud'` u `kds_item_state`, da kartica ostane vidljiva 10 min. Za `closed`
   (plaćeno) `kds_item` događaji ostaju u redu i stavke ostaju na tabli (V3, 4.4).
7. Kad `order.created.offline`, `order.item_added.offline` ili `order.sent_to_kitchen.offline` neke narudžbe ode u
   dead-letter, njeni `kds_item` događaji bi dobijali 404 zauvek. Gateway ih u istoj transakciji dead-letter-uje sa
   razlogom `KDS_PREREQUISITE_DEAD_LETTERED`; operater ih vraća u red zajedno sa preduslovom.
8. Trajnost: sve gore je u SQLite (WAL) i u `snapshot-worker` kopiji. Restart ne gubi red, ključeve ni ogledalo.

### 3.5 Redosled posle oporavka

1. Heartbeat prolazi; outbox prazni redove. Događaji narudžbe idu FIFO (kreiranje → stavke → slanje u kuhinju →
   naplata). KDS događaji idu FIFO po stavci; onaj koji stigne pre slanja u kuhinju dobije 404 i čeka sledeći pokušaj.
2. Gateway osvežava `mirror`, `boards` i `expo`. Tabla prelazi na `source: 'cloud'` čim prvi poziv oblaka uspe;
   lokalni sloj drži neisporučene bump-ove (`pendingSync: true`).
3. Posle 30 s dostupnosti i bez neisporučenih `kds.*` događaja, gateway zatvara lokalne sokete (1012) i WS ide kroz
   proxy (2.9).
4. Zaglavljen KDS red (oblak stalno vraća 500) drži samo događaje svoje stavke. `outbox-status.ts` ga već
   prijavljuje kao stuck i operater ga može preskočiti. Za to vreme WS ostaje lokalni, a tabla tačna, jer sloj
   pokazuje lokalni status. Naplata nije pogođena.

## 4. Konflikti

### 4.1 Mašina stanja

Redosled: `sent (0) < preparing (1) < ready (2)`. `cancelled` je završno stanje i pobeđuje sve. Pravila:

| Pravilo                                                                                                 | Gde važi                    |
| ------------------------------------------------------------------------------------------------------- | --------------------------- |
| Najdalje stanje pobeđuje za bump. Bump na stanje ≤ trenutnom je no-op.                                  | gateway (2.6), oblak (3.3)  |
| Oblak pobeđuje za storno stavke i otkaz/storno narudžbe.                                                | gateway sloj, oblak handler |
| Recall je jedini prelaz unazad, samo iz `ready`, samo u 300 s, samo eksplicitnom radnjom kuvara.        | gateway, oblak              |
| Stavka koja je bila `preparing` ili `ready` i onda otkazana ostaje 10 min na ekranu u `cancelledItems`. | gateway, kds-web            |
| Oblak ne menja količinu ni napomenu iz gateway događaja; KDS događaji nose samo status.                 | oblak                       |

### 4.2 Slučajevi

| Slučaj                                                                                  | Razrešenje                                                                                                                  | Šta kuvar vidi                                        |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Isti bump dvaput (dupli tap, retry posle timeout-a)                                     | isti ključ → 202 `replayed`, jedan outbox red                                                                               | ništa novo                                            |
| Dva ekrana iste stanice, oba preko gateway-a                                            | uslovni UPDATE u SQLite; drugi dobija 200 `noop` ili 400                                                                    | stavka na trenutnom statusu                           |
| Bump lokalno, a oblak je u međuvremenu dobio bump sa sesije koja ne ide preko gateway-a | najdalje stanje; oblak dalje → no-op                                                                                        | posle oporavka tabla oblaka                           |
| Storno stavke na kasi (preko gateway-a) dok kuhinja kuva                                | lokalno odmah `cancelled`; oblak dobija `order.item_voided.offline`                                                         | crvena traka "Stornirano" 10 min                      |
| Storno ili otkaz u back-office-u dok je net pao, kuhinja već kuva                       | sync: `ignored` + audit `KDS_ITEM_CANCELLED` / `KDS_ORDER_CANCELLED`; `markStale` za lokalne narudžbe                       | kartica "Otkazano u oblaku" 10 min, posle oporavka    |
| Narudžba plaćena i zatvorena na kasi pre nego što je kuhinja završila                   | V3: ostaje na tabli dok sve stavke nisu `ready` ili otkazane; bump se primenjuje i lokalno i u oblaku                       | kartica ostaje, bez zvuka "uklonjeno"                 |
| Bump stigne u oblak pre `order.sent_to_kitchen.offline`                                 | moguće (poseban agregat `kds_item`); oblak vraća 404, outbox ponavlja dok slanje ne stigne                                  | ništa                                                 |
| Recall posle ready koji je oblak već video sa drugog mesta                              | recall pobeđuje (izričita radnja), samo ako je u oblaku `ready`                                                             | stavka nazad u radu                                   |
| Količina promenjena u oblaku dok je net pao                                             | oblak pobeđuje; lokalna tabla do oporavka pokazuje staru količinu                                                           | nova količina posle oporavka (bez isticanja u fazi 1) |
| Gateway pao usred bump-a                                                                | transakcija nije commit-ovana → kds-web dobio grešku i vraća status; ili je commit-ovana → posle restarta red i dalje stoji | isto kao pre pada                                     |

### 4.3 Kako gateway saznaje za otkaz koji je napravljen u oblaku

Za lokalne narudžbe: postojeća putanja `GET /orders/open` + `markStale`, i `boards` ogledalo. Za narudžbe nastale u
oblaku: kad narudžba sa lokalnim stanjem `preparing`/`ready` nestane iz `boards`, gateway pita postojeći
`GET /sync/orders/:orderId/snapshot`. `voided`/`cancelled` → `cancelled_by = 'cloud'` i traka 10 min. `closed` ne
znači otkaz (V3): stavke ostaju na lokalnoj tabli dok ih kuhinja ne završi.

`markStale` danas tretira `closed` iz oblaka kao "završeno" i dead-letter-uje neisporučene događaje (`order-routes.ts`,
`isFinishedInCloud`). Za KDS chat 3 mora da razdvoji: plaćen račun se više ne nudi kasi, ali njegovi `kds_item`
događaji ostaju u redu i stavke ostaju na tabli. Dead-letter `kds_item` događaja važi samo za `voided`/`cancelled`.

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
5. Gateway primenjuje isto pravilo na lokalnu tablu (2.4), a sync handler primenjuje bump na `closed` (3.3).

Test koji dokazuje V3, po slojevima:

- Oblak (jest + `test:postgres`):
  1. narudžba sa dve stavke poslatim u kuhinju, puna naplata → status `closed`;
  2. `getBoard` i `getExpo` i dalje vraćaju narudžbu sa obe stavke;
  3. bump obe na `ready` uspeva; `orders.status` ostaje `closed`, zbir plaćanja i `totalMinor` nepromenjeni;
  4. posle 300 s (lažni sat) narudžba nestaje sa table;
  5. storno narudžbe umesto naplate → nestaje odmah, bump vraća 400;
  6. plaćena narudžba starija od 12 h sa `queued` stavkom se ne vraća;
  7. mutacija: vratiti stari filter `BOARD_ORDER_STATUSES` → koraci 2 i 3 padaju.
- Sync: `kds.item_bumped.offline` na `closed` narudžbi → `accepted`, prelaz primenjen.
- Gateway (vitest, SQLite): lokalna narudžba sa `closed_at` i stavkama u `sent` ostaje na lokalnoj tabli; bump
  prolazi; `markStale` sa `closed` iz oblaka ne dead-letter-uje `kds_item` događaje.
- kds-web (vitest e2e po uzoru na `gatewayCloudOutage.e2e.test.tsx`): tabla sa narudžbom, pa ista tabla sa
  `status: 'closed'` → kartica ostaje, nema `kds:board-changed` sa `removedCount > 0` (nema zvuka), bump radi.
- Staging (faza 4): kasa naplati pre nego što kuhinja završi, sa netom i bez neta → kartica ostaje do `ready`.

## 5. Šta se menja u kds-web-u (chat 13, opis bez koda)

- `types/kds.ts`: opciona polja iz 2.4, `CancelledBoardItem`, `clientSeq?` u `BumpRequest` i `RecallRequest`.
- `api/endpoints.ts`: bez promene putanja.
- `stores/kdsStore.ts`:
  - `bumpItem` i `recallItem` šalju `clientSeq` iz brojača u localStorage (`kds_client_seq:<deviceId>`), povećanog pre
    slanja i istog na ponovljenom pokušaju istog tapa;
  - 202 sa `pendingSync: true` je uspeh; stavka ostaje na novom statusu;
  - danas svaki uspešan bump ili recall briše `licenceLocked` ("oblak je prihvatio upis"). 202 iz lokalnog reda to ne
    dokazuje. Novo pravilo: kad odgovor ima polje `licenceLock`, store postavlja `licenceLocked` na tu vrednost; kad
    polja nema (direktan oblak, stari gateway), ponašanje ostaje kao danas. Isto važi za `licenceLock` na tabli;
  - nova mapa `queuedBumps` (itemId → cilj, vreme): `setBoard` drži lokalni cilj dok tabla ne pokaže isti ili dalji
    status, dok stavka ne nestane ili najviše 10 min. To pokriva prozor od oko 1 s u kome WS snimak oblaka još nema
    bump koji je u outbox-u;
  - tekstovi za `KDS_ORDER_CANCELLED`, `KDS_ITEM_CANCELLED`, `KDS_RECALL_WINDOW_CLOSED`, `KDS_LOCAL_WRITE_FAILED`;
  - `utils/licenceLock.ts`: novi kod `licence_blocked` → `LicenceLock` `'blocked'`, tekst "Licenca je blokirana
    (suspendovana ili opozvana). Sve je zaključano. Obratite se podršci."; za `'expired'` tekst dobija rečenicu
    "Postojeće narudžbe možete završiti." (V1). Dugmad za bump danas ne zavise od locka (`Station.tsx` koristi
    `licenceLocked` samo za baner i stanje praznog ekrana), pa tu nema izmene;
  - V2: kartica sa `orderNumberPending` prikazuje `L-12 · čeka oblak`. React ključ kartice ostaje `orderId`, pa
    zamena broja menja tekst u istom redu. `sortOrders` ne gleda broj;
  - V3: `setBoard` već broji uklonjene narudžbe po `orderId`; plaćena narudžba ostaje u odgovoru, pa nema zvuka
    "uklonjeno". Nije potrebna izmena koda, samo test (4.4).
- `hooks/useBoardSync.ts`: `source: 'local'` je živa tabla. Ne postavlja grešku, ne pali alarm prekida veze, poll ostaje
  na `autoRefreshInterval` dok WS radi. Opšti tekst "Nije moguće učitati narudžbe" postaje `cloudFailureMessage`,
  kao na Expo-u (sitnica iz nalaza o ispadu).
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
  `@SkipAuth()`; gateway za njega zna samo iz poslednjeg odgovora oblaka (2.2, korak 4). Važi stroži: ako bilo koji
  kaže "zaključano", gateway ga prijavljuje kroz `licenceLock` i primenjuje politiku ispod.
- Čitanje (`GET` table, stanica, expo, WS) radi pod oba locka. Hard lock gateway-a već propušta `GET`/`HEAD`/`OPTIONS`
  (`hardLockMiddleware`). Kad oblak na tablu vrati 402, gateway vraća lokalnu tablu sa `licenceLock` (2.2). Danas
  kds-web pod 402 oblaka zadržava samo ono što je već na ekranu; sa ovim dizajnom vidi i nove narudžbe sa kase, ako
  ih kasa uopšte može da napravi (`POST /orders` je pod hard lock-om gateway-a zaključan).
- Danas gateway pod svojim lockom odgovara 423 `Locked` na svaki ne-GET zahtev van liste, pa i na proxy-jevan bump.
  kds-web prepoznaje samo 402 sa kodom (`licenceLockOf`), pa 423 tretira kao običnu grešku. Lokalne KDS rute zato
  odgovaraju 402 sa kodom koji kds-web čita.
- Politika (V1, odluka vlasnika). Samo PRAVI istek dozvoljava završavanje; sve ostalo zaključava i bump:

  | Izvor               | Razlog                                                                                         | `licenceLock` | Čitanje   | Bump/recall                                                            |
  | ------------------- | ---------------------------------------------------------------------------------------------- | ------------- | --------- | ---------------------------------------------------------------------- |
  | hard lock gateway-a | `ENTITLEMENT_EXPIRED`                                                                          | `'expired'`   | da        | da, za stavke poslate pre `lockedAt`; inače 402 `subscription_expired` |
  | hard lock gateway-a | `ENTITLEMENT_MISSING`                                                                          | `'none'`      | da        | 402 `no_entitlement`                                                   |
  | hard lock gateway-a | `ENTITLEMENT_SUSPENDED`, `INSTALLATION_REVOKED`, `CLOCK_TAMPER_SUSPECTED`, svaka nova vrednost | `'blocked'`   | da (C3-3) | 402 `licence_blocked`                                                  |
  | zapamćen 402 oblaka | `subscription_expired`                                                                         | `'expired'`   | da        | da, za stavke koje su na tabli pre prvog zapamćenog 402; inače 402     |
  | zapamćen 402 oblaka | `no_entitlement`                                                                               | `'none'`      | da        | 402 `no_entitlement`                                                   |

  Kod `reasonCode` vrednosti pročitane su u `hard-lock.ts`. Oblak danas ima samo `subscription_expired` i
  `no_entitlement` i ne razlikuje suspendovanu ili otkazanu licencu od isteka (C9-5).

- "Poslato pre `lockedAt`": `lockedAt` je donja granica početka locka (ugovor u `HardLockState`). Stavka se računa
  kao poslata pre locka samo kad je `sent_at + 1 s < lockedAt`; bez `lockedAt` bump je odbijen. Za stavke iz oblaka
  važi `sentAt` iz ogledala. Nove narudžbe ionako ne nastaju pod hard lock-om (`POST /orders` nije na listi), pa u
  praksi to su sve stavke na tabli.
- Kad važi stroži od dva locka, gateway prijavljuje stroži (`blocked` > `none` > `expired`).
- `/sync/events` je `@SkipAuth()`, pa ga `LicenceGuard` preskače. Bump primljen pre locka, ili dozvoljen pod pravim
  istekom, stiže u oblak i posle isteka. To je namerno: radnja je dozvoljena po ovoj politici.
- Oblak treba da sledi isto pravilo za `PATCH /kds/items/:id/bump` i `.../recall` (3.3, tačka 7). Do tada kds-web koji
  ide direktno u oblak (bez gateway-a) i dalje dobija 402 za bump pod istekom. Faza 2, osim ako je jeftino ranije.

## 7. Bezbednost, tenant izolacija, novac

- Svaki SQLite upit u novim tabelama filtrira po `tenant_id` i `location_id` uređaja. Strani id daje 404, isto kao
  nepostojeći, da ruta ne bi otkrivala postojanje (obrazac `LocalOrderService.getById(id, { tenantId })`).
- Stanica iz query-ja je selektor: mora postojati u ogledalu lokacije uređaja.
- Ključ idempotentnosti sadrži `tenantId` i `deviceId`, pa jedan uređaj ne može da "ponovi" tuđi bump.
- Gateway ne dobija nove tajne. Ogledalo sadrži stanice, stolove, zone i rutiranje proizvoda, bez cena, zaposlenih,
  PIN-ova i tokena. Lokalni ws-tiket `gwl_` se drži samo u memoriji, 30 s, i ne prolazi do oblaka.
- Akter u oblaku je uređaj (`authenticatedDeviceId`). `employeeId` iz tela je zabeležen kao tvrdnja, nije ovlašćenje.
- KDS ne dira novac. Događaji `kds.*` ne nose iznose, ne menjaju `local_payments`, ne zatvaraju narudžbu i ne
  pokreću fiskalizaciju. Žive u agregatu `kds_item`, pa ni zaglavljen KDS događaj ne zadržava sinhronizaciju naplate
  (3.1). `BoardItemModifier.priceDeltaMinor` se kopira iz ogledala ili lokalne stavke radi prikaza
  i ne računa se.
- Logovi gateway-a ne sadrže kredencijal uređaja ni tiket (isto pravilo kao `OutboxWorker`).

## 8. Faze i testovi

| Faza | Ko          | Isporuka                                                                                                                                                                                         | Zavisi od  |
| ---- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| 0    | svi         | pregled ovog dokumenta, zamrzavanje polja, kodova i payload-a                                                                                                                                    | -          |
| 1    | chat 9      | V3 u oblaku (4.4) sa testom; handleri `kds.*.offline` po tabeli 3.3 (ignoriši + audit); `occurredAt`/`bumpedAt` za vremena; prag zastarelih obaveštenja; `/sync/kds/mirror` i `/sync/kds/boards` | 0          |
| 1    | chat 13     | kds-web čita opciona polja, `clientSeq`, `queuedBumps`, 202, `licence_blocked`, V2 oznaka broja, V3 test, UI oznake; radi i sa starim gateway-om                                                 | 0          |
| 2    | chat 3      | SQLite tabele, ogledalo, lokalni sloj, rute 2.4 do 2.7, outbox događaji, politika licence V1, V3 na lokalnoj tabli i u `markStale`, V2 zamena broja                                              | 1 (chat 9) |
| 2    | chat 3      | lokalni `/ws/kds` i lokalni ws-ticket, prebacivanje režima                                                                                                                                       | 2          |
| 2    | chat 9      | V1 u oblaku: bump/recall pod pravim istekom za stavke poslate pre isteka (ranije ako je jeftino)                                                                                                 | 1          |
| 3    | chat 3 + 13 | Expo lokalno, `cancelledItems` za otkaze iz oblaka                                                                                                                                               | 2          |
| 4    | chat 13     | vežba ispada na NAS stagingu sa pravim gateway-om i kasom                                                                                                                                        | 3          |

Testovi koje svaka strana isporučuje:

- Chat 3 (vitest, better-sqlite3 na fajlu):
  - lokalna tabla iz ogledala i lokalnih narudžbi;
  - sloj preko odgovora oblaka;
  - isti ključ dvaput daje jedan outbox red;
  - dva ekrana, jedan uslovni UPDATE pobeđuje;
  - izolacija: obrisati `tenant_id` filter i dokazati da test pada; isto za `location_id`;
  - restart: zatvoriti i otvoriti isti DB fajl, red i ključevi ostaju;
  - licenca po tabeli iz 6: `ENTITLEMENT_EXPIRED` + stavka pre `lockedAt` → 202; posle `lockedAt` → 402;
    `ENTITLEMENT_SUSPENDED` → 402 `licence_blocked`; bez `lockedAt` → 402;
  - V2: kad `boards` ogledalo donese oblačni broj, `orderNumber` se menja, `orderNumberPending` pada, redosled
    kartica isti;
  - V3: testovi iz 4.4;
  - statička ruta pobeđuje proxy wildcard;
  - lokalni WS sa 1008 i 1012;
  - histereza režima: bump dok net radi ne prebacuje u `local`; povratak u `proxy` tek posle 30 s i praznog KDS reda;
  - zapamćen 402 oblaka: tabla vraća 200 sa `licenceLock`; `subscription_expired` pušta bump stavke koja je bila na
    tabli pre prvog 402, `no_entitlement` vraća 402.

  Lažni oblak je HTTP server u testu koji se gasi i pali, po uzoru na `chaos-outbox-redelivery.test.ts`.

- Chat 9 (jest): svaki red tabele iz 3.3 kao poseban test, sa proverom audit reda i statusa `ignored`; nijedan
  poslovni konflikt ne vraća 4xx; ticket iz offline događaja ima `sentAt` = `occurredAt`; nema `order:ready` ni SLA
  alarma za događaj stariji od 120 s, a postoji `kds.offline_notification_suppressed`; filter lokacije uklonjen →
  test pada; V3 testovi iz 4.4; Postgres tier za ponovljeni `eventId`.
- Chat 13 (vitest): `kdsStore` (brojač preživi reload, retry nosi isti `clientSeq`, `queuedBumps` drži status pod
  starijim snimkom, 202 je uspeh, `licenceLock` iz odgovora postavlja ili ne briše lock, kodovi daju tačan tekst);
  e2e po uzoru na `gatewayCloudOutage.e2e.test.tsx` (sada u masteru) sa lažnim axios adapterom koji vraća
  `source: 'local'`; V2: `L-12 · čeka oblak` pa oblačni broj u istom DOM čvoru; V3 test iz 4.4; `licence_blocked`
  daje tačan tekst.
- E2E bez živog oblaka: gateway sa `CLOUD_API_URL` na lažni oblak koji beleži `/sync/events`. Scenario:
  1. oblak gore, kasa šalje narudžbu, KDS je vidi;
  2. oblak dole, kasa šalje novu narudžbu, KDS je vidi za manje od 2 s sa oznakom "Lokalno";
  3. bump `preparing`, pa `ready`;
  4. restart gateway-a, stavka ostaje `ready`;
  5. oblak gore; lažni oblak primeni `order.created.offline`, `order.item_added.offline`,
     `order.sent_to_kitchen.offline` tim redom, a dva `kds.item_bumped.offline` tek posle slanja u kuhinju (raniji
     pokušaj dobija 404), svaki `eventId` tačno jednom;
  6. naplata te narudžbe stiže i dok lažni oblak na `kds.*` vraća 500;
  7. WS prelazi na proxy tek posle 30 s dostupnosti i praznog KDS reda;
  8. kasa naplati narudžbu pre nego što kuhinja završi (sa netom i bez neta): kartica ostaje do `ready` (V3);
  9. lažni oblak vrati da je narudžba otkazana: KDS događaj dobije `ignored`, gateway upiše `sync_result`, ništa u
     dead-letter-u.

## 9. Rizici

| Rizik                                                                                                                       | Verovatnoća        | Uticaj                                                                      | Rešenje u dizajnu                                                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------ | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Neispravan prelaz posle sinhronizacije (unazad, otkazana narudžba, otkazana stavka, nepostojeća meta)                       | visoka             | srednji: oblak ne zna stanje kuhinje, dead-letter lista puna                | handler ignoriše ili kompenzuje uz audit `kds.offline_event_ignored`, odgovor 200 `ignored`, nikad dead-letter ni poslovni izuzetak; 404 samo dok meta nije stigla, najviše 24 h (3.3, tačka 2) |
| Lažni SLA alarmi i zakasneli `order:ready` posle sinhronizacije                                                             | visoka             | srednji: vlasnik i kasa dobijaju obaveštenja za hranu koja je odavno izneta | vremena iz `occurredAt`/`bumpedAt`; nikad `order:ready`, SLA alarm ni "recovered" za događaj stariji od 120 s; marker pri kreiranju ticketa; audit preskočenog obaveštenja (3.3, tačke 4 i 5)   |
| Stavka bez rute (ogledalo zastarelo, proizvod bez `kitchenStation`) se ne pojavi na lokalnoj tabli                          | srednja            | visok: kuhinja ne skuva                                                     | ogledalo na 5 min, brojač nerutiranih na admin strani, isto pravilo kao oblak                                                                                                                   |
| Kartica skače: oblačni broj zameni `L-12`, ili WS snimak oblaka stigne pre isporuke bump-a                                  | srednja            | nizak: zabuna, kuvar tapne ponovo                                           | ključ i redosled po `orderId` i vremenu slanja iz `occurredAt` (V2); histereza WS režima; `queuedBumps` u kds-web-u                                                                             |
| Curenje između tenanta ili lokacija kroz nove SQLite upite                                                                  | niska              | visok                                                                       | filter u svakom upitu, test sa obrisanim filterom, `tenant-isolation-reviewer` pre merge-a                                                                                                      |
| Novi filter table u oblaku (V3) vrati stare plaćene narudžbe čije stavke nikad nisu bump-ovane                              | visoka bez granice | srednji: tabla puna starih kartica                                          | granica `sentAt` 12 h, test "stara plaćena narudžba se ne vraća" (4.4)                                                                                                                          |
| KDS događaj čeka zauvek (preduslov u dead-letter-u, stalni 5xx u novom handleru) ili zadrži naplatu                         | srednja            | srednji: oblak i Expo kasne                                                 | agregat `kds_item` (naplata nezavisna), dead-letter KDS događaja čiji je preduslov odbijen, granica od 24 h u handleru, stuck izveštaj u `outbox-status.ts`                                     |
| Pogrešno razvrstan lock: suspendovana ili opozvana licenca tretirana kao istek pusti bump, ili pravi istek zaključa kuvanje | srednja            | srednji                                                                     | tabela razloga u 6, nepoznat razlog = `blocked`, test po razlogu; oblak razlikuje razloge tek posle C9-5                                                                                        |

## 10. Otvorena pitanja

V1, V2 i V3 su zatvoreni odlukom vlasnika (odeljak 0).

Ostaje za vlasnika (orkestrator odlučuje da li da ih prosledi):

- V1a: "Sve zaključano" za suspendovanu ili opozvanu licencu: da li to uključuje i čitanje table? Dizajn sada pušta
  čitanje, jer hard lock gateway-a danas propušta svaki `GET`.
- V4: Bump uvek ide kroz gateway red, i kad net radi. Ostali ekrani (Expo, kasa) ga vide oko 1 do 2 s kasnije.

Za chat 3:

- C3-1: Da li statička Fastify ruta za `/api/backend/kds/board` pobeđuje `@fastify/http-proxy` wildcard u istoj
  instanci, ili treba poseban scope?
- C3-2: Može li jedan handler na `/ws/kds` po konekciji da bira proxy ili lokalni soket, s obzirom na upozorenje o
  `@fastify/websocket` u `api/websocket.ts`?
- C3-3: Da li je tabela razloga iz 6 tačna, posebno `CLOCK_TAMPER_SUSPECTED` → `blocked`? Da li postoje razlozi koji
  nisu u `hard-lock.ts`?
- C3-4: Da li `OutboxWorker` može da sačuva telo 2xx odgovora (`ignored` + razlog) bez menjanja ponašanja za
  postojeće `order.*` događaje?
- C3-5: Razdvajanje `closed` od `voided`/`cancelled` u `markStale` i `GET /orders/open` (4.3): da li menja nešto za
  kasu osim KDS događaja?

Za chat 9:

- C9-1: Da li `/sync/kds/boards` na 10 s po lokaciji opterećuje bazu više od današnjeg poll-a ekrana (2 do 3 s po
  ekranu kroz proxy)?
- C9-2: Novi status `ignored` u odgovoru `/sync/events`: proširenje `SyncIngestResult` ili postojeći `rejected` sa
  mašinskim razlogom? Gateway treba samo 2xx i razlog.
- C9-3: Recall iz oblaka ne proverava prozor od 300 s ni danas (prozor postoji samo u prikazu `readyItems`). Da li
  to ostaje tako?
- C9-4: Da li i oblačni `getBoard` treba da vraća `cancelledItems`, da trag storna postoji i kad net radi?
- C9-5: Da li `tenant_licence_state` razlikuje suspendovanu ili otkazanu licencu od isteka? `LicenceGuard` danas šalje
  samo `subscription_expired` i `no_entitlement`, pa V1 u oblaku ne može da razlikuje "pravi istek".
- C9-6: Za V1 u oblaku treba trenutak isteka, da se uporedi sa `sentAt` ticketa. Da li ga `tenant_licence_state` čuva?
- C9-7: Da li `recordItemTransition` ili `bumpRevision` menjaju još nešto na `closed` narudžbi (status, zatvaranje
  smene, fiskalni tok)? V3 traži da bump plaćene narudžbe ne dira novac ni račun.
