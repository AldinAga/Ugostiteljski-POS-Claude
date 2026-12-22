# KDS bez neta: ugovor sinhronizacije (strana cloud-api)

Status: predlog za pregled. Bez koda. Pisano 2026-12-22 po odluci vlasnika "KDS bez neta: pre prvog
restorana": gateway dobija lokalnu KDS tablu i red sa sinhronizacijom ka oblaku. Dizajn table
piše chat 6, plan gatewaya chat 3; ovaj dokument određuje samo ono što cloud-api obećava.

## 1. Osnova: postojeći outbox, ne novi kanal

Gateway već šalje događaje na `POST /sync/events` (autentikacija uređaja). Cloud-api dedupira po
`eventId` u `sync_inbox_events` (`onConflictDoNothing`) i odgovara `accepted`, `duplicate` ili
`rejected`; gateway briše iz reda tek kad dobije jedan od ta tri odgovora. KDS koristi isti
kanal i ista pravila potvrde. Novi su samo tipovi događaja i pravila konflikta ispod.

## 2. Novi tipovi događaja

| Tip                            | Šta znači                                                          | Telo (bitna polja)                                                                           |
| ------------------------------ | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `kds.item.bumped.offline`      | Kuhinja je lokalno pomerila stavku                                 | `orderId`, `orderItemId`, `toStatus` (`preparing` ili `ready`), `occurredAt`, `baseRevision` |
| `order.status_changed.offline` | Lokalna promena statusa narudžbe (samo završni: `ready`, `served`) | `orderId`, `toStatus`, `occurredAt`, `baseRevision`                                          |

`recall` se ne sinhronizuje offline: poništavanje završetka zahteva oblak. Gateway ga lokalno ne
nudi dok je bez veze.

## 3. Idempotentni ključ i redosled

- `eventId` je UUID koji gateway pravi **pri lokalnom bump-u**, ne pri slanju, i trajno ga čuva u
  redu. Ponovno slanje istog događaja uvek nosi isti `eventId`, pa oblak odgovara `duplicate`.
- Redosled je po uređaju: gateway šalje strogo po lokalnom `localSeq` (rastući broj po gatewayu),
  jedan po jedan po narudžbi. Cloud-api ne gleda `occurredAt` za redosled (sat gatewaya laže),
  samo za prikaz i izveštaje, i odbija događaj sa `occurredAt` u budućnosti dalje od 5 minuta.
- Događaji različitih narudžbi mogu ići paralelno. Događaji iste narudžbe idu redom i gateway
  čeka odgovor pre sledećeg.

## 4. Verzija stavke

`baseRevision` je revizija narudžbe koju je gateway poslednju video od oblaka (isti
`expectedRevision` koji danas koriste `bump` i `PATCH :id/status`). Za KDS **nije uslov za
odbijanje**: stariji `baseRevision` sam po sebi ne odbija događaj, jer lokalna kuhinja ne može da zna novu
reviziju. Odbijaju samo pravila iz tačke 5. `baseRevision` služi za dijagnostiku i za odluku da li
gateway treba da povuče novi snimak.

## 5. Konflikti i odgovor oblaka

Oblak primenjuje isto što i živi `bumpItem` / `changeStatus`, u jednoj transakciji, bez izuzetaka za
offline poreklo. Odgovor je uvek 200 sa telom `{status, eventId, reason?, currentState?}`.

| Situacija u oblaku                                                                                     | Odgovor                                                                                        | Šta gateway radi                                                              |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Stavka već u ciljnom statusu (neko je bump-ovao u oblaku ili je ovo ponovljen događaj)                 | `accepted`, `reason: already_applied`                                                          | Briše iz reda. Ništa se ne piše dvaput.                                       |
| Stavka je dalje od cilja (u oblaku je `ready`, lokalno stiglo `preparing`)                             | `accepted`, `reason: superseded`                                                               | Briše iz reda, ne vraća unazad. Stanje ide napred, nikad nazad.               |
| Narudžba je `closed`, `voided` ili `cancelled`                                                         | `rejected`, `reason: order_closed`, `currentState`                                             | Briše iz reda, skida stavku sa lokalne table, beleži u dnevnik neslaganja.    |
| Stavka ili narudžba ne postoje ili pripadaju drugom tenantu/lokaciji                                   | `rejected`, `reason: not_found`                                                                | Isto kao gore. Nikad ne otkriva da postoji tuđa.                              |
| Prelaz nije dozvoljen (preskok `queued` → `ready` je dozvoljen samo ako ga živi `bumpItem` dozvoljava) | `rejected`, `reason: invalid_transition`                                                       | Briše iz reda, sinhronizuje snimak.                                           |
| Licenca istekla (stvarni istek)                                                                        | primenjuje se, kao `bump` posle isteka; suspendovana ili `NONE`: `rejected`, `reason: licence` | Za `licence` gateway **zadržava** događaj u redu i javlja vlasniku; ne briše. |
| Oblak privremeno ne radi                                                                               | HTTP 5xx ili timeout                                                                           | Ponavlja sa istim `eventId`, rastući razmak.                                  |

`rejected` je trajan odgovor (događaj se ne ponavlja). Jedini izuzetak je `licence`, koji je
prolazan: kad se licenca vrati, isti događaj se šalje ponovo.

## 6. Šta cloud-api vraća posle oporavka

1. Odgovor na poslednji događaj iz reda nosi `serverNow` i `snapshotRequired` (true ako je bilo
   ijednog `rejected` ili `superseded`).
2. Kad je red prazan, gateway zove postojeći `GET /sync/orders/:orderId/snapshot` za svaku narudžbu
   koja je imala odbijen događaj, a za ostale ne mora ništa.
3. Odbijeni događaji su vidljivi u oblaku (`sync_inbox_events` sa razlogom), da vlasnik vidi šta
   kuhinja nije uspela da sinhronizuje.

## 7. Šta ovaj ugovor ne radi

- Ne dozvoljava kreiranje stavki ni narudžbi preko KDS događaja (to je već
  `order.created.offline` i srodni tokovi, sa svojim pravilima).
- Ne uvodi nova prava za KDS terminal: isti `kds.bump_ticket`, isti tenant i lokacija iz
  kredencijala gatewaya, nikad iz tela događaja.
- Ne rešava istovremeni bump na dva KDS ekrana iste lokacije: to rešava lokalna tabla gatewaya
  (jedan pisac po stanici); u oblaku oba događaja ostaju `already_applied` ili `superseded`.

## 8. Otvorena pitanja za chat 3 i chat 6

- Da li gateway lokalno dozvoljava preskok `queued` → `ready` (živi `bumpItem` ga dozvoljava samo
  po svojoj tabeli prelaza; gateway mora koristiti istu).
- Koliko dugo gateway čuva `rejected` u lokalnom dnevniku neslaganja (predlog: 30 dana).
- Prikaz neslaganja na tabli (chat 6): stavka koja nestane jer je narudžba zatvorena u oblaku
  treba kratko obaveštenje, ne tiho nestajanje.
