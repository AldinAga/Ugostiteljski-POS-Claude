# COGS po prosečnoj nabavnoj ceni (normativi) — Design

**Status:** dizajn za odobrenje vlasnika. Bez produkcionog koda; ovaj dokument je jedini izlaz.
Odluka vlasnika: COGS (cena koštanja prodate robe) koristi **ponderisanu prosečnu nabavnu cenu u
trenutku prodaje**, računatu kroz normative (recepte, `product_ingredients`).
Osnova: `origin/master` @ `35792c81` (pročitano 2026-12-13). Svaka tvrdnja o postojećem kodu ima
`fajl:linija` na toj grani; što nije proveravano je označeno **[NEPROVERENO]**. Identifikatori u
kodu ostaju na engleskom.

Skraćenice putanja: `SCHEMA` = `apps/cloud-api/src/database/schema/index.ts`,
`INV` = `apps/cloud-api/src/modules/inventory/inventory.service.ts`,
`AN` = `apps/cloud-api/src/modules/analytics/analytics.service.ts`,
`SC` = `apps/cloud-api/src/modules/analytics/standard-cost.ts`.

## 1. Zatečeno stanje (proveriti pre svega ostalog)

Najvažnije: **većina sirovina za ovo već postoji, ali COGS danas NIJE prosečna cena i NIJE snimak.**

| Šta | Dokaz |
|---|---|
| `inventory_levels.average_cost_minor integer NOT NULL DEFAULT 0`, po (warehouse, inventory_product) | `SCHEMA:1727`; jedinstven indeks `SCHEMA:1734` |
| `inventory_movements.unit_cost_minor integer NOT NULL DEFAULT 0`, kvantitet `numeric(20,6)` sa predznakom | `SCHEMA:1758-1759` |
| Enum `inventory_movement_type` sadrži `recipe_use` i `sale_out`, `return_in`, `wastage` | `SCHEMA:1556-1569` |
| `recipe_use` se **nigde ne piše** u kodu (jedino enum + migracija 0003:2) | git grep, 0 pogodaka van `SCHEMA:1567` |
| Normativ = `product_ingredients(product_id, inventory_product_id, quantity_per_unit numeric(20,6), unit_of_measure_id, …)`, unique (product, inventory_product) | `SCHEMA:1983-2013` |
| Normativ se menja **na mestu** (`onConflictDoUpdate`) | `INV:1135-1195` (upsert na `INV:1181`) |
| Težinski prosek se računa u `applyLevelDelta`: samo za ulaz sa cenom; ako je `quantity_on_hand <= 0`, nova cena ulaza važi u celosti; izlaz ne dira prosek | `INV:572-631` (CASE na `INV:607-617`) |
| `applyLevelDelta` je jedan upsert sa SQL-inkrementom, ne read-modify-write → atomičan po redu nivoa | `INV:565-567`, `INV:594-597` |
| Potrošnja pri prodaji: `consumeForOrder`, poziva se iz `closeOrderIfFullyPaid` u istoj transakciji | `INV:856-952`; `close-order.ts:116` |
| `consumeForOrder` piše pokret tipa **`sale_out`** sa `unitCostMinor = inventory_products.default_cost_minor` (**standardna**, ne prosečna cena) | `INV:934-936`, izvor `INV:911` |
| Idempotentnost `consumeForOrder` je **check-then-act** (SELECT postoji li pokret sa `reference_type='order'`), ne claim | `INV:862-873` |
| Stavka se bira `status <> 'voided'`; poništavanje stavke moguće samo na otvorenom računu, pa poništena stavka nikad nije potrošena | `INV:899-901`; `order.service.ts:911-915` |
| Skladište se bira kao **prvo aktivno** skladište lokacije, bez ORDER BY | `INV:875-885` |
| Recept bez normativa ili bez skladišta = tihi no-op (namerno, da plaćanje ne padne) | `INV:842-849`, `INV:886`, `INV:904`, `close-order.ts:112-115` |
| `product_ingredients.unit_of_measure_id` postoji, ali `consumeForOrder` ga ignoriše (koristi `quantityPerUnit` kao baznu jedinicu) | `SCHEMA:1997` vs `INV:926` |
| Storno plaćanja (`voidPayment`) vraća novac/kasu, **ne dira zalihe** | `payment.service.ts:1157-1257` (nema poziva inventory) |
| Nigde se ne piše `return_in`/vraćanje zaliha pri storno/refundu | git grep: `return_in` samo u enumu `SCHEMA:1559` |
| Fiskalni Refund se u cloudu samo **preslikava** (`fiscal_documents`, `TRANSACTION_TYPES = ['Sale','Refund']`) bez efekta na zalihe | `fiscal-mirror.service.ts:23`, `:78` |
| Offline replay: gateway šalje `order.payment_recorded.offline` → cloud plaćanje → `closeOrderIfFullyPaid` → `consumeForOrder`; dedup je `sync_inbox_events` unique (tenant, event_id) | `sync.service.ts:282-296`; `SCHEMA:282-304` |
| Gateway nema nikakav kod za zalihe / prosečnu cenu | git grep `inventory_levels|average_cost|consumeForOrder` u `apps/site-gateway`: 0 pogodaka |
| `order_items`: `quantity integer`, `line_total_minor integer`, `status`, `voided_at`, `product_id` nullable | `SCHEMA:778-806` |
| `orders`: `tenant_id`, `location_id`, `employee_id`, `business_date varchar(10)`, `closed_at`; **nema** kolonu smene/kasa-sesije | `SCHEMA:715-754` |
| `payments`: `cash_session_id` (nullable, bez FK), `status`, `captured_at` | `SCHEMA:913-947` |
| `cash_sessions` (smena kase: employee, open/close) i `shifts` (clock-in/out radnika) su dve različite stvari | `SCHEMA:971-1012`, `SCHEMA:1239-1275` |
| `warehouses.location_id` je **nullable** | `SCHEMA:1625` |
| Već postoji izveštaj `GET analytics/margin-by-item` (standardna cena, **preračunava se iz trenutnog recepta i trenutne `default_cost_minor`** pri svakom pozivu) | `analytics.controller.ts:100`; `AN:969-1075`; `SC:1-98` |
| Taj izveštaj nikad ne daje 0 za nepoznat trošak (`cogsMinor: null` + razlog + `coverage`) — ovo je dobro i zadržavamo | `AN:1044-1052`, `SC:54-78`, `AN:173-189` |
| `salesByItem` (osnova margine) broji stavke svih ne-poništenih računa, uključujući **otvorene** — a trošak se knjiži tek pri zatvaranju | `AN:294-312`, predikati `AN:1135-1148` |
| `purchasePriceVariance` koristi samo `purchase_in`, po lokaciji i vremenskoj zoni lokacije — uzor za SQL bucketing | `AN:1088-1133` |
| Poslednja migracija je `0055`, ručno vođen `meta/_journal.json` (idx 55) | `migrations/meta/_journal.json`, `0053_cash_movement_idempotency.sql` kao uzor za idempotency ključ |

Posledica: današnja margina se **retroaktivno menja** kad se promeni `default_cost_minor` ili recept.
Ovo je upravo ono što odluka vlasnika zabranjuje (snimak u trenutku prodaje, nikad preračunat).

## 2. Cilj i neciljevi

**Cilj.** Za svaku prodatu stavku računa koja je zatvorena, u istoj transakciji u kojoj se zatvara,
zabeležiti nepromenljiv snimak troška: koliko je koštalo svako sirovinsko sastojak po prosečnoj
nabavnoj ceni **u tom trenutku**, i iz toga trošak stavke. Svi izveštaji marže čitaju snimke.

**Neciljevi.** FIFO/LIFO slojevi; promena načina obračuna prosečne cene pri prijemu (ostaje
`applyLevelDelta`); porez/PDV u trošku; više valuta; popravka poslovne logike izvan COGS-a.

## 3. Odluke

### 3.1 Snimak pri prodaji (zahtev 1)

Snimak se piše u `consumeForOrder` (isti `tx` kao zatvaranje računa, kao i danas), **jedan red po
(stavka računa, sirovina)** plus po jedan red „zaglavlja” po stavci računa. Za svaku sirovinu:

1. Zaključati i umanjiti nivo jednom naredbom (`applyLevelDelta`, izlazna grana) i iz `RETURNING`
   uzeti `quantity_on_hand` posle i `average_cost` (izlaz ne menja prosek, pa je vrednost posle
   jednaka vrednosti pre, `INV:601-604`). Prosek koji se snima je onaj koji je red nivoa imao u
   istoj serijalizovanoj tački kao i umanjenje — nema prozora između „čitanja cene” i „pisanja
   zalihe”.
2. Upisati pokret zaliha sa `unit_cost_minor` = zaokružen snimljeni prosek (kompatibilnost sa
   `SUM(quantity*unit_cost_minor)` upitima) i `reference_type='order'`, `reference_id=orderId`.
3. Upisati red snimka (tabela `order_item_cogs_lines`, vidi 5.2) sa tačnom jediničnom cenom u
   mikro-minor jedinicama (3.5), količinom potrošnje i izvorom cene (`cost_basis`).

Tip pokreta: **predlog je zadržati `sale_out`** (već ga čitaju postojeće provere
`INV:838` i nema potrebe za migracijom podataka), a `recipe_use` ostaviti za potrošnju recepta
van prodaje (priprema, poluproizvod). Vlasnik je pomenuo `recipe_use` — to je pitanje Q1; snimak
živi u novoj tabeli pa tip pokreta ne utiče na tačnost izveštaja, samo na ljudsku čitljivost.

Izveštaji ne smeju da čitaju `inventory_movements.unit_cost_minor` kao izvor COGS-a (integer, zaokružen
po jedinici, vidi 3.5); izvor istine je `order_item_cogs_lines`.

### 3.2 Storno / refund / void (zahtev 2)

Pravilo: **COGS se uvek poništava po originalnom snimku, nikad po trenutnoj ceni.**

- Nova redovi tipa `kind='reversal'` u istim tabelama, sa negativnim iznosima i vezom
  `reverses_id` na originalni red. Original se nikad ne menja.
- Poništavanje stavke pre zatvaranja računa: ništa za poništiti (zaliha i snimak ne postoje,
  `INV:899-901`).
- Storno/refund zatvorenog računa: za svaki originalni red napraviti reversal u istoj
  količini i po istoj jediničnoj ceni. Delimičan refund = reversal samo za izabrane stavke i
  količine; zbir reversal količina po originalu ne sme preći originalnu (CHECK + zaključan red).
- Ishod robe (`disposition`), po zahtevu vlasnika (Q3):
  - `restocked`: pokret `return_in` po **snimljenoj** ceni preko `applyLevelDelta` (ulaz sa cenom → ulazi
    u težinski prosek kao nabavka po staroj ceni; prihvaćena posledica);
  - `written_off`: zalihe se ne diraju (već su umanjene pri prodaji); trošak se iz COGS-a prebacuje u
    zaseban „otpis po stornu” prikaz. Predlog za hranu: podrazumevano `written_off`, jer vraćeno jelo
    ne ide na zalihu.
- Idempotentnost: reversal ima `reversal_key` (npr. id fiskalnog storno dokumenta, kao u migraciji
  `0053`), unique (tenant_id, reversal_key). Ponovljen storno vraća originalni reversal.
- **Praznina:** danas ne postoji poziv iz storno/refund toka u zalihe (tabela u 1). Storno koji se
  desi preko `voidPayment` na zatvorenom računu (sync putanja, `payment.service.ts:1146-1156`) poništava samo novac
  jer je račun ostao zatvoren, ne stavke. Dok ne postoji događaj „refund stavki” (Q4), COGS reversal
  se pokreće samo ručnom/administrativnom radnjom ili punim stornom računa. **[NEPROVERENO]**
  da li tok fiskalnog Refunda iz `2026-12-08-fiscal-mirror-and-refund-flows-design.md` već nosi
  spisak stavki do clouda; `fiscal-mirror.service.ts` ga trenutno samo preslikava.

### 3.3 Stavke bez normativa (zahtev 3)

Politika: **eksplicitno, vidljivo, nikad nula.**

- Stavka bez ijednog reda u `product_ingredients` (ili sa `product_id IS NULL`, slobodan tekst)
  dobija red zaglavlja sa `cost_status='no_recipe'`, `cogs_minor = NULL`. Nema pokreta zaliha
  (kao danas, `INV:904`), ali **mora postojati red snimka** da bi izveštaj mogao da ga prebroji.
- Sirovina bez upotrebljive cene (prosek `<= 0` i `default_cost_minor <= 0`): red linije sa
  `cost_basis='none'`, a zaglavlje `cost_status='ingredient_without_cost'`, `cogs_minor = NULL`.
  Isto pravilo kao `SC:54-78`: nula je nedostajuća cena, ne trošak.
- Izveštaj uvek vraća `coverage` (zadržati oblik iz `AN:173-189`) i dodatno brojeve po statusu:
  koliko prihoda je pokriveno `costed`, `estimated` (3.4), `no_recipe`, `ingredient_without_cost`,
  i `legacy` (3.7). Zbir marže je zbir samo pokrivenog dela, a to piše uz broj.
- Nema novog „podrazumevanog” troška (npr. procenat prodajne cene) bez odluke vlasnika (Q5).

### 3.4 Negativne zalihe (zahtev 4)

Danas prodaja nikad ne staje zbog zaliha (`INV:848-849`) — to se ne menja.

- Cena za prodaju iz zalihe koja je `<= 0` ili ne dovoljna: koristi se **poslednji poznati prosek**
  koji nivo i dalje nosi (izlaz ga ne menja, `INV:601-604`), `cost_basis='average_negative_stock'`,
  zaglavlje `cost_status='estimated'`. Cena je procena jer prava nabavna cena tog dela nije poznata.
- Ako nivo ne postoji (prva ikada operacija je prodaja): upsert ga sada pravi sa
  `average_cost_minor = costMinor ?? 0` (`INV:582-593`). Novo pravilo: fallback na
  `default_cost_minor`, `cost_basis='standard_fallback'`, `cost_status='estimated'`; ako je i to `<= 0`
  → `none` (3.3).
- Prosek se **ne** koriguje unazad kad stigne prijem. Postojeće pravilo ostaje: kad je
  `quantity_on_hand <= 0`, nova nabavna cena postaje prosek u celosti (`INV:610`). Snimljene
  procene se ne revidiraju (snimak je nepromenljiv); razliku vidi izveštaj nabavnih varijansi.
- Odluka za vlasnika: da li procena ide u marža ili van nje (Q6). Predlog: u maržu, ali obeleženo i
  sa zasebnim brojem u `coverage`.

### 3.5 Zaokruživanje i novac (zahtev 6, prvi deo)

- Novac je celobrojan u minor jedinicama, nikad `float`/`double`. Količine su `numeric`.
- **Problem preciznosti:** `average_cost_minor` je `integer` po baznoj jedinici (`SCHEMA:1727`). Za jeftine
  sastojke u sitnoj jedinici (npr. gram kafe, 0,4 minor) ceo broj gubi cenu: `0 × 1000 = 0`. Isti
  problem je već dokumentovan u `SC:34-39`. Predlog (Q7): nova kolona
  `inventory_levels.average_cost_micro bigint` = prosek u 1e-6 minor, **izvor istine**; stari
  `average_cost_minor` ostaje kao zaokružen izvedeni (backward-compat za `AN:1952-1955`, UI).
  `applyLevelDelta` računa prosek u `numeric`, čuva `micro`, a `minor = ROUND(micro / 1e6)`.
- Trošak linije sirovine: `cost_micro = ROUND(quantity_consumed * unit_cost_micro)` (bigint, polu-gore,
  jedno zaokruživanje po liniji sirovine).
- Trošak stavke: `cogs_minor = ROUND_HALF_UP(SUM(cost_micro) / 1e6)`, **jedno zaokruživanje po redu
  računa**, isto mesto zaokruživanja kao `lineCogsMinor` (`SC:96-98`) i kao porez po liniji.
- Period/smena/lokacija: `SUM(order_item_cogs.cogs_minor)` — zbir već celobrojnih vrednosti.
  Ne sabira se `cost_micro` pa deli (inače se zbir razilazi sa prihodom po liniji).
- Količina sirovine = `quantity_per_unit * order_items.quantity` (`INV:926`), `numeric(20,6)`.
  Preporuka: računati u SQL `numeric`, ne u JS `number`. **[NEPROVERENO]** konverzija jedinica:
  `unit_of_measure_id` na recepturi se ignoriše (tabela u 1); pretpostavka je da je `quantity_per_unit`
  u baznoj jedinici sirovine. Ako se to ne garantuje, snimak bi bio pogrešan — Q8.

### 3.6 Konkurentnost i idempotentnost (zahtev 6, drugi deo)

- **Težinski prosek i pokret zaliha su jedna atomična celina.** Već su u istoj transakciji i
  `applyLevelDelta` je jedan upsert; ostaje tako. Snimak se **ne sme** čitati odvojenim SELECT-om
  pre upisa (to bi bio check-then-write). Cena se uzima iz `RETURNING` iste naredbe koja umanjuje zalihu.
- **Claim umesto provere.** Umesto `SELECT postoji pokret` (`INV:862-873`) uvodi se claim:
  `INSERT INTO order_item_cogs (...) ON CONFLICT (tenant_id, order_item_id) WHERE kind='sale' DO NOTHING
  RETURNING id` kao prvi korak po stavci; nema reda → stavka je već obrađena, preskoči (ni zaliha ni
  snimak). Zaglavlje se kreira sa `cost_status='pending'` i dopunjuje u istoj transakciji; transakcija
  koja pukne ne ostavlja ništa.
  Danas pravo štiti i `closeOrderIfFullyPaid` (jedan pozivalac dobija red, `close-order.ts:65-103`);
  novi unique je drugi, tvrdi sloj odbrane (replay, ručni pozivi, budući pozivaoci).
- **Redosled zaključavanja.** `consumeForOrder` danas iterira stavke i sirovine redom unosa
  (`INV:906-951`); dva računa sa istim sastojcima u različitom redosledu mogu doći u deadlock
  na redovima `inventory_levels`. Predlog: pre petlje sabrati potrošnju po `inventory_product_id`
  i obrađivati sortirano po `inventory_product_id`.
- **Offline replay.** Gateway ne računa trošak (nema koda, tabela 1); sve se dešava u cloudu pri
  prijemu `order.payment_recorded.offline`. Dedup je `sync_inbox_events` (tenant, event_id) i
  claim iz prethodne tačke, pa ponovno isporučen događaj ne duplira potrošnju niti snimak.
  Posledica koju treba prihvatiti (Q9): prosek je zavistan od redosleda; račun prodat u 12:00 a
  primljen u cloud u 15:00 koristi prosek na koji ga cloud serijalizuje, ne prosek iz 12:00. Snimak
  je od tada nepromenljiv. `occurred_at` pokreta treba da bude `orders.closed_at`, ne `new Date()`
  (`INV:940` danas koristi `new Date()`), da bi se izveštaj po vremenu slagao sa prihodom.
- Reversal (3.2) koristi isti obrazac claim-a preko `reversal_key`.

### 3.7 Promena normativa (zahtev 5)

- Snimak sadrži **kopiju** `quantity_per_unit` i cene za svaku liniju; istorijski redovi ne zavise od
  trenutnog stanja `product_ingredients` ni `inventory_products.default_cost_minor`.
  Zato je izmena na mestu (`INV:1181`) bezbedna za istoriju i **posebna tabela verzija recepta nije
  potrebna** za tačnost COGS-a.
- Opciono (Q10): `order_item_cogs.recipe_hash` (hash kanonskog spiska linija) da bi se u izveštaju
  videlo koje prodaje su koristile koji normativ. Bez tabele verzija; jeftino i dovoljno za reviziju.
- Brisanje sirovine/proizvoda: FK u snimku koristi `ON DELETE SET NULL` za `product_id` i
  `RESTRICT` ne za `inventory_product_id`, već se čuvaju i **nazivi** (`product_name`,
  `inventory_product_name`) u snimku, jer izveštaj mora da radi i posle brisanja šifarnika
  (`order_items.product_id` je već `set null`, `SCHEMA:785`).
- Pre-cutover prodaje (pre uvođenja snimka): `inventory_movements.unit_cost_minor` na starim
  `sale_out` redovima jeste snimak **standardne** cene tog trenutka (`INV:936`), ali veza na stavku
  je samo u tekstu beleške (`INV:939`). **Ne backfill-ovati**; izveštaj ih prikazuje kao
  `cost_status='legacy'` iz postojećeg `marginByItem` izračuna uz jasnu oznaku (Q11).

## 4. Izveštaji (zahtev 7)

**Definicije.** Sve vrednosti u minor jedinicama, samo **zatvoreni** računi sa snimkom.

- `revenue_minor` = `SUM(order_items.line_total_minor)` za ne-poništene stavke (ista definicija kao
  `AN:294-312`), ali ograničeno na račune koji imaju red snimka — inače se u prihod uračunaju otvoreni
  računi bez troška (`AN:1135-1148` ne filtrira po statusu zatvoren).
- `cogs_net_minor` = `SUM(cogs_minor)` po `kind IN ('sale','reversal')` (reversal je negativan).
- `margin_minor` = `revenue_minor − cogs_net_minor`, **samo nad redovima gde je `cogs_minor` poznat**;
  `margin_pct_bps` = `margin_minor * 10000 / revenue_known_minor` (celobrojno, bazni poeni).
- Uvek se vraća `coverage` sa razlogom isključenja (3.3) i brojem procena (3.4).

**Izvorne tabele (SQL nivo).** `order_item_cogs` (zaglavlje, ima `business_date`, `location_id`,
`cash_session_id`, `employee_id`, `product_id`, `cogs_minor`, `cost_status`), `order_items`
(prihod; join po `order_item_id`), `orders` (status/`closed_at`; samo za proveru), `cash_sessions`
(smena kase), `locations` (vremenska zona). Linije `order_item_cogs_lines` služe za raščlanu po
sirovini, ne za zbirove.

| Izveštaj | Grupisanje | Napomena |
|---|---|---|
| Po artiklu | `order_item_cogs.product_id` (+ ime iz snimka) | zamenjuje `margin-by-item` (`analytics.controller.ts:100`), isti oblik odgovora |
| Po smeni | `order_item_cogs.cash_session_id` | „smena” = **smena kase** (`cash_sessions`), ne `shifts` radnika; Q12. Računi bez `cash_session_id` idu u red „bez smene” |
| Po lokaciji | `order_item_cogs.location_id` | isto što `orders.location_id`, denormalizovano |
| Po periodu | `order_item_cogs.business_date` (`varchar(10)`, kao `orders.business_date`) | bucket po poslovnom danu lokacije, ne UTC; `from/to` kao `AN:1135-1148` |

**Scoping.** Svaki upit obavezno ima `tenant_id = :t AND location_id = :l` na `order_item_cogs`
**i** na svakoj spojenoj tabeli (poenta iz `AN:1005-1009`: join na drugu tabelu stanara ne sme da
donese tuđ red). Tenant dolazi iz autentifikacije, nikad iz upita. **[NEPROVERENO]** komentar uz
`AN` kaže da neki filteri tretiraju tenant kao opcioni dok `marginByItem` zahteva
(`analytics.controller.ts:283`); novi izveštaji moraju tenant tretirati kao obavezan.

## 5. Analiza praznina (zahtev 8)

### 5.1 Postojeće i šta se menja

| Postojeće | Gde | Promena |
|---|---|---|
| `inventory_levels.average_cost_minor` | `SCHEMA:1727` | ostaje kao izvedeni zaokruženi prikaz; izvor istine postaje `average_cost_micro` (5.2) |
| `inventory_movements.unit_cost_minor` | `SCHEMA:1759` | ostaje; za potrošnju se piše snimljeni prosek (zaokružen), ne `default_cost_minor` (`INV:936`) |
| `applyLevelDelta` | `INV:572-631` | vraća i `average_cost_micro`; računa prosek u `numeric` i upisuje `micro`; izlazna grana neizmenjena |
| `consumeForOrder` | `INV:856-952` | claim po stavci, snimak linija, sortiran redosled, fallback politika, `occurred_at = closed_at` |
| `recipe_use` enum | `SCHEMA:1567` | bez izmene enuma; odluka Q1 koji tip piše potrošnja pri prodaji |
| `product_ingredients` | `SCHEMA:1983-2013` | bez izmene šeme; `unit_of_measure_id` ignorisan (`INV:926`) → Q8 |
| `closeOrderIfFullyPaid` | `close-order.ts:80-118` | bez izmene; samo mora preneti vreme zatvaranja i (Q12) kasa-sesiju |
| `voidPayment` / refund tok | `payment.service.ts:1157-1257` | nema COGS reversal; dodati poziv `reverseCogs` kad postoji događaj stavki (3.2) |
| `AN.marginByItem` | `AN:969-1075` | prelazi na `order_item_cogs`; stari izračun ostaje samo za `legacy` |
| `standard-cost.ts` | `SC:1-98` | pravila „nula = nedostaje” se prenose; `lineCogsMinor` se koristi za legacy |
| `idempotency_keys`, `sync_inbox_events` | `SCHEMA:253-304` | koriste se kao što jesu |

### 5.2 Nedostaje (tabele i kolone)

**Nova tabela `order_item_cogs`** (zaglavlje snimka, jedan red po stavci računa i vrsti):

| Kolona | Tip | Napomena |
|---|---|---|
| `id` | `uuid` PK | default random |
| `tenant_id` | `uuid NOT NULL` → `tenants` CASCADE | |
| `location_id` | `uuid NOT NULL` → `locations` RESTRICT | |
| `order_id` | `uuid NOT NULL` → `orders` | |
| `order_item_id` | `uuid NOT NULL` | bez FK-a koji briše snimak; `ON DELETE` RESTRICT |
| `kind` | `varchar(10) NOT NULL` | `'sale'` / `'reversal'`, CHECK |
| `reverses_id` | `uuid NULL` → samo-referenca | CHECK: `kind='reversal'` ⇔ NOT NULL |
| `reversal_key` | `varchar(100) NULL` | idempotency za storno |
| `disposition` | `varchar(20) NULL` | `restocked` / `written_off`, samo za reversal |
| `product_id` | `uuid NULL` | `ON DELETE SET NULL` |
| `product_name` | `varchar(255) NOT NULL` | kopija |
| `quantity_sold` | `integer NOT NULL` | kopija `order_items.quantity` (negativno za reversal) |
| `business_date` | `varchar(10) NOT NULL` | iz `orders.business_date` |
| `employee_id` | `uuid NULL` | prodavac |
| `cash_session_id` | `uuid NULL` | smena kase (Q12) |
| `cost_status` | `varchar(30) NOT NULL` | `pending`, `costed`, `estimated`, `no_recipe`, `ingredient_without_cost`; CHECK |
| `cogs_minor` | `bigint NULL` | NULL = nepoznato, nikad 0; negativno za reversal |
| `recipe_hash` | `varchar(64) NULL` | opciono, Q10 |
| `occurred_at` | `timestamptz NOT NULL` | `orders.closed_at` |
| `created_at` | `timestamptz NOT NULL DEFAULT now()` | |

Indeksi: unique (`tenant_id`, `order_item_id`) `WHERE kind='sale'`; unique (`tenant_id`,
`reversal_key`) `WHERE reversal_key IS NOT NULL`; (`tenant_id`, `location_id`, `business_date`);
(`tenant_id`, `cash_session_id`); (`tenant_id`, `product_id`, `business_date`).

**Nova tabela `order_item_cogs_lines`** (po sirovini):

| Kolona | Tip | Napomena |
|---|---|---|
| `id` | `uuid` PK | |
| `tenant_id` | `uuid NOT NULL` | scoping bez join-a |
| `cogs_id` | `uuid NOT NULL` → `order_item_cogs` CASCADE | |
| `inventory_product_id` | `uuid NULL` → `inventory_products` SET NULL | |
| `inventory_product_name` | `varchar(255) NOT NULL` | kopija |
| `warehouse_id` | `uuid NULL` | |
| `movement_id` | `uuid NULL` → `inventory_movements` SET NULL | veza na pokret |
| `quantity_consumed` | `numeric(20,6) NOT NULL` | `quantity_per_unit * quantity_sold`, znak kao pokret |
| `quantity_per_unit` | `numeric(20,6) NOT NULL` | kopija normativa u trenutku prodaje |
| `unit_cost_micro` | `bigint NULL` | NULL kad je `cost_basis='none'` |
| `cost_basis` | `varchar(30) NOT NULL` | `average`, `average_negative_stock`, `standard_fallback`, `none`; CHECK |
| `stock_after` | `numeric(20,6) NULL` | zaliha posle umanjenja, za reviziju negativnih |
| `cost_micro` | `bigint NULL` | `ROUND(quantity_consumed * unit_cost_micro)` |

**Nova kolona:** `inventory_levels.average_cost_micro bigint NOT NULL DEFAULT 0` (Q7).
Backfill pri migraciji: `average_cost_minor::bigint * 1000000`.

**Nepotrebno (namerno bez):** tabela verzija recepta, nova vrsta pokreta, izmena `orders`.

### 5.3 Plan migracija (ručno pisane, bez `drizzle generate`)

Obrazac iz `0053_cash_movement_idempotency.sql`: `IF NOT EXISTS`, `--> statement-breakpoint`, ručan unos u
`meta/_journal.json` (sledeći `idx` 56). Sve aditivno, bez zaključavanja velikih tabela.

1. `0056_inventory_levels_average_cost_micro.sql` — `ALTER TABLE inventory_levels ADD COLUMN IF NOT
   EXISTS average_cost_micro bigint NOT NULL DEFAULT 0;` zatim `UPDATE ... SET average_cost_micro =
   average_cost_minor::bigint * 1000000 WHERE average_cost_micro = 0 AND average_cost_minor <> 0;`
   (jednokratno, idempotentno). Odluka da li je potrebno batch-ovanje zavisi od broja redova
   **[NEPROVERENO]**.
2. `0057_order_item_cogs.sql` — obe tabele, CHECK-ovi (`kind`, `cost_status`, `cost_basis`,
   `reversal ⇒ reverses_id`), indeksi i parcijalni unique indeksi iz 5.2. Bez backfill-a (3.7).
3. Šema u `SCHEMA` (Drizzle) i `_journal.json` ažurirati ručno u istoj PR-i. Koristiti
   `/create-migration` skill repoa. Provera: lokalni build + e2e na NAS stagingu (nema lokalnog
   Postgresa, isti razlog kao u `SC:6-7`).
4. Cutover: bez feature flaga potrebna je odluka (Q11); predlog je zapis `cogs_snapshots_from`
   (datum prve linije snimka) da izveštaj zna granicu `legacy`/snimak.

### 5.4 Testovi koji dokazuju svojstva (ne implementacija)

Pošto je ovo tim koji se bavi lažno-zelenim testovima (`test-vacuity-auditor`), svaki test mora imati
negativnu kontrolu: (a) promena `default_cost_minor` i recepta posle prodaje ne menja snimljeni
`cogs_minor`; (b) dva simultana `closeOrderIfFullyPaid` daju tačno jedan snimak; (c) prijem koji stigne
između dve prodaje menja prosek samo za drugu prodaju; (d) reversal vraća tačno originalni iznos
i posle promene proseka; (e) ponovljen `reversal_key` ne pravi drugi red; (f) stavka bez recepta daje
`NULL`, nikad `0`, i broji se u `coverage`; (g) tuđi tenant ne vidi redove (`tenant-isolation-reviewer`).

## 6. Rizici

- **Veliki:** `average_cost_minor` kao `integer` po sitnoj jedinici tiho gubi cenu (3.5). Bez Q7
  margine jeftinih sastojaka biće sistematski previsoke.
- **Veliki:** sve što danas „radi” oko refunda ne vraća zalihe ni trošak (tabela 1). Margina posle
  refunda će do uvođenja 3.2 biti previsoka za iznos refundiranih stavki.
- **Srednji:** izbor skladišta (`INV:875-885`) je nedeterminističan ako lokacija ima više aktivnih
  skladišta; snimak bi se vezao za proizvoljno. Potrebno pravilo (Q13).
- **Srednji:** prosek zavisi od redosleda ingestije offline događaja (Q9).
- **Mali:** deadlock zbog redosleda sirovina (3.6) — rešava se sortiranjem.

## 7. Otvorena pitanja za vlasnika

1. **Tip pokreta pri prodaji:** zadržati `sale_out` (predlog, bez migracije) ili prebaciti potrošnju
   recepta na `recipe_use` kako ste rekli? Izveštaji ne zavise od tipa.
2. **Šta je „prodaja” u trenutku obračuna:** trošak se knjiži pri **zatvaranju računa** (kako danas radi
   potrošnja), ne pri slanju u kuhinju. Da li to odgovara, ili COGS treba pri slanju?
3. **Refund/storno robe:** vraća li se hrana na zalihu (`restocked`) ili se otpisuje (`written_off`)?
   Predlog: otpis za hranu, povrat za zapakovanu robu (po artiklu?).
4. **Refund po stavkama:** postoji li planirana funkcija delimičnog refunda po stavci? Danas gateway
   ne može (drugi Refund vraća prvi, `2026-12-08-fiscal-mirror-and-refund-flows-design.md`). Do tada je
   reversal samo za ceo račun.
5. **Stavke bez recepta:** je li prihvatljivo da budu „nepoznat trošak” u izveštaju, ili želite
   podrazumevani procenat (npr. 30% prodajne cene) obeležen kao procena?
6. **Procene** (prodaja sa negativne/nepostojeće zalihe): ulaze li u maržu (obeleženo) ili ostaju
   izvan nje?
7. **Preciznost cene:** odobravate li `average_cost_micro bigint` (izvor istine) uz zadržan
   `average_cost_minor`? Alternativa je zahtev da bazna jedinica uvek ima cenu ≥ 1 minor (npr. kg, ne gram).
8. **Jedinice u normativu:** je li `quantity_per_unit` uvek u baznoj jedinici sirovine? Ako nije,
   treba konverzija po `unit_of_measure_id` (danas se ignoriše).
9. **Offline račun:** prihvatate li da prosek zavisi od redosleda stizanja u cloud, a ne od trenutka
   prodaje na gatewayu?
10. **Revizija normativa:** treba li `recipe_hash` u snimku ili je dovoljno da je snimak samostalan?
11. **Istorijski podaci:** prikazati stare prodaje kao `legacy` (standardna cena, preračunato) ili
    ih sakriti iz marže pre datuma uvođenja?
12. **„Smena”:** smena kase (`cash_sessions`) ili radna smena (`shifts`)? Predlog: smena kase, preko
    plaćanja koje je zatvorilo račun. Račun plaćen u dve smene kase se vezuje za onu koja ga zatvara.
13. **Više skladišta po lokaciji** (kuhinja/šank): kako se bira skladište za sirovinu? Predlog: kolona
    ili mapiranje sirovina → skladište; danas prvo aktivno bez redosleda.
