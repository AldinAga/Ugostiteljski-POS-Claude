# Opis jela i alergeni u QR meniju: stanje i put do cilja

Date: 2026-12-20. Status: proposal (spec only, no code, no migration in this change).
Svaka tvrdnja "postoji" navodi fajl u kome je pročitana, u grani `docs/dish-allergens-spec` presečenoj iz `origin/master` (0d29ca85).
Sve što nije potkrepljeno imenom fajla je procena. Ništa nije pokretano: nijedan test, nijedna provera na stagingu.

## 1. Cilj

Gost za stolom u QR meniju vidi kratak opis jela na svom jeziku (SR, EN, DE) i alergene tog jela, pa može da odluči
pre porudžbine. Prikaz je isključen dok vlasnik ne uključi opciju. Gost nikad ne dobija tvrdnju "ne sadrži alergen"
ako vlasnik to nije izričito uneo.

## 2. Šta već postoji

Podaci:

- `products` ima `description text` (nullable), `allergens jsonb NOT NULL DEFAULT []`, `tags jsonb`, `imageUrl`, `metadata jsonb`:
  `apps/cloud-api/src/database/schema/index.ts` (oko reda 521). Opis je jedan, bez jezika. Alergeni su niz običnih stringova.
- Nema tabele prevoda za proizvode. U `schema/index.ts` postoje samo `categories` (sa `description`), `products`, `productVariants`,
  `modifierGroups`, `modifiers` i `productModifierGroups`; nijedna nema kolonu jezika.
- Demo katalog već koristi šifre u obliku engleskih reči: `['gluten', 'milk']`, `['egg', 'milk', 'gluten']`
  (`apps/cloud-api/src/database/demo-catalog.ts`). Primetite `egg` u jednini, što nije isto što i šifra `eggs` iz predloga ispod.

Backend:

- `CreateProductDto` i `UpdateProductDto` primaju `allergens?: string[]` sa `@IsString({ each: true })`, bez skupa dozvoljenih vrednosti:
  `apps/cloud-api/src/modules/catalog/catalog.dto.ts` (redovi 205 i 284). Dakle bilo koji tekst prolazi.
- `catalog.service.ts` pri kreiranju upisuje `allergens: data.allergens ?? []` (red 256) i ima listu polja koja se smeju menjati
  (red 424, uključuje `description` i `allergens`).
- `listProducts` radi `select()` svih kolona, filtrirano na `tenantId` i `isActive`, limit do 500
  (`catalog.service.ts`, red 269). Iz toga procenjujem da `description` i `allergens` već stižu do svakog pozivaoca
  `GET /catalog/products`, ali kontroler (`catalog.controller.ts`, red 201 i 230) nisam čitao do kraja, pa je to procena.
- Gost dobija token sa dozvolom `catalog.view` i čita isti `/catalog/categories` i `/catalog/products` kao osoblje;
  nema posebnog guest endpointa za meni (`apps/cloud-api/src/modules/guest/guest.service.ts`, redovi 18 do 20).
- Brending menija je `tenants.branding jsonb` koji se vraća uz sesiju (`guest.service.ts` redovi 36 do 39 i 96 do 102;
  kolona u `schema/index.ts` red 62). Poseban mehanizam za feature flagove u modulu guest nisam našao.

Gost (`apps/guest-web/`):

- `stores/catalog.ts`: tip `Product` ima `id, categoryId, name, basePriceMinor, currency, isActive, displayOrder, imageUrl, modifierGroups`.
  Nema `description` ni `allergens`, pa ih UI ne vidi čak i kad stignu u odgovoru.
- `routes/MenuPage.tsx` (oko reda 250): kartica jela prikazuje sliku (`alt=""`), naziv i cenu. Opis i alergeni se ne prikazuju.
- `i18n/messages.ts`: `Lang = 'sr' | 'en' | 'de'`, tri rečnika. Komentar na vrhu kaže da se nazivi jela i kategorija ne prevode u kodu,
  nego dolaze iz kataloga. Postoje samo ključevi `menu.*`; nijedan za alergene. Jedino pominjanje je primer u polju za napomenu
  (`options.notePlaceholder`: "nut allergy").
- `i18n/index.ts`: `detectLang`, `useLangStore`, `t`, `useT`; izabrani jezik se pamti pod ključem `guest-lang`.

Admin (`apps/admin-web/`):

- `app/(dashboard)/catalog/page.tsx` (oko reda 873): obrazac za artikal ima polje `description` i polje `allergens` kao tekst
  odvojen zarezima (`split(',')`). Nema izbora iz liste, nema jezika, nema stanja "nepoznato".
- `types/index.ts`: `allergens: string[]`, `description: string | null`.
- Obrazac već koristi flag u obliku `COGS_ENABLED` (`apps/admin-web/lib/cogsFlag.ts`, `NEXT_PUBLIC_COGS_ENABLED !== 'false'`),
  što je gotov obrazac za uslovno prikazano polje.

Migracije: poslednja koju sam video je `0065_guest_requests_closed.sql` u `apps/cloud-api/src/database/migrations/`.

## 3. Šta nedostaje

Procena iz čitanja koda.

1. Opis po jeziku: ne postoji. Jedan `description` bez oznake jezika.
2. Šifarnik alergena: ne postoji. Slobodan tekst, bez validacije, bez prevoda, i već nedosledan (`egg` u demo podacima).
3. Stanje "nepoznato": ne može da se izrazi. Prazan niz `[]` znači i "nema alergena" i "niko nije uneo", pa svaki postojeći artikal
   izgleda kao bezbedan. Ovo je glavni pravni problem i razlog za posebnu kolonu.
4. Tragovi ("može da sadrži"): ne postoje.
5. Prikaz za gosta: ni tip, ni UI, ni i18n ključevi, ni ikone.
6. Flag za uključivanje: ne postoji za ovu funkciju.
7. Admin unos: samo zarezom odvojen tekst.

## 4. Predlog podataka

Tri izmene, sve aditivne.

**4.1 Šifarnik (fiksan skup, 14 šifara EU).** Živi u kodu, ne u bazi, u `packages/contracts` (procena: tamo već stoje deljeni tipovi),
da ga dele cloud-api, admin-web i guest-web.

| Šifra         | SR                       | EN                            | DE                         |
| ------------- | ------------------------ | ----------------------------- | -------------------------- |
| `gluten`      | Gluten (žitarice)        | Gluten (cereals)              | Gluten (Getreide)          |
| `crustaceans` | Rakovi                   | Crustaceans                   | Krebstiere                 |
| `eggs`        | Jaja                     | Eggs                          | Eier                       |
| `fish`        | Riba                     | Fish                          | Fisch                      |
| `peanuts`     | Kikiriki                 | Peanuts                       | Erdnüsse                   |
| `soy`         | Soja                     | Soy                           | Soja                       |
| `milk`        | Mleko (laktoza)          | Milk (lactose)                | Milch (Laktose)            |
| `tree_nuts`   | Orašasti plodovi         | Tree nuts                     | Schalenfrüchte             |
| `celery`      | Celer                    | Celery                        | Sellerie                   |
| `mustard`     | Senf                     | Mustard                       | Senf                       |
| `sesame`      | Susam                    | Sesame                        | Sesam                      |
| `sulphites`   | Sumpor-dioksid i sulfiti | Sulphur dioxide and sulphites | Schwefeldioxid und Sulfite |
| `lupin`       | Lupina                   | Lupin                         | Lupinen                    |
| `molluscs`    | Mekušci                  | Molluscs                      | Weichtiere                 |

Nazivi u tabeli su moj predlog prevoda i treba ih proveriti kod osobe koja zna propise (otvoreno pitanje 3).

**4.2 Stanje po artiklu.** Na `products`:

- `allergens` (postojeća kolona) postaje lista šifara "sadrži". Ostaje `jsonb`, bez promene tipa.
- `allergen_traces jsonb NOT NULL DEFAULT '[]'`: šifre "može da sadrži tragove".
- `allergens_declared_at timestamptz NULL`: `NULL` znači "nepoznato". Vrednost se postavlja tek kad vlasnik izričito potvrdi
  deklaraciju za taj artikal (čak i ako je lista prazna, što onda znači "vlasnik tvrdi da nema nijednog od 14").
- `allergens_declared_by uuid NULL` (korisnik): ko je potvrdio. Procena: potrebno radi odgovornosti.

Tri stanja po artiklu, izvedena a ne čuvana:

| Stanje      | Uslov                           | Gost vidi                                                                                |
| ----------- | ------------------------------- | ---------------------------------------------------------------------------------------- |
| nepoznato   | `allergens_declared_at IS NULL` | "Podaci o alergenima nisu uneti"                                                         |
| deklarisano | nije `NULL`                     | lista "Sadrži", lista "Može da sadrži tragove", a "Ne sadrži" samo ako je i lista prazna |

Kod deklarisanog artikla svaki alergen je sadrži, tragovi ili nije naveden; "nije naveden" se gostu ne prikazuje kao pojedinačna
tvrdnja, nego samo kao jedna rečenica o artiklu u celini, uz upozorenje iz odeljka 8.

**4.3 Prevodi opisa.** Nova tabela, jedan red po artiklu i jeziku:

`product_translations (tenant_id, product_id, lang, description, updated_at)`, PK `(product_id, lang)`, `lang` CHECK u `('sr','en','de')`,
`description` najviše 500 znakova, FK ka `products` sa `ON DELETE CASCADE`, indeks na `tenant_id`.

`products.description` ostaje kao rezervni tekst (procena: vlasnici su ga već popunili na srpskom). Pravilo prikaza:
red za izabrani jezik, pa ako nema, rezervni `description`, pa ako nema, ništa. Gostu se ne izmišlja prevod i ne prevodi se
automatski.

Imena jela se ne prevode u ovom radu (otvoreno pitanje 5).

## 5. API

- `GET /catalog/products` (postojeći, `catalog.controller.ts`) dobija za svaki artikal: `descriptions: { sr?, en?, de? }`,
  `allergens: string[]`, `allergenTraces: string[]`, `allergensDeclared: boolean`. Izvedeno polje `allergensDeclared` je
  `allergens_declared_at IS NOT NULL`. Spisak prevoda se učitava jednim upitom za celu stranicu, kao `attachModifierGroups`,
  ne po jedan upit po artiklu.
- Sve filtrirano na `tenantId` iz principala, kao i danas.
- Flag: `GET /guest/session` odgovor dobija `menu.showAllergens: boolean` i `menu.showDescriptions: boolean`
  (čitani sa tenanta; gde se čuvaju, vidi otvoreno pitanje 4). Kad je flag isključen, server ne šalje alergene gostu
  (gost token poznaje `catalog.view`), da isključenje ne bude samo kozmetika u UI-ju. Procena: potrebna je provera da li
  isti endpoint služi i kasi, pa razdvajanje po tipu tokena.
- Pisanje: `CreateProductDto` i `UpdateProductDto` dobijaju `@IsIn(ALLERGEN_CODES, { each: true })` za `allergens` i `allergenTraces`,
  `allergensDeclared?: boolean` (server postavlja `declared_at` i `declared_by`), i `descriptions?: { sr?, en?, de? }`.
  Šifra koja je u `allergens` ne sme biti i u `allergenTraces` (400).
- Pisanje opisa ide u jednoj transakciji sa artiklom; upsert po `(product_id, lang)` uz proveru da artikal pripada tenantu.
- Menjanje liste alergena na već deklarisanom artiklu ne resetuje `declared_at`; brisanje potvrde (vraćanje na "nepoznato") je
  poseban eksplicitan zahtev. Svaka izmena alergena zapisuje se u audit log ako modul postoji (procena, nisam proveravao).

## 6. Gost UI

- Kartica jela (`MenuPage.tsx`): ispod naziva do dva reda opisa (skraćeno), a sa desne strane red malih ikona alergena kad je
  deklaracija prisutna. Kad je flag isključen, ništa se ne menja u odnosu na danas.
- Detalj jela (ekran sa opcijama, ako postoji; procena): pun opis, pun spisak "Sadrži" i "Može da sadrži tragove", i uvek
  tekst upozorenja iz odeljka 8.
- Svaka ikona ima uz sebe tekstualnu oznaku, ne samo oblik ni boju. Na kartici je to skraćenica ili puno ime ako ima mesta,
  u detalju uvek puno ime.
- Artikal bez deklaracije prikazuje neutralnu oznaku "Alergeni: nepoznato" (ikona upitnika plus tekst), nikad praznu kolonu
  koja liči na "nema".
- Opcionalno (procena, van prvog PR-a): filter "sakrij jela koja sadrže..." za više izabranih alergena. Nepoznati artikli se pri
  filtriranju ne sakrivaju, nego dobijaju oznaku, jer njihovo skrivanje bi tvrdilo da su bezbedni ili da ne postoje.
- `stores/catalog.ts`: tip `Product` dobija `descriptions`, `allergens`, `allergenTraces`, `allergensDeclared`.

## 7. Admin unos (`apps/admin-web`)

- U obrascu artikla (`app/(dashboard)/catalog/page.tsx`) zamenjuje se tekstualno polje `allergens` skupom od 14 polja za izbor, svako
  sa tri položaja: "Sadrži", "Tragovi", "Ne sadrži". Podrazumevano nijedan nije izabran.
- Iznad skupa kontrola "Alergeni nisu uneti / Potvrđujem deklaraciju alergena". Dok kontrola nije potvrđena, artikal ostaje "nepoznato"
  i server ne postavlja `declared_at`. Potvrda je namerno poseban korak da prazan obrazac ne postane tvrdnja.
- Tri polja za opis (SR, EN, DE) sa brojačem do 500 znakova. SR se prepunjava iz postojećeg `description` pri prvom otvaranju.
- U listi artikala kolona/oznaka "Alergeni: nepoznato" da vlasnik vidi šta još nedostaje.
- Postojeći unosi sa tekstom: jednokratna migracija podataka (odeljak 12, PR 2) mapira poznate vrednosti, a sve ostalo prijavljuje.
- Prekidač "Prikaži alergene gostima" i "Prikaži opise gostima" u podešavanjima, podrazumevano isključeni. Uključivanje alergena
  pokazuje upozorenje i broj artikala bez deklaracije (npr. "37 od 52 artikla nema unete alergene").
- Obrazac zadržava obrazac iz `cogsFlag.ts` ako se uvede i okolinski prekidač (procena).

## 8. Pravni okvir i tekst upozorenja

Nisam pravnik; ovo je procena i mora da je pregleda stručno lice (otvoreno pitanje 3). Uredba EU 1169/2011 propisuje 14 alergena
koje treba istaći; da li važi i kod usluživanja u lokalu i kako se obaveštenje daje (pisano ili usmeno) zavisi od države,
a to nisam proveravao.

Pravila koja kod mora da poštuje:

1. Gost-web nikad ne piše "ne sadrži X" za artikal sa `allergens_declared_at IS NULL`.
2. "Nepoznato" je zasebno stanje i vidi se kao takvo, ne kao odsustvo oznake.
3. Za deklarisan artikal piše se samo ono što je vlasnik uneo. "Ne sadrži X" se prikazuje samo kao deo rečenice
   "Prema podacima koje je uneo ugostitelj, ovo jelo ne sadrži nijedan od 14 označenih alergena", ne po pojedinačnom alergenu.
4. Kad su podaci u istoj stavci stari (procena: više od 12 meseci od `declared_at`), admin dobija podsetnik; gostu se i dalje prikazuje
   upozorenje.
5. Prevod naziva alergena dolazi iz fiksnog rečnika, ne iz slobodnog teksta.

Predlog teksta upozorenja (prikazuje se u detalju jela i u podnožju menija kad je flag uključen):

- SR: "Podatke o alergenima unosi ugostitelj. Jela se pripremaju u kuhinji u kojoj se koriste svi alergeni, pa tragovi su mogući.
  Ako imate alergiju ili preosetljivost, obavezno pitajte osoblje pre naručivanja."
- EN: "Allergen information is entered by the restaurant. Dishes are prepared in a kitchen that handles all allergens, so traces are
  possible. If you have an allergy or intolerance, please ask our staff before you order."
- DE: "Die Allergenangaben werden vom Lokal erfasst. Die Speisen werden in einer Küche zubereitet, in der alle Allergene verwendet
  werden, Spuren sind daher möglich. Bei Allergien oder Unverträglichkeiten fragen Sie bitte vor der Bestellung unser Personal."

Rečenica o kuhinji u kojoj se koriste svi alergeni je pretpostavka o vlasniku; ako ne važi, vlasnik je može isključiti
(otvoreno pitanje 2).

Predlog teksta za stanje "nepoznato":

- SR: "Alergeni: nepoznato. Pitajte osoblje."
- EN: "Allergens: unknown. Please ask our staff."
- DE: "Allergene: unbekannt. Bitte fragen Sie unser Personal."

## 9. i18n

- Sve u `apps/guest-web/src/i18n/messages.ts`, tri rečnika, novi ključevi sa prefiksom `allergen.*` (14 naziva, `allergen.contains`,
  `allergen.traces`, `allergen.unknown`, `allergen.disclaimer`, `allergen.noneDeclared`, `allergen.filter`).
- Postojeći test `i18n/i18n.test.ts` (procena: proverava da svaki ključ postoji u sva tri jezika; nisam ga čitao) treba proširiti
  da to važi i za nove ključeve.
- Nazivi alergena i upozorenje ne smeju da se vuku iz kataloga; jedini tekst iz baze je opis, i on se bira po jeziku iz 4.3.
- Admin je na srpskom (obrazac iz `page.tsx` ima srpske poruke), pa EN/DE tekstovi tamo nisu potrebni.

## 10. Pristupačnost

- Informacija nikad samo bojom ni samo ikonom: ikona plus tekst. Kontrast teksta najmanje 4.5:1 u svetloj i tamnoj temi.
- Ikone koje su dekoracija imaju `aria-hidden="true"`, a red alergena ima jedan tekstualni opis za čitače ekrana
  ("Sadrži: gluten, mleko. Može da sadrži tragove: susam").
- Slika jela danas ima `alt=""` (`MenuPage.tsx`), što je u redu dok su ime i cena u kartici; ovim radom se ne menja.
- Oznaka "nepoznato" je običan tekst, vidi se i bez ikona.
- Ciljevi dodira za eventualni filter najmanje 44 px; tastaturni fokus vidljiv.
- Dugme "Back to top" na meniju: nisam proveravao da li već postoji u guest-web; ovaj rad ga ne dodiruje.

## 11. Bezbednost

- Svaki upit je ograničen na `tenantId` (već pravilo repoa u `CLAUDE.md`). Upis prevoda proverava da `product_id` pripada tenantu
  iz principala, ne iz tela zahteva. Test za to je u odeljku 12.
- Gost token ostaje samo za čitanje kataloga; novi endpointi za pisanje se ne dodaju za goste.
- `description` je običan tekst: prikazuje se kao tekst u Reactu, bez `dangerouslySetInnerHTML`. Server odbija kontrolne znakove i
  ograničava dužinu na 500.
- Server ne šalje alergene gostu kad je flag isključen (odeljak 5).
- Neuspeh upisa deklaracije se vraća kao stvarna greška, ne tiho (pravilo "never fake success").

## 12. Redosled implementacije (više PR-ova)

PR 1: sadržaj bez baze (čist kod).

- `packages/contracts`: `ALLERGEN_CODES`, tip `AllergenCode`, funkcija `normalizeLegacyAllergen` (mapira `egg` na `eggs`, `milk` ostaje, itd.).
- Unit testovi za šifarnik. Ništa drugo ne zavisi od baze.

PR 2: migracija (samo chat 9 piše). Ovaj spec nudi sadržaj, ne fajl.

- Sledeći slobodan broj je procena `0066`; chat 9 proverava pre pisanja. Stil `0017_kds_sla_alert_marker.sql`, `IF NOT EXISTS`,
  `--> statement-breakpoint`, unos u `meta/_journal.json`, bez `drizzle-kit generate`.

```sql
-- Dish allergens + per-language descriptions (spec 2026-12-20-dish-allergens-description).
-- Why: products.allergens was free text where [] meant both "none" and "never entered"; we need an explicit
-- "unknown" state so guest-web never claims a dish is allergen-free without the owner's declaration.
ALTER TABLE products ADD COLUMN IF NOT EXISTS allergen_traces jsonb NOT NULL DEFAULT '[]'::jsonb;
--> statement-breakpoint
ALTER TABLE products ADD COLUMN IF NOT EXISTS allergens_declared_at timestamptz;
--> statement-breakpoint
ALTER TABLE products ADD COLUMN IF NOT EXISTS allergens_declared_by uuid;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS product_translations (
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  product_id  uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  lang        varchar(2) NOT NULL,
  description text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (product_id, lang),
  CONSTRAINT product_translations_lang_chk CHECK (lang IN ('sr', 'en', 'de')),
  CONSTRAINT product_translations_len_chk CHECK (char_length(description) <= 500)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS product_translations_tenant_idx ON product_translations (tenant_id);
--> statement-breakpoint
-- Legacy free-text codes: normalise the one known spelling drift. NOTHING is marked declared: every existing product
-- stays "unknown" until the owner confirms it.
UPDATE products SET allergens = (
  SELECT COALESCE(jsonb_agg(CASE WHEN v = 'egg' THEN 'eggs' ELSE v END), '[]'::jsonb)
  FROM jsonb_array_elements_text(allergens) AS v
) WHERE allergens @> '["egg"]'::jsonb;
```

Dva rizika koja chat 9 treba da razmotri: da li `UPDATE` radi bezbedno na velikoj tabeli (procena: tabela je mala) i da li
postoje tenanti sa već unetim šiframa koje nisu na listi (to se prijavljuje, ne briše). `allergens_declared_by` je bez FK namerno
dok se ne potvrdi tabela korisnika (procena).

PR 3: backend. `schema/index.ts` (nove kolone i tabela), `catalog.dto.ts` (`@IsIn`), `catalog.service.ts` (upis prevoda u transakciji,
`attachTranslations` jednim upitom), odgovor `GET /catalog/products`, flagovi u sesiji. Zavisi od PR 2.

PR 4: admin-web. Izbor alergena u tri položaja, potvrda deklaracije, tri polja opisa, prekidači, brojač artikala bez deklaracije.

PR 5: guest-web. Tip `Product`, kartica, detalj, i18n ključevi, tekst upozorenja. Flag isključen: prikaz identičan današnjem.

PR 6 (opciono): filter po alergenima, podsetnik o zastarelim deklaracijama.

Predloženi testovi, svaki treba da PADA bez izmene koju dokazuje:

1. `packages/contracts`: `ALLERGEN_CODES` ima tačno 14 jedinstvenih šifara; `normalizeLegacyAllergen('egg') === 'eggs'`. Pada dok šifarnik ne postoji.
2. `catalog.dto` ili e2e (`catalog.e2e-spec.ts` postoji): `POST /catalog/products` sa `allergens: ['bananas']` vraća 400. Pada danas, jer je
   dozvoljen bilo koji string (`catalog.dto.ts`, red 205). Mutacija: ukloni `@IsIn` i test mora da pada.
3. Isti spec: šifra u `allergens` i u `allergenTraces` istovremeno vraća 400.
4. `catalog.service` spec: artikal bez `declared_at` se vraća sa `allergensDeclared: false` čak i kad je lista prazna. Pada dok polje ne postoji.
   Pazi na lažnu prolaznost: fake DB harnesi ne računaju predikate koje ih niko nije naučio (`CLAUDE.md`), pa mutacija "obriši
   `IS NOT NULL` proveru" mora da obori test.
5. Tenant izolacija, Postgres nivo (`apps/cloud-api/test/postgres/`): upis prevoda za `product_id` drugog tenanta daje 404 i ne menja red.
   Mutacija: ukloni `tenantId` iz uslova i test pada.
6. Postgres nivo: `CHECK` odbija `lang = 'fr'` i opis duži od 500 znakova; migracija je ponovljiva (`IF NOT EXISTS`) što
   već proverava `migrations.postgres.spec.ts` za raspon koji sami pišemo.
7. Guest sesija: sa isključenim flagom odgovor `GET /catalog/products` za gost token ne sadrži `allergens` ni `descriptions`. Mutacija: ukloni
   uslov flaga.
8. `guest-web`: komponenta kartice sa `allergensDeclared: false` prikazuje tekst `allergen.unknown` i NE prikazuje "ne sadrži".
   Mutacija: promeni uslov na `allergens.length === 0` i test pada.
9. `guest-web`: deklarisan artikal sa praznim nizom prikazuje rečenicu iz 8.3, ne po pojedinačnom alergenu.
10. `guest-web` `i18n.test.ts`: svaki `allergen.*` ključ postoji na SR, EN i DE.
11. `guest-web`: prevod opisa pada na `description` kad nema reda za jezik, a na ništa kad nema ni njega.
12. Admin-web: obrazac bez potvrde deklaracije šalje `allergensDeclared: false`, i ne šalje prazan niz kao tvrdnju.

## 13. Otvorena pitanja za vlasnika

1. Da li uključujemo samo jedan prekidač za alergene i opise ili dva odvojena? Predlog: dva, oba isključena.
2. Da li tvrdnja "kuhinja u kojoj se koriste svi alergeni, tragovi mogući" važi za sve vaše objekte, ili da bude opcija po lokaciji?
3. Ko pravno pregleda tekst upozorenja i prevode naziva alergena pre uključenja kod prvog klijenta? Ovaj spec ne sme da bude jedini izvor.
4. Gde čuvamo prekidače: u `tenants.branding` (brz put, ali je to estetski objekat), ili u novoj koloni/podešavanju tenanta?
5. Da li želite i prevod naziva jela, ne samo opisa? To je veći posao (isti obrazac, ali dve tabele i veći admin ekran).
6. Ko unosi alergene za postojeći meni: osoblje po artiklu, ili uvozom iz tabele? Do tada su svi artikli "nepoznato" i gost to vidi.

## 14. Sažetak

1. Danas: jedan opis bez jezika i `allergens` kao niz slobodnog teksta (`schema/index.ts`, `catalog.dto.ts`); gost-web ništa od toga ne prikazuje.
2. Najveći rizik: prazan niz znači i "nema" i "nije uneto"; predlog je kolona `allergens_declared_at` (NULL je "nepoznato").
3. Šifarnik: 14 EU šifara u `packages/contracts`, validacija `@IsIn`, i normalizacija `egg` u `eggs`.
4. Opisi: tabela `product_translations` (SR, EN, DE), rezervni tekst je postojeći `description`.
5. Gost: ikona plus tekst, "nepoznato" je vidljivo stanje, "ne sadrži" samo kao rečenica o deklarisanom jelu.
6. Flag: dva prekidača, podrazumevano isključeni; server ne šalje alergene gostu dok je flag isključen.
7. PR-ovi: contracts, migracija (chat 9), backend, admin, guest, opciono filter; 12 predloženih testova sa mutacijama.
8. Ništa nije pokrenuto; pravni tekst i prevodi zahtevaju stručni pregled pre uključenja.
