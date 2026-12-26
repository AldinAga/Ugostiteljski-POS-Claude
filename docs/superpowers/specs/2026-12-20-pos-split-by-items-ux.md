# Kasa B3: podela računa po stavkama (UX plan)

Status: plan i komponente iza isključenog flag-a. Ništa nije priključeno na `PaymentPage`.
Flag: `VITE_ENABLE_SPLIT_BY_ITEMS` (`config.features.splitByItems`, podrazumevano `false`).

## Problem

Danas kasa deli račun samo na jednake delove ili na ručno ukucan iznos
(`features/payment/AddPaymentPanel.tsx`). Za sto od šest ljudi koji su jeli različito konobar
računa na papiru. B3 mu daje da svaki gost plati tačno svoje stavke, a da jednu stavku
(flaša vina) podele na N delova.

## Tok na ekranu (375 px, jedna kolona)

1. Lista stavki računa, svaka kao red od najmanje 44 px. Dodir na red bira celu stavku
   (`aria-pressed`), drugi dodir je skida.
2. Izabrana stavka dobija red „Deli na [−] N [+]“. Prvo „+“ prelazi sa cele stavke na 2 dela,
   „−“ sa 2 dela vraća na celu stavku. Najviše 20 delova, kao i kod jednakih delova.
3. Stavka sa ostatkom manjim od cene pokazuje „Preostalo X od Y“. Plaćena stavka je siva,
   piše „Plaćeno“ i ne može se izabrati.
4. Podnožje: „Za naplatu“ (zbir izabranog) i dugme „Naplati“. Dugme je isključeno dok je zbir 0.
5. „Naplati“ predaje spisak `{ orderItemId, amountMinor }` i zbir. Način plaćanja (keš/kartica,
   kusur) ostaje u postojećem `AddPaymentPanel`-u: B3 samo određuje IZNOS i njegovu raspodelu.

## Brojevi

- Sve u celobrojnim najmanjim jedinicama (`*Minor`), nikad float.
- Deo stavke se računa od onoga što je JOŠ dugovano, ne od cene: gost koji je već platio deo
  stavke ostavlja ostalima ravnomernu podelu ostatka. Neparna para ide prvim delovima
  (`splitShares`, isto kao kod jednakih delova).
- Jedan gost uzima jedan deo, pa je `index` u izboru uvek 0. Posle plaćanja ostatak se ponovo
  čita i sledeći gost opet uzima prvi deo, pa zbir delova uvek pada tačno na ostatak.

## Izvor stanja

- Online: `GET /orders/:id/item-balances`, niz `{ orderItemId, lineTotalMinor, allocatedMinor,
remainingMinor }` (`order.controller.ts`, dozvola `orders.read`).
- Offline: `localBalances(lines, booked)` iz `itemSplitMath.ts` računa isti oblik iz stavki
  računa i raspodela već knjiženih na ovoj kasi. Kad se mreža vrati, odgovor oblaka je izvor
  istine i zamenjuje lokalni račun.

## Pristupačnost i tema

- Tamna tema preko postojećih `--color-*` promenljivih, bez novih boja. Fokus `:focus-visible`
  sa 3 px obrubom.
- Dugmad `aria-label` na srpskom, brojač delova je `<output aria-live="polite">`.
- Prelaz boje obruba samo uz `prefers-reduced-motion: no-preference`.
- Plaćeno se ne označava samo bojom: piše i tekst „Plaćeno“.

## Šta ovaj PR sadrži

- `features/splitByItems/itemSplitMath.ts` (+ test): čista matematika.
- `features/splitByItems/SplitByItemsPanel.tsx` + `.css` (+ test): komponenta, bez dohvata podataka.
- `config.features.splitByItems` i `.env.example`.

## Šta čeka (gateway PR, chat 3)

1. Klijent za `item-balances` i za plaćanje sa raspodelom po stavkama (oblik tela zahteva
   određuje gateway PR; ovde ga ne pogađamo).
2. Ugradnja u `PaymentPage` iza flag-a i izbor „Po stavkama“ pored „Jednaki delovi“.
3. Lokalno knjiženje raspodela u offline redu.
4. Provera na NAS stagingu (kasa 18081) pre nego što se flag upali.

## Nije provereno

Interakcija (dodir, brojač) nije pokrivena testom u pregledaču, samo statički prikaz i matematika.
Raspored na 375 px nije gledan na ekranu.
