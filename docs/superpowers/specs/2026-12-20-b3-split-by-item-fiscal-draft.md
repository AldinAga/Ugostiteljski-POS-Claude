# B3: fiskalni račun pri podeli po stavkama (nacrt, bez koda)

Status: nacrt plus skelet iza flag-a (vidi „Skelet“ niže). Logika izdavanja se ne piše dok računovođa
ne odgovori na pitanje 6 u `docs/billing/pitanja-za-knjigovodju.md` (Admin Panel repo).

## Šta danas radi

- Za jedan sto/porudžbinu gateway izdaje jedan fiskalni dokument. `fiscal_documents.payments` je lista
  `[{paymentType, amountMinor}]`, pa jedan račun već nosi više načina plaćanja (gotovina + kartica).
- Jedinstveni indeks nad (porudžbina, `transaction_type`) odbija drugi račun iste vrste za istu
  porudžbinu. Isti indeks čuva od dvostrukog storna.
- Storno je pun: gateway ga gradi iz sačuvane originalne stavke, plaćanja i broja, pa kasa ne može da
  pošalje drugačiji.

## Varijanta A: jedan račun, više načina plaćanja (preporuka dok računovođa ne odgovori)

- Podela po stavkama ostaje stvar kase: kasa računa ko je šta platio i samo zbir po načinu plaćanja
  ide u `payments`. Fiskal vidi jedan račun, ceo iznos, više tendera.
- Nema promene šeme ni novog tipa računa. Storno ostaje pun.
- Cena: gost ne dobija sopstveni fiskalni račun. Ako zakon to traži, ova varijanta ne važi.

## Varijanta B: poseban fiskalni račun po gostu (samo ako računovođa kaže da je obavezno)

Račun po gostu je običan `Normal` račun sa podskupom stavki. Novi tip računa nije potreban.

1. Indeks: (porudžbina, `transaction_type`) mora da postane (porudžbina, `transaction_type`, redni
   broj podele). Bez toga se drugi račun odbija. Ovo je jedina izmena šeme i mora ići kao nova verzija
   šeme gatewaya.
2. Podela je atomska: ili se izda svih N računa, ili nijedan nije označen kao naplaćen. Zbir stavki svih
   računa mora da bude jednak porudžbini, a to proverava server, ne kasa.
3. Storno je po računu (referent je broj tog računa), ne po porudžbini. Storno cele porudžbine znači N
   storna.
4. Bakšiš nije u računu dok računovođa ne potvrdi da nije promet.
5. Deo jedne stavke (trećina pice) traži razlomačku količinu. Da li fiskalni uređaj prima razlomačku
   količinu i do koliko decimala, nije proveravano; proverava se pre bilo kakvog koda.

## Zaštita pre koda

- Iza flag-a koji je isključen. Dok je isključen, ponašanje je tačno današnje (Varijanta A).
- Test koji pada bez izmene: dva računa za istu porudžbinu prolaze samo uz flag i novi indeks; zbir
  stavki koji ne daje ukupan iznos se odbija.

## Skelet (u kodu, iza flag-a, bez izdavanja)

- `FISCAL_SPLIT_BY_ITEM=1` (podrazumevano isključen; svaka druga vrednost osim `1` i praznog odbija start).
- Šema v28: `fiscal_documents.split_index INTEGER NOT NULL DEFAULT 0` i jedinstveni indeks proširen na
  (tenant, lokacija, porudžbina, `transaction_type`, `split_index`). Sve postojeće i obične račune nosi
  `split_index = 0`, pa je pravilo „jedan račun po porudžbini“ nepromenjeno.
- API: `POST /fiscal/invoices` prima opcionalno `split: { index, count }`. Bez flag-a: 409
  `SPLIT_BY_ITEM_DISABLED`. Sa flag-om: 400 ako je `index` veći od `count`, inače 501
  `SPLIT_BY_ITEM_NOT_IMPLEMENTED`. U oba slučaja nijedan dokument ni događaj nije upisan.
- Izdavanje (atomska podela, provera zbira stavki, storno po računu) nije napisano; čeka odgovor.

## Pitanje za računovođu (tačan tekst, dopuna pitanja 6)

Kad se račun za sto deli po stavkama, da li je za svakog gosta obavezan poseban fiskalni račun sa
njegovim stavkama, ili je dovoljan jedan fiskalni račun za ceo sto sa više načina plaćanja? Ako je
potreban račun po gostu: kako se računa deo jedne stavke (trećina pice), da li bakšiš ulazi u promet,
i da li se storno radi po računu gosta ili za ceo sto?

## Pitanja za računovođu o licencnom zaključavanju (pitanja 7 i 8; šalje ih samo vlasnik)

7. Ako je promet naplaćen u trenutku kad fiskalni uređaj (PFR) nije dostupan, sme li se račun
   fiskalizovati naknadno, i u kom roku?
8. Sme li zaključavanje licence našeg softvera da bude razlog da promet ostane bez fiskalnog
   računa? Naše polazište je da ne sme: već prihvaćen promet mora dobiti račun, pa zaključan
   gateway i dalje izdaje fiskalni račun za porudžbinu otvorenu pre zaključavanja, a nove
   dokumente (avans, nova porudžbina, storno) ne izdaje.

## Otvoreno

- Odgovor računovođe (pitanje 6): jedan račun ili račun po gostu, delimična stavka, bakšiš.
- Provera fiskalnog uređaja: razlomačka količina i više računa za isti sto u istom trenutku.
