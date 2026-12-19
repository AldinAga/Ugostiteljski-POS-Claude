# COGS po prosečnoj nabavnoj ceni (normativi) — Design

**Status:** dizajn; vlasnik je izabrao preporučene odluke (poglavlje 3.0). Bez produkcionog koda;
ovaj dokument je jedini izlaz.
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

| Šta                                                                                                                                                                                   | Dokaz                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `inventory_levels.average_cost_minor integer NOT NULL DEFAULT 0`, po (warehouse, inventory_product)                                                                                   | `SCHEMA:1727`; jedinstven indeks `SCHEMA:1734`                                                      |
| `inventory_movements.unit_cost_minor integer NOT NULL DEFAULT 0`, kvantitet `numeric(20,6)` sa predznakom                                                                             | `SCHEMA:1758-1759`                                                                                  |
| Enum `inventory_movement_type` sadrži `recipe_use` i `sale_out`, `return_in`, `wastage`                                                                                               | `SCHEMA:1556-1569`                                                                                  |
| `recipe_use` se **nigde ne piše** u kodu (jedino enum + migracija 0003:2)                                                                                                             | git grep, 0 pogodaka van `SCHEMA:1567`                                                              |
| Normativ = `product_ingredients(product_id, inventory_product_id, quantity_per_unit numeric(20,6), unit_of_measure_id, …)`, unique (product, inventory_product)                       | `SCHEMA:1983-2013`                                                                                  |
| Normativ se menja **na mestu** (`onConflictDoUpdate`)                                                                                                                                 | `INV:1135-1195` (upsert na `INV:1181`)                                                              |
| Težinski prosek se računa u `applyLevelDelta`: samo za ulaz sa cenom; ako je `quantity_on_hand <= 0`, nova cena ulaza važi u celosti; izlaz ne dira prosek                            | `INV:572-631` (CASE na `INV:607-617`)                                                               |
| `applyLevelDelta` je jedan upsert sa SQL-inkrementom, ne read-modify-write → atomičan po redu nivoa                                                                                   | `INV:565-567`, `INV:594-597`                                                                        |
| Potrošnja pri prodaji: `consumeForOrder`, poziva se iz `closeOrderIfFullyPaid` u istoj transakciji                                                                                    | `INV:856-952`; `close-order.ts:116`                                                                 |
| `consumeForOrder` piše pokret tipa **`sale_out`** sa `unitCostMinor = inventory_products.default_cost_minor` (**standardna**, ne prosečna cena)                                       | `INV:934-936`, izvor `INV:911`                                                                      |
| Idempotentnost `consumeForOrder` je **check-then-act** (SELECT postoji li pokret sa `reference_type='order'`), ne claim                                                               | `INV:862-873`                                                                                       |
| Stavka se bira `status <> 'voided'`; poništavanje stavke moguće samo na otvorenom računu, pa poništena stavka nikad nije potrošena                                                    | `INV:899-901`; `order.service.ts:911-915`                                                           |
| Skladište se bira kao **prvo aktivno** skladište lokacije, bez ORDER BY                                                                                                               | `INV:875-885`                                                                                       |
| Recept bez normativa ili bez skladišta = tihi no-op (namerno, da plaćanje ne padne)                                                                                                   | `INV:842-849`, `INV:886`, `INV:904`, `close-order.ts:112-115`                                       |
| `product_ingredients.unit_of_measure_id` postoji, ali `consumeForOrder` ga ignoriše (koristi `quantityPerUnit` kao baznu jedinicu)                                                    | `SCHEMA:1997` vs `INV:926`                                                                          |
| Storno plaćanja (`voidPayment`) vraća novac/kasu, **ne dira zalihe**                                                                                                                  | `payment.service.ts:1157-1257` (nema poziva inventory)                                              |
| Nigde se ne piše `return_in`/vraćanje zaliha pri storno/refundu                                                                                                                       | git grep: `return_in` samo u enumu `SCHEMA:1559`                                                    |
| Fiskalni Refund se u cloudu samo **preslikava** (`fiscal_documents`, `TRANSACTION_TYPES = ['Sale','Refund']`) bez efekta na zalihe                                                    | `fiscal-mirror.service.ts:23`, `:78`                                                                |
| Offline replay: gateway šalje `order.payment_recorded.offline` → cloud plaćanje → `closeOrderIfFullyPaid` → `consumeForOrder`; dedup je `sync_inbox_events` unique (tenant, event_id) | `sync.service.ts:282-296`; `SCHEMA:282-304`                                                         |
| Gateway nema nikakav kod za zalihe / prosečnu cenu                                                                                                                                    | git grep `inventory_levels                                                                          | average_cost | consumeForOrder`u`apps/site-gateway`: 0 pogodaka |
| `order_items`: `quantity integer`, `line_total_minor integer`, `status`, `voided_at`, `product_id` nullable                                                                           | `SCHEMA:778-806`                                                                                    |
| `orders`: `tenant_id`, `location_id`, `employee_id`, `business_date varchar(10)`, `closed_at`; **nema** kolonu smene/kasa-sesije                                                      | `SCHEMA:715-754`                                                                                    |
| `payments`: `cash_session_id` (nullable, bez FK), `status`, `captured_at`                                                                                                             | `SCHEMA:913-947`                                                                                    |
| `cash_sessions` (smena kase: employee, open/close) i `shifts` (clock-in/out radnika) su dve različite stvari                                                                          | `SCHEMA:971-1012`, `SCHEMA:1239-1275`                                                               |
| `warehouses.location_id` je **nullable**                                                                                                                                              | `SCHEMA:1625`                                                                                       |
| Već postoji izveštaj `GET analytics/margin-by-item` (standardna cena, **preračunava se iz trenutnog recepta i trenutne `default_cost_minor`** pri svakom pozivu)                      | `analytics.controller.ts:100`; `AN:969-1075`; `SC:1-98`                                             |
| Taj izveštaj nikad ne daje 0 za nepoznat trošak (`cogsMinor: null` + razlog + `coverage`) — ovo je dobro i zadržavamo                                                                 | `AN:1044-1052`, `SC:54-78`, `AN:173-189`                                                            |
| `salesByItem` (osnova margine) broji stavke svih ne-poništenih računa, uključujući **otvorene** — a trošak se knjiži tek pri zatvaranju                                               | `AN:294-312`, predikati `AN:1135-1148`                                                              |
| `purchasePriceVariance` koristi samo `purchase_in`, po lokaciji i vremenskoj zoni lokacije — uzor za SQL bucketing                                                                    | `AN:1088-1133`                                                                                      |
| Poslednja migracija je `0055`, ručno vođen `meta/_journal.json` (idx 55)                                                                                                              | `migrations/meta/_journal.json`, `0053_cash_movement_idempotency.sql` kao uzor za idempotency ključ |

Posledica: današnja margina se **retroaktivno menja** kad se promeni `default_cost_minor` ili recept.
Ovo je upravo ono što odluka vlasnika zabranjuje (snimak u trenutku prodaje, nikad preračunat).

## 2. Cilj i neciljevi

**Cilj.** Za svaku prodatu stavku računa koja je zatvorena, u istoj transakciji u kojoj se zatvara,
zabeležiti nepromenljiv snimak troška: koliko je koštalo svako sirovinsko sastojak po prosečnoj
nabavnoj ceni **u tom trenutku**, i iz toga trošak stavke. Svi izveštaji marže čitaju snimke.

**Neciljevi.** FIFO/LIFO slojevi; promena načina obračuna prosečne cene pri prijemu (ostaje
`applyLevelDelta`); porez/PDV u trošku; više valuta; popravka poslovne logike izvan COGS-a.

## 3. Odluke

### 3.0 Odluke (konačne)

Vlasnik je izabrao preporučene opcije; ostalo su tehničke odluke orkestratora. Brojevi su
brojevi nekadašnjih otvorenih pitanja Q1-Q13. Svako poglavlje ispod je prilagođeno ovim odlukama.

| #   | Odluka                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Potrošnja pri prodaji ostaje tip pokreta **`sale_out`**. `recipe_use` ostaje rezervisan za potrošnju van prodaje.                                                                                                                                                                                                                                                                                                                      |
| 2   | Trošak se knjiži **pri zatvaranju računa** (kao danas), ne pri slanju u kuhinju.                                                                                                                                                                                                                                                                                                                                                       |
| 3   | Ishod robe pri stornu zavisi od **oznake po artiklu**: hrana `written_off`, zapakovana roba `restocked`. Podrazumevano `written_off`.                                                                                                                                                                                                                                                                                                  |
| 4   | Reversal **samo za ceo račun**, dok ne postoji refund po stavci.                                                                                                                                                                                                                                                                                                                                                                       |
| 5   | Stavka bez recepta: `cogs_minor = NULL` + razlog + upozorenje o pokrivenosti u izveštaju. **Nema** podrazumevanog procenta.                                                                                                                                                                                                                                                                                                            |
| 6   | Procene (negativna/nepostojeća zaliha) **ulaze u maržu**, označene kao procena, uz **udeo procene** u izveštaju.                                                                                                                                                                                                                                                                                                                       |
| 7   | `average_cost_micro bigint` je izvor istine; `average_cost_minor` ostaje kao zaokružen izvedeni.                                                                                                                                                                                                                                                                                                                                       |
| 8   | Konverzija po `unit_of_measure_id` je **obavezna** (ne ignorisati), uz test.                                                                                                                                                                                                                                                                                                                                                           |
| 9   | Zavisnost proseka od redosleda stizanja offline događaja je prihvatljiva i dokumentovana (3.6).                                                                                                                                                                                                                                                                                                                                        |
| 10  | Snimak je samostalan; `recipe_hash` **nije** potreban.                                                                                                                                                                                                                                                                                                                                                                                 |
| 11  | Stare prodaje se prikazuju odvojeno kao `legacy` (standardna cena, jasno označeno).                                                                                                                                                                                                                                                                                                                                                    |
| 12  | „Smena” = **smena kase** (`cash_sessions`); račun pripada smeni u kojoj je naplaćen/zatvoren.                                                                                                                                                                                                                                                                                                                                          |
| 13  | Mapiranje sirovina → skladište sa **podrazumevanim skladištem lokacije**; nikad „prvo aktivno”.                                                                                                                                                                                                                                                                                                                                        |
| 14  | Mapiranje **po sirovini** (`inventory_product_warehouses`) je **odloženo** (2026-12-18): dok restoran ima jedno aktivno ili podrazumevano skladište po lokaciji, dovoljno je `warehouses.is_default` (migracija `0059`, uključena u master). Tabela ulazi u prvu sledeću migraciju tek kad prvi kupac ima više skladišta sa različitim sirovinama. Do tada lokacija sa više aktivnih skladišta bez podrazumevanog daje `no_warehouse`. |

**Plan PR-ova (mali, redom):** (a) `average_cost_micro` + backfill; (b) `order_item_cogs` snimak pri
zatvaranju računa; (c) reversal pri stornu; (d) izveštaji. Brojevi migracija u 5.3.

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

Tip pokreta (odluka 1): **ostaje `sale_out`** (već ga čitaju postojeće provere `INV:838` i nema
migracije podataka); `recipe_use` ostaje za potrošnju recepta van prodaje (priprema, poluproizvod).
Snimak živi u novoj tabeli, pa tip pokreta ne utiče na tačnost izveštaja.

Skladište (odluka 13): umesto „prvog aktivnog skladišta lokacije” bez ORDER BY (`INV:875-885`),
skladište se rešava ovim redom: (1) eksplicitno mapiranje sirovine → skladište za lokaciju
(`inventory_product_warehouses`, 5.2); (2) podrazumevano skladište lokacije
(`warehouses.is_default`, najviše jedno po lokaciji); (3) nijedno → stavka ostaje bez skladišta i
dobija vidljiv status `no_warehouse` (kao `no_recipe`, `cogs_minor = NULL`), plaćanje i dalje ne
pada. Nikad nasumično izabrano.

Izveštaji ne smeju da čitaju `inventory_movements.unit_cost_minor` kao izvor COGS-a (integer, zaokružen
po jedinici, vidi 3.5); izvor istine je `order_item_cogs_lines`.

### 3.2 Storno / refund / void (zahtev 2)

Pravilo: **COGS se uvek poništava po originalnom snimku, nikad po trenutnoj ceni.**

- Nova redovi tipa `kind='reversal'` u istim tabelama, sa negativnim iznosima i vezom
  `reverses_id` na originalni red. Original se nikad ne menja.
- Poništavanje stavke pre zatvaranja računa: ništa za poništiti (zaliha i snimak ne postoje,
  `INV:899-901`).
- Storno/refund zatvorenog računa (odluka 4): reversal **samo za ceo račun**, tj. za svaki originalni
  red u istoj količini i po istoj jediničnoj ceni. Reversal po stavci/količini nije u opsegu dok ne
  postoji refund po stavci; šema (`reverses_id`, negativna količina) to ne isključuje kasnije, a tada
  zbir reversal količina po originalu ne sme preći originalnu (CHECK + zaključan red).
- Ishod robe (`disposition`, odluka 3) određuje **oznaka po artiklu**
  `products.refund_disposition` (`written_off` | `restocked`, podrazumevano `written_off`, 5.2).
  Oznaka se čita u trenutku storna i upisuje u red reversal-a (kasnija promena oznake ne menja
  već proknjižene storno):
  - `restocked`: pokret `return_in` po **snimljenoj** ceni preko `applyLevelDelta` (ulaz sa cenom → ulazi
    u težinski prosek kao nabavka po staroj ceni; prihvaćena posledica);
  - `written_off`: zalihe se ne diraju (već su umanjene pri prodaji). Trošak **ostaje u COGS-u** (otpisana
    roba je trošak), a prihod stavke izlazi iz izveštaja, pa je marža tog računa negativna za iznos
    otpisa. Hrana: vraćeno jelo ne ide na zalihu. (Ispravka: ranija formulacija „trošak izlazi iz COGS-a“
    davala je maržu od 100% prihoda storniranog računa.)
  - Izveštaj marže: stavka sa reversalom ne ulazi u `revenue_minor`. `restocked` izlazi i iz troška
    (neutralno, roba je nazad na zalihi), `written_off` zadržava trošak. `refundWriteOffMinor` je samo
    informativan (taj trošak je već u `cogs_net_minor`), `refunded{items,revenueMinor}` prikazuje
    stornirani prihod.
- Idempotentnost: reversal ima `reversal_key` (npr. id fiskalnog storno dokumenta, kao u migraciji
  `0053`), unique (tenant_id, reversal_key). Ponovljen storno vraća originalni reversal.
- **Praznina:** danas ne postoji poziv iz storno/refund toka u zalihe (tabela u 1). Storno koji se
  desi preko `voidPayment` na zatvorenom računu (sync putanja, `payment.service.ts:1146-1156`) poništava samo novac
  jer je račun ostao zatvoren, ne stavke. Prema odluci 4 COGS reversal se pokreće samo punim stornom
  računa (ili administrativnom radnjom za ceo račun), dok ne postoji događaj „refund stavki”. **[NEPROVERENO]**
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
  `no_warehouse` i `legacy` (3.7). Zbir marže je zbir samo pokrivenog dela, a to piše uz broj.
  Kad ma koji deo prihoda nema trošak, odgovor nosi **upozorenje o pokrivenosti** (polje
  `coverageWarning` sa brojem stavki i udelom prihoda bez troška).
- Odluka 5: nema podrazumevanog troška (npr. procenta prodajne cene); nepoznato ostaje nepoznato.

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
- Odluka 6: procene **ulaze u maržu**, ali su obeležene i izveštaj vraća **udeo procene**
  (`estimatedShareBps` = prihod stavki sa `cost_status='estimated'` u odnosu na prihod sa poznatim
  troškom, u baznim poenima) i broj takvih stavki u `coverage`.

### 3.5 Zaokruživanje i novac (zahtev 6, prvi deo)

- Novac je celobrojan u minor jedinicama, nikad `float`/`double`. Količine su `numeric`.
- **Problem preciznosti:** `average_cost_minor` je `integer` po baznoj jedinici (`SCHEMA:1727`). Za jeftine
  sastojke u sitnoj jedinici (npr. gram kafe, 0,4 minor) ceo broj gubi cenu: `0 × 1000 = 0`. Isti
  problem je već dokumentovan u `SC:34-39`. Odluka 7: nova kolona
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
  Preporuka: računati u SQL `numeric`, ne u JS `number`.
- **Konverzija jedinica je obavezna (odluka 8).** Danas se `product_ingredients.unit_of_measure_id`
  ignoriše (`SCHEMA:1997` vs `INV:926`). Novo pravilo: `quantity_per_unit` je izražen u jedinici
  `unit_of_measure_id` linije normativa; pre množenja se prevodi u **baznu jedinicu sirovine**
  (`inventory_products.unit_of_measure_id`, `SCHEMA:1679`) preko `units_of_measure.
conversion_factor_to_base` (`SCHEMA:1592-1607`, samoreferenca `base_unit_id`). Snimak čuva i
  izvornu količinu i jedinicu i količinu u baznoj jedinici. Ako je `unit_of_measure_id` NULL, važi
  da je količina već u baznoj jedinici; ako jedinice nisu kompatibilne (različita baza) ili faktor
  fali, linija je `ingredient_without_cost` sa razlogom `unit_mismatch`, nikad tiha pogrešna količina.
  **[NEPROVERENO]** smer faktora: komentar na `SCHEMA:1603` kaže „1 base unit == conversionFactorToBase
  of this unit”, što je dvosmisleno; smer se mora potvrditi na stvarnim podacima pre implementacije.
  Obavezan test: normativ u gramima prema sirovini u kg daje količinu /1000, plus negativna kontrola
  (različite baze → `unit_mismatch`, ne zaokruženo na 0).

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
  Posledica koja je prihvaćena (odluka 9): prosek je zavistan od redosleda; račun prodat u 12:00 a
  primljen u cloud u 15:00 koristi prosek na koji ga cloud serijalizuje, ne prosek iz 12:00. Snimak
  je od tada nepromenljiv. `occurred_at` pokreta treba da bude `orders.closed_at`, ne `new Date()`
  (`INV:940` danas koristi `new Date()`), da bi se izveštaj po vremenu slagao sa prihodom.
- Reversal (3.2) koristi isti obrazac claim-a preko `reversal_key`.

### 3.7 Promena normativa (zahtev 5)

- Snimak sadrži **kopiju** `quantity_per_unit` i cene za svaku liniju; istorijski redovi ne zavise od
  trenutnog stanja `product_ingredients` ni `inventory_products.default_cost_minor`.
  Zato je izmena na mestu (`INV:1181`) bezbedna za istoriju i **posebna tabela verzija recepta nije
  potrebna** za tačnost COGS-a.
- Odluka 10: snimak je samostalan, `recipe_hash` se **ne** uvodi.
- Brisanje sirovine/proizvoda: FK u snimku koristi `ON DELETE SET NULL` za `product_id` i
  `inventory_product_id`, a čuvaju se i **nazivi** (`product_name`,
  `inventory_product_name`) u snimku, jer izveštaj mora da radi i posle brisanja šifarnika
  (`order_items.product_id` je već `set null`, `SCHEMA:785`).
- Pre-cutover prodaje (pre uvođenja snimka): `inventory_movements.unit_cost_minor` na starim
  `sale_out` redovima jeste snimak **standardne** cene tog trenutka (`INV:936`), ali veza na stavku
  je samo u tekstu beleške (`INV:939`). **Ne backfill-ovati** (odluka 11); izveštaj ih prikazuje
  **odvojeno** kao `legacy` (standardna cena, preračunato postojećim `marginByItem` izračunom), uz
  jasnu oznaku, nikad pomešano sa snimljenom maržom. Granica je datum prvog reda `order_item_cogs`
  po lokaciji.

## 4. Izveštaji (zahtev 7)

**Definicije.** Sve vrednosti u minor jedinicama, samo **zatvoreni** računi sa snimkom.

- `revenue_minor` = `SUM(order_items.line_total_minor)` za ne-poništene stavke (ista definicija kao
  `AN:294-312`), ali ograničeno na račune koji imaju red snimka — inače se u prihod uračunaju otvoreni
  računi bez troška (`AN:1135-1148` ne filtrira po statusu zatvoren).
- Stavke sa reversalom (storno celog računa) se ne broje u `revenue_minor`.
- `cogs_net_minor` = `SUM(cogs_minor)` prodaje, plus negativni reversal samo kad je `disposition =
  'restocked'`; `written_off` reversal ne umanjuje trošak.
- `margin_minor` = `revenue_minor − cogs_net_minor`, **samo nad redovima gde je `cogs_minor` poznat**;
  `margin_pct_bps` = `margin_minor * 10000 / revenue_known_minor` (celobrojno, bazni poeni).
- Uvek se vraća `coverage` sa razlogom isključenja (3.3) i brojem procena (3.4).

**Izvorne tabele (SQL nivo).** `order_item_cogs` (zaglavlje, ima `business_date`, `location_id`,
`cash_session_id`, `employee_id`, `product_id`, `cogs_minor`, `cost_status`), `order_items`
(prihod; join po `order_item_id`), `orders` (status/`closed_at`; samo za proveru), `cash_sessions`
(smena kase), `locations` (vremenska zona). Linije `order_item_cogs_lines` služe za raščlanu po
sirovini, ne za zbirove.

| Izveštaj    | Grupisanje                                                                  | Napomena                                                                                                                                                                          |
| ----------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Po artiklu  | `order_item_cogs.product_id` (+ ime iz snimka)                              | zamenjuje `margin-by-item` (`analytics.controller.ts:100`), isti oblik odgovora                                                                                                   |
| Po smeni    | `order_item_cogs.cash_session_id`                                           | „smena” = **smena kase** (`cash_sessions`), ne `shifts` radnika (odluka 12). Račun pripada smeni u kojoj je naplaćen/zatvoren. Računi bez `cash_session_id` idu u red „bez smene” |
| Po lokaciji | `order_item_cogs.location_id`                                               | isto što `orders.location_id`, denormalizovano                                                                                                                                    |
| Po periodu  | `order_item_cogs.business_date` (`varchar(10)`, kao `orders.business_date`) | bucket po poslovnom danu lokacije, ne UTC; `from/to` kao `AN:1135-1148`                                                                                                           |

**Scoping.** Svaki upit obavezno ima `tenant_id = :t AND location_id = :l` na `order_item_cogs`
**i** na svakoj spojenoj tabeli (poenta iz `AN:1005-1009`: join na drugu tabelu stanara ne sme da
donese tuđ red). Tenant dolazi iz autentifikacije, nikad iz upita. **[NEPROVERENO]** komentar uz
`AN` kaže da neki filteri tretiraju tenant kao opcioni dok `marginByItem` zahteva
(`analytics.controller.ts:283`); novi izveštaji moraju tenant tretirati kao obavezan.

## 5. Analiza praznina (zahtev 8)

### 5.1 Postojeće i šta se menja

| Postojeće                               | Gde                            | Promena                                                                                                                                  |
| --------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `inventory_levels.average_cost_minor`   | `SCHEMA:1727`                  | ostaje kao izvedeni zaokruženi prikaz; izvor istine postaje `average_cost_micro` (5.2)                                                   |
| `inventory_movements.unit_cost_minor`   | `SCHEMA:1759`                  | ostaje; za potrošnju se piše snimljeni prosek (zaokružen), ne `default_cost_minor` (`INV:936`)                                           |
| `applyLevelDelta`                       | `INV:572-631`                  | vraća i `average_cost_micro`; računa prosek u `numeric` i upisuje `micro`; izlazna grana neizmenjena                                     |
| `consumeForOrder`                       | `INV:856-952`                  | claim po stavci, snimak linija, sortiran redosled, fallback politika, `occurred_at = closed_at`                                          |
| `recipe_use` enum                       | `SCHEMA:1567`                  | bez izmene enuma; potrošnja pri prodaji ostaje `sale_out` (odluka 1)                                                                     |
| `product_ingredients`                   | `SCHEMA:1983-2013`             | bez izmene šeme; `unit_of_measure_id` se mora koristiti za konverziju u baznu jedinicu (odluka 8, 3.5) umesto da se ignoriše (`INV:926`) |
| `warehouses`                            | `SCHEMA:1618-1638`             | nova kolona `is_default` + parcijalni unique po lokaciji (odluka 13); `INV:875-885` prestaje da bira „prvo aktivno”                      |
| `products`                              | `SCHEMA:521`                   | nova kolona `refund_disposition` (odluka 3)                                                                                              |
| `closeOrderIfFullyPaid`                 | `close-order.ts:80-118`        | bez izmene; samo mora preneti vreme zatvaranja i kasa-sesiju (odluka 12)                                                                 |
| `voidPayment` / refund tok              | `payment.service.ts:1157-1257` | nema COGS reversal; dodati poziv `reverseCogs` kad postoji događaj stavki (3.2)                                                          |
| `AN.marginByItem`                       | `AN:969-1075`                  | prelazi na `order_item_cogs`; stari izračun ostaje samo za `legacy`                                                                      |
| `standard-cost.ts`                      | `SC:1-98`                      | pravila „nula = nedostaje” se prenose; `lineCogsMinor` se koristi za legacy                                                              |
| `idempotency_keys`, `sync_inbox_events` | `SCHEMA:253-304`               | koriste se kao što jesu                                                                                                                  |

### 5.2 Nedostaje (tabele i kolone)

**Nova tabela `order_item_cogs`** (zaglavlje snimka, jedan red po stavci računa i vrsti):

| Kolona            | Tip                                    | Napomena                                                                                        |
| ----------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `id`              | `uuid` PK                              | default random                                                                                  |
| `tenant_id`       | `uuid NOT NULL` → `tenants` CASCADE    |                                                                                                 |
| `location_id`     | `uuid NOT NULL` → `locations` RESTRICT |                                                                                                 |
| `order_id`        | `uuid NOT NULL` → `orders`             |                                                                                                 |
| `order_item_id`   | `uuid NOT NULL`                        | bez FK-a koji briše snimak; `ON DELETE` RESTRICT                                                |
| `kind`            | `varchar(10) NOT NULL`                 | `'sale'` / `'reversal'`, CHECK                                                                  |
| `reverses_id`     | `uuid NULL` → samo-referenca           | CHECK: `kind='reversal'` ⇔ NOT NULL                                                             |
| `reversal_key`    | `varchar(100) NULL`                    | idempotency za storno                                                                           |
| `disposition`     | `varchar(20) NULL`                     | `restocked` / `written_off`, samo za reversal                                                   |
| `product_id`      | `uuid NULL`                            | `ON DELETE SET NULL`                                                                            |
| `product_name`    | `varchar(255) NOT NULL`                | kopija                                                                                          |
| `quantity_sold`   | `integer NOT NULL`                     | kopija `order_items.quantity` (negativno za reversal)                                           |
| `business_date`   | `varchar(10) NOT NULL`                 | iz `orders.business_date`                                                                       |
| `employee_id`     | `uuid NULL`                            | prodavac                                                                                        |
| `cash_session_id` | `uuid NULL`                            | smena kase u kojoj je račun naplaćen/zatvoren (odluka 12)                                       |
| `cost_status`     | `varchar(30) NOT NULL`                 | `pending`, `costed`, `estimated`, `no_recipe`, `ingredient_without_cost`, `no_warehouse`; CHECK |
| `cogs_minor`      | `bigint NULL`                          | NULL = nepoznato, nikad 0; negativno za reversal                                                |
| `occurred_at`     | `timestamptz NOT NULL`                 | `orders.closed_at`                                                                              |
| `created_at`      | `timestamptz NOT NULL DEFAULT now()`   |                                                                                                 |

Indeksi: unique (`tenant_id`, `order_item_id`) `WHERE kind='sale'`; unique (`tenant_id`,
`reversal_key`) `WHERE reversal_key IS NOT NULL`; (`tenant_id`, `location_id`, `business_date`);
(`tenant_id`, `cash_session_id`); (`tenant_id`, `product_id`, `business_date`).

**Nova tabela `order_item_cogs_lines`** (po sirovini):

| Kolona                   | Tip                                          | Napomena                                                                                                |
| ------------------------ | -------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `id`                     | `uuid` PK                                    |                                                                                                         |
| `tenant_id`              | `uuid NOT NULL`                              | scoping bez join-a                                                                                      |
| `cogs_id`                | `uuid NOT NULL` → `order_item_cogs` CASCADE  |                                                                                                         |
| `inventory_product_id`   | `uuid NULL` → `inventory_products` SET NULL  |                                                                                                         |
| `inventory_product_name` | `varchar(255) NOT NULL`                      | kopija                                                                                                  |
| `warehouse_id`           | `uuid NULL`                                  |                                                                                                         |
| `movement_id`            | `uuid NULL` → `inventory_movements` SET NULL | veza na pokret                                                                                          |
| `quantity_consumed`      | `numeric(20,6) NOT NULL`                     | `quantity_per_unit * unit_factor_to_base * quantity_sold` (u baznoj jedinici sirovine), znak kao pokret |
| `quantity_per_unit`      | `numeric(20,6) NOT NULL`                     | kopija normativa u trenutku prodaje, u izvornoj jedinici linije normativa                               |
| `recipe_unit_id`         | `uuid NULL`                                  | kopija `product_ingredients.unit_of_measure_id` (izvorna jedinica)                                      |
| `unit_factor_to_base`    | `numeric(20,6) NULL`                         | faktor primenjen na prevod u baznu jedinicu sirovine (odluka 8); `quantity_consumed` je već u baznoj    |
| `unit_cost_micro`        | `bigint NULL`                                | NULL kad je `cost_basis='none'`                                                                         |
| `cost_basis`             | `varchar(30) NOT NULL`                       | `average`, `average_negative_stock`, `standard_fallback`, `none`, `unit_mismatch`; CHECK                |
| `stock_after`            | `numeric(20,6) NULL`                         | zaliha posle umanjenja, za reviziju negativnih                                                          |
| `cost_micro`             | `bigint NULL`                                | `ROUND(quantity_consumed * unit_cost_micro)`                                                            |

**Nove kolone i tabele (ostalo):**

| Šta                                   | Tip                                                                                                                                                                                              | Napomena                                                             |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| `inventory_levels.average_cost_micro` | `bigint NOT NULL DEFAULT 0`                                                                                                                                                                      | odluka 7; backfill `average_cost_minor::bigint * 1000000`            |
| `products.refund_disposition`         | `varchar(20) NOT NULL DEFAULT 'written_off'`, CHECK `IN ('written_off','restocked')`                                                                                                             | odluka 3; oznaka po artiklu                                          |
| `warehouses.is_default`               | `boolean NOT NULL DEFAULT false` + parcijalni unique (`location_id`) `WHERE is_default`                                                                                                          | odluka 13; podrazumevano skladište lokacije                          |
| `inventory_product_warehouses`        | tabela: `id uuid` PK, `tenant_id uuid NOT NULL`, `location_id uuid NOT NULL`, `inventory_product_id uuid NOT NULL`, `warehouse_id uuid NOT NULL`; unique (`location_id`, `inventory_product_id`) | odluka 13; izuzetak od podrazumevanog skladišta za pojedinu sirovinu |

Backfill za `warehouses.is_default`: za lokaciju sa tačno jednim aktivnim skladištem postavi se
`is_default = true`; lokacije sa više njih ostaju bez podrazumevanog dok ga vlasnik ne izabere
(status `no_warehouse`, 3.1), umesto da se tiho pogodi.

**Nepotrebno (namerno bez):** tabela verzija recepta, `recipe_hash`, nova vrsta pokreta, izmena `orders`.

### 5.3 Plan migracija (ručno pisane, bez `drizzle generate`)

Obrazac iz `0053_cash_movement_idempotency.sql`: `IF NOT EXISTS`, `--> statement-breakpoint`, ručan unos u
`meta/_journal.json`. Sve aditivno, bez zaključavanja velikih tabela.

**Numeracija:** broj `0056` je rezervisan za migraciju praga storna (druga radna linija), pa COGS
migracije počinju od `0057`. Pošto je `0055` poslednja na `origin/master`, `_journal.json` unos
za COGS počinje od `idx` 57 (idx 56 pripada pragu storna; `idx` mora ostati gust, a `when` rastući —
proveriti redosled spajanja pre otvaranja PR-a, `migration-integrity.spec.ts` to gađa).

1. **PR (a)** `0057_inventory_levels_average_cost_micro.sql` — `ALTER TABLE inventory_levels ADD
COLUMN IF NOT EXISTS average_cost_micro bigint NOT NULL DEFAULT 0;` zatim `UPDATE ... SET
average_cost_micro = average_cost_minor::bigint * 1000000 WHERE average_cost_micro = 0 AND
average_cost_minor <> 0;` (jednokratno, idempotentno). Isti PR menja `applyLevelDelta` da piše
   `micro`. Batch-ovanje zavisi od broja redova **[NEPROVERENO]**.
2. **PR (b)** `0058_order_item_cogs.sql` — obe tabele, CHECK-ovi (`kind`, `cost_status`,
   `cost_basis`, `reversal ⇒ reverses_id`), indeksi i parcijalni unique indeksi iz 5.2. Bez
   backfill-a (3.7). Naknadni PR (urađen): `0059_warehouse_default.sql` — `warehouses.is_default` +
   parcijalni unique + backfill za lokacije sa jednim skladištem. Tabela
   `inventory_product_warehouses` je odložena (odluka 14).
3. **PR (c)** `0061_product_refund_disposition.sql` (0060 je zauzeo prag storna) — `products.refund_disposition` sa CHECK-om;
   reversal pri stornu celog računa (3.2).
4. **PR (d)** bez migracije osim ako izveštaji traže dodatne indekse; zamena `marginByItem`
   čitanjem snimaka uz `legacy` granicu.
5. Šema u `SCHEMA` (Drizzle) i `_journal.json` ažurirati ručno u istom PR-u. Koristiti
   `/create-migration` skill repoa. Provera: lokalni build + e2e na NAS stagingu (nema lokalnog
   Postgresa, isti razlog kao u `SC:6-7`).
6. Cutover (odluka 11): bez feature flaga; granica `legacy`/snimak je datum prvog reda
   `order_item_cogs` po lokaciji (izveden iz podataka, bez posebne kolone).

### 5.4 Testovi koji dokazuju svojstva (ne implementacija)

Pošto je ovo tim koji se bavi lažno-zelenim testovima (`test-vacuity-auditor`), svaki test mora imati
negativnu kontrolu: (a) promena `default_cost_minor` i recepta posle prodaje ne menja snimljeni
`cogs_minor`; (b) dva simultana `closeOrderIfFullyPaid` daju tačno jedan snimak; (c) prijem koji stigne
između dve prodaje menja prosek samo za drugu prodaju; (d) reversal vraća tačno originalni iznos
i posle promene proseka; (e) ponovljen `reversal_key` ne pravi drugi red; (f) stavka bez recepta daje
`NULL`, nikad `0`, i broji se u `coverage`; (g) tuđi tenant ne vidi redove (`tenant-isolation-reviewer`);
(h) **konverzija jedinica** (odluka 8): normativ u gramima prema sirovini u kg troši /1000, a
nekompatibilne jedinice daju `unit_mismatch` (ne tiho 0 ni tiho 1:1); (i) skladište se rešava
mapiranjem pa podrazumevanim, a lokacija bez ijednog daje `no_warehouse`, ne nasumično skladište;
(j) `restocked` vs `written_off` prati oznaku artikla u trenutku storna.

## 6. Rizici

- **Veliki:** `average_cost_minor` kao `integer` po sitnoj jedinici tiho gubi cenu (3.5). Bez odluke 7
  margine jeftinih sastojaka biće sistematski previsoke.
- **Veliki:** sve što danas „radi” oko refunda ne vraća zalihe ni trošak (tabela 1). Margina posle
  refunda će do uvođenja 3.2 biti previsoka za iznos refundiranih stavki.
- **Srednji:** izbor skladišta (`INV:875-885`) je danas nedeterminističan ako lokacija ima više
  aktivnih skladišta; rešava se odlukom 13 (mapiranje + podrazumevano skladište, 3.1).
- **Srednji:** prosek zavisi od redosleda ingestije offline događaja (odluka 9, prihvaćeno).
- **Srednji:** pogrešno tumačenje smera `conversion_factor_to_base` bi pomnožilo ili podelilo
  potrošnju za faktor jedinice; zato je test (h) obavezan i smer se potvrđuje pre PR-a (b).
- **Srednji:** konflikt numeracije migracija sa pragom storna (`0056`); proveriti `idx`/`when`
  pri spajanju grana.
- **Mali:** deadlock zbog redosleda sirovina (3.6) — rešava se sortiranjem.

## 7. Preostala pitanja

Svih 13 pitanja iz prve verzije je zatvoreno (poglavlje 3.0). Ostaje samo ono što se ne može
odlučiti bez provere na podacima ili u kodu:

1. **Smer faktora konverzije** `units_of_measure.conversion_factor_to_base` (`SCHEMA:1603-1606`):
   potvrditi na stvarnim jedinicama pre PR-a (b). **[NEPROVERENO]**
2. **Kasa-sesija zatvorenog računa:** `closeOrderIfFullyPaid` nema kontekst plaćanja
   (`close-order.ts:80-118`); treba potvrditi kako se `cash_session_id` prenosi (predlog: sesija
   plaćanja koje je zatvorilo račun; račun bez gotovinskog plaćanja ide u „bez smene”). **[NEPROVERENO]**
3. **Tok fiskalnog Refunda:** da li do clouda stiže spisak stavki ili samo dokument; od toga zavisi
   šta pokreće reversal celog računa (3.2). **[NEPROVERENO]**
4. **Veličina `inventory_levels`:** da li backfill u `0057` traži batch-ovanje. **[NEPROVERENO]**
5. **Koje lokacije imaju više aktivnih skladišta** i ko bira podrazumevano pre uključivanja (3.1).
