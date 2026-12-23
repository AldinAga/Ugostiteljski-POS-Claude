# Sync inbox i KDS: merenje i predlozi indeksa

Ovo je predlog. Migraciju i izmenu `schema/index.ts` radi orkestrator po redu; ovde nema ni jednog ni drugog.

Merenje: `apps/cloud-api/scripts/bench-sync-kds.js` (seeduje scratch bazu, meri p50/p95, ispisuje EXPLAIN ANALYZE, svaki kandidat-indeks pravi sam, radi ANALYZE, meri ponovo i briše ga).

```
BENCH_PG_ADMIN_URL=postgres://postgres:postgres@localhost:5432/postgres BENCH_ORDERS=50000 node scripts/bench-sync-kds.js
node scripts/bench-sync-kds.js        # bez URL-a: PGlite (v18, nije zamena za CI)
```

Dataset: 3 stanice, 2% porudžbina otvoreno, ostalo zatvoreno, 20 stavki na svakoj desetoj porudžbini a 3 na ostalim, po 3 tiketa na porudžbinu, 2 inbox događaja na porudžbinu. Za 50.000 porudžbina to je 235.000 stavki, 150.000 tiketa i 100.000 inbox redova.

## Šta je izmereno i na čemu

- Pravi PostgreSQL 16.15 (lokalni servis, scratch baza koju skripta sama pravi i briše), Intel i5-8500T, Windows, Node 24.
- Mašina je u prvim prolazima bila preopterećena drugim agentima (oko 116 node procesa, CPU 100%). Klijentski p50/p95 u tim prolazima su zato nepouzdani: npr. `expo.tickets` 209 ms klijentski prema 2,4 ms koliko javlja server. Pouzdaniji su `Execution Time` i broj bafera iz EXPLAIN-a i oblik plana. Prolaz sa 5.000 porudžbina i `stale_ready` je radio na mirnijoj mašini.
- PGlite: dobijen je samo bazni prolaz sa 2.000 porudžbina (prekinut limitom vremena komande, kandidati nisu mereni). Ne koristi se za zaključke.
- Reprodukcija SQL-a je ručna (isti oblik kao drizzle), ne poziv servisa. `select *` je zadržan.

## 1. POST /sync/events (inbox)

Indeks `sync_inbox_events_tenant_event_idx (tenant_id, event_id)` već postoji i pokriva sve upite.

| upit                                                | 5.000 porudžbina (10k redova) p50 / p95 | 50.000 porudžbina (100k redova) p50 / p95 |
| --------------------------------------------------- | --------------------------------------- | ----------------------------------------- |
| provera `seen` (bump)                               | 0,35 / 0,48 ms                          | 0,49 / 0,66 ms                            |
| insert novi                                         | 0,79 / 1,90 ms                          | 0,86 / 1,23 ms                            |
| insert duplikat (conflict)                          | 0,36 / 0,60 ms                          | 0,35 / 0,46 ms                            |
| bump lookup (ticket item po `source_order_item_id`) | 0,66 ms                                 | 0,78 ms                                   |

EXPLAIN na 100k: `Index Scan using sync_inbox_events_tenant_event_idx`, 0,043 ms. Predlog: nema indeksa za dodavanje. Jedini rast je veličina tabele (nema retencije/čišćenja inbox-a); to nije izmereno kao problem i nije rešavano.

## 2. KDS

### Predlog A (preporučeno): listItems (`KdsService.listItems`)

Upit spaja `order_items` sa `orders`, filtrira po lokaciji i tenantu, sortira po `sent_at, created_at`, `limit 200`. Danas nema indeksa na tim kolonama, pa Postgres čita sve stavke tenanta i sortira ih (Parallel Seq Scan na 235.000 redova, pa top-N sort).

```sql
CREATE INDEX IF NOT EXISTS order_items_sent_idx
  ON order_items (sent_at, created_at);
CREATE INDEX IF NOT EXISTS order_items_status_sent_idx
  ON order_items (status, sent_at, created_at);
CREATE INDEX IF NOT EXISTS order_items_station_status_sent_idx
  ON order_items (kitchen_station, status, sent_at, created_at);
```

Izmereno na 50.000 porudžbina (PG 16.15, preopterećena mašina), p50 klijentski pre pa posle, i serverski EXPLAIN pre pa posle:

| upit                   | pre p50 / p95   | posle p50 / p95 | EXPLAIN Execution Time pre -> posle |
| ---------------------- | --------------- | --------------- | ----------------------------------- |
| items bez filtera      | 5945 / 18302 ms | 22,6 / 43,4 ms  | 7730 -> 0,70 ms                     |
| items `status='sent'`  | 1511 / 4121 ms  | 16,1 / 48,6 ms  | 8482 -> 0,56 ms                     |
| items stanica + status | 2660 / 16384 ms | 110 / 223 ms    | 6240 -> 0,73 ms                     |

Na 5.000 porudžbina (mirniji prolaz): 88,9 -> 11,2 ms, 22,1 -> 10,3 ms, 36,0 -> 17,4 ms (p50).

Plan posle: `Index Scan using order_items_sent_idx` sa `limit`, pa `orders_pkey` po 44 reda. Napomena: ako kontroler uvek šalje i `status`, dovoljan je drugi ili treći indeks; prvi služi pozivu bez filtera. Tri indeksa su gornja granica; izbor ostaje orkestratoru. Cena je upis: svaka izmena stavke koja menja `status` ili `sent_at` ažurira još indekse (nije mereno).

### Nalaz B (nije indeks): board raste sa istorijom ako se tiketi nikad ne zatvaraju

`getBoard` bira tikete stanice sa statusom `queued, preparing, partially_ready, ready`. Iz koda sam našao samo upise `production_tickets.status` iz `kds.service.ts` (bump) i `order.service.ts` (izvedeni status), i oba izvode status iz stavki; stavka u `ready` nema dalji prelaz. Nisam našao putanju koja tiket postavlja na `completed`. Ako je to tačno, svaki završen tiket ostaje `ready` zauvek, a board ga učitava (pa tek onda filtrira po statusu porudžbine u aplikaciji). Nisam proverio end-to-end na pravom toku.

What-if (`BENCH_STALE_READY=1`: zatvorene porudžbine ostavljaju tikete u `ready`), 5.000 porudžbina, p50 / p95:

| upit                                       | stanje 'completed'        | stale 'ready'              |
| ------------------------------------------ | ------------------------- | -------------------------- |
| board.tickets                              | 2,1 / 3,6 ms (100 tiketa) | 86 / 130 ms (5.000 tiketa) |
| board.total (tiketi + porudžbine + stavke) | 7,7 ms                    | 468 / 1287 ms              |

Indeks ne pomaže: partial indeks `production_tickets (station_id) WHERE status IN (...)` je dao 86 -> 82 ms (board.tickets) i 468 -> 391 ms (board.total), u granicama šuma, jer su ti redovi stvarno u skupu. Predlog je izmena koda: postaviti `completed` kad se porudžbina zatvori/plati, ili u `getBoard` spojiti sa `orders` i filtrirati status porudžbine u SQL-u. To je odluka orkestratora/vlasnika modula.

### Nije potreban indeks

- `getBoard` tiketi: koristi `production_tickets_station_status_idx` (Bitmap Index Scan, 0,43 ms na 1.000 tiketa).
- `getExpo` porudžbine: koristi `orders_status_idx (location_id, status)`, 1,1 ms. Probani `orders (tenant_id, location_id, status)` nije ništa promenio u planu (i dalje isti Bitmap Index Scan po `orders_status_idx`).
- `getExpo` tiketi po `source_order_id = ANY(...)`: sa 1.000 otvorenih porudžbina (2% od 50.000) planer bira Seq Scan na 150.000 tiketa (146 ms) iako `production_tickets_order_idx` postoji. Sa 100 otvorenih (5.000 porudžbina) 2,4 ms. To je posledica veličine liste, ne nedostatka indeksa; relevantno samo ako lokacija ima hiljade istovremeno otvorenih porudžbina.

## Šta nije proverano

- Ne CI-jev PG 16 u kontejneru nego lokalni PG 16.15; ne pravi hardver restorana; ne istovremeni upisi.
- Nije mereno HTTP/ORM opterećenje, samo SQL.
- Nije mereno koliko indeksi usporavaju upise ni koliko zauzimaju.
- Tvrdnja iz Nalaza B (tiket nikad ne postaje `completed`) je iz čitanja koda.
