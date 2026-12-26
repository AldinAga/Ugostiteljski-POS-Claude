# Gateway: podela racuna po stavkama (B2, gateway deo)

Spec: `docs/superpowers/specs/demo-and-split-gap-analysis.md` (grana `docs-demo-split-gap-analysis`), sekcija B i tabela B.6, red B2.
Odluka vlasnika 2026-12-18: podela po stavkama ide pre produkcije. Racun po osobi (B8) ceka knjigovodju i NIJE u ovom planu.

## Sta spec trazi od gatewaya

1. SQLite alokacije po stavkama uz `local_payments` (kolone i dogadjaj, gateway ide prvi).
2. Zbir stavki je `orders.total_minor`; novac je integer minor jedinice.
3. Jedan fiskalni racun sa vise tendera za sto. Gateway fiskal vec to radi: `fiscal-routes.ts` prima niz `payments` (tender + iznos) i odbija `PAYMENTS_TOTAL_MISMATCH`; ne cita `local_payments`. Nema izmene fiskala u ovom PR-u.
4. Oflajn: replay mora ostati bezbedan, prekoracenje se ne odbija u cloud sync-u (`enforceRemaining: false`).

## Sema (SQLite verzija 27)

Nova tabela, pa nije potreban ALTER korak (`CREATE TABLE IF NOT EXISTS` u `schema.sql`, `SCHEMA_VERSION` 26 -> 27):

```
local_payment_allocations(
  id TEXT PK,
  payment_id      -> local_payments(id),
  local_order_id  -> local_orders(id),
  order_item_id   -> local_order_items(id),
  amount_minor    INTEGER CHECK > 0,
  created_at,
  UNIQUE(payment_id, order_item_id))
```

Zasto tabela, a ne kolona u `local_payments`: jedno placanje pokriva vise stavki, a jedna stavka moze imati vise placanja (dve osobe dele jelo). Red u `local_payments` ostaje nepromenjen, pa stari redovi i adoptovana placanja (v15) nemaju alokacije i rade kao do sada.
Alokacije storniranog placanja ostaju radi revizije, ali se ne racunaju (join na `status = 'captured'`).

## Invarijante (sve u istoj SQLite transakciji kao INSERT placanja)

1. Ako placanje nosi alokacije, njihov zbir je tacno `amountMinor` (napojnica ne ulazi). Inace `ALLOCATION_MISMATCH`.
2. Svaki iznos je ceo broj > 0, stavka se u jednom placanju pominje jednom.
3. Stavka mora pripadati tom racunu i ne sme biti stornirana (`ALLOCATION_ITEM_INVALID`).
4. Po stavci vazi gornja granica kao u cloudu: alokacija preko preostalog iznosa stavke se odbija (409 ALLOCATION_EXCEEDS_ITEM); provera i upis su u istoj SQLite transakciji. Ruta GET /orders/:id/item-balances vraca {orderItemId, lineTotalMinor, allocatedMinor, remainingMinor}.
5. Postojeca zastita ostaje: ukupno placeno <= zbir stavki (`OVERPAYMENT`), zatvoren racun ne prima novac.
6. Izvedeno: kad sva zivih placanja nose alokacije i racun se zatvori (placeno == zbir stavki), svaka stavka je pokrivena do kraja. Test to dokazuje.
7. Storno stavke koja ima zivu alokaciju se odbija (`ITEM_HAS_PAYMENT`, prvo storniraj placanje); cloud bi ga odbio kao `item_paid_on_cloud`.
8. Idempotencija: isti `id` placanja je i dalje no-op (alokacije se ne upisuju drugi put, nema drugog outbox reda).

Mesovit nacin (neka placanja po iznosu, neka po stavkama) je dozvoljen; invarijanta 4 vazi samo za alokirani deo.

## Oflajn i sync

Alokacije putuju u istom `order.payment_recorded.offline` outbox redu (`allocations: [{orderItemId, amountMinor}]`), pa su atomicne sa placanjem i prezive restart. Polje je opciono, bez njega cloud pravi jednu alokaciju na ceo iznos kao do sada. Ids stavki su isti kao u cloudu (`clientItemId`).
Cloud strana (chat 9, drugi PR): `applyOrderPaymentRecordedOffline` treba da prosledi `allocations` u `capturePayment` (DTO vec ima `orderItemId`) i da validira zbir. Do tada cloud ignorise polje i belezi jednu alokaciju: novac je tacan, samo raspodela po stavkama nije u cloudu. Storno placanja salje isti dogadjaj kao ranije.

## API

`POST /orders/:id/payments` prima opciono `allocations`. Odgovor placanja vraca `allocations`; sazetak vraca `itemBalances` (po stavci: ukupno, alocirano) da kasa posle ponovnog ucitavanja zna sta je placeno.

## Otvoreno

- Cloud strana (zbir, `orderItemId` u sync dogadjaju): drugi PR, chat 9.
- Racun po osobi i raspodela poreza za stavku koju placaju dvoje: ceka knjigovodju (pitanje 3), B8.
- Kasa UI (izbor stavki): B3, chat 4.
- Zbir gatewaya (suma stavki) naspram cloud `orders.total_minor` nije proveren uzivo; ovde je gateway izvor istine za svoju zastitu.
- Fiskal: gateway ruta prima tendere u telu zahteva i ne cita `local_payments`; nije menjana i ovde nije posebno testirana.

## Preuzet racun (adopt)

Cloud snapshot vraca payments[].allocations samo za CAPTURED uplate (delimicno vracena uplata ne drzi stavku kao placenu), jedan zapis po stavci (dupli redovi iste stavke se sabiraju) i nikad red bez stavke. Gateway ih upisuje u local_payment_allocations posle stavki. Schema gateway-a je 32; zivi gateway na 31 dobija tabelu pri pokretanju (test nadogradnje u migrate.test.ts).
