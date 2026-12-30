# Prvi restoran sa PFR uređajem: kontrolna lista

Za vlasnika i računovođu, pre prve naplate sa pravim fiskalnim uređajem (PFR). Nema tajni: ključeve i
lozinke unosi vlasnik u samu aplikaciju, nikad u dokument ni u čet. Pitanja koja su već napisana:
`racunovodja-otvorena-pitanja.md` (računovođa) i `pfr-dobavljac-pitanja-deduplikacija.md` (dobavljač).

## 1. Šta mora vlasnik

- [ ] Odluka da li prvi restoran radi samo preko PFR-a ili i preko SEF-a. U kasi nema SEF-a.
- [ ] Pisani odgovori PFR dobavljača na pitanja 1, 2 i 3 iz dokumenta za dobavljača (da li ponovljen zahtev
      sa istim `RequestId` vraća isti račun). Bez njih ispad uređaja duži od nekoliko minuta ostaje rizik
      od duplog računa i ne puštamo restoran u rad.
- [ ] Odgovor dobavljača na pitanje 10 (uređaj posle odustajanja kase, kad radnik račun vrati u red): da li
      vraća ranije izdat račun ili izdaje novi, i kako radnik na uređaju proverava da li je račun izdat.
- [ ] Adresa uređaja (`baseUrl`) i pristupni ključ uređaja. Ključ upisuje vlasnik u podešavanje fiskalnog
      profila, kasa čuva samo njegovu oznaku (`api_key_ref`), vrednost ne ide u fajl ni u čet.
- [ ] Fiskalni profil lokacije prebačen sa probnog (`mock`) na `http`. Probni provajder u produkciji kasa
      odbija, pa račun ne može da se izda dok se to ne uradi.
- [ ] Ko je supervizor: osoba čiji PIN odobrava ponovno slanje računa koji je kasa napustila i storno.
      Ona i kasir moraju imati odgovarajuće dozvole (refund).
- [ ] Prag iznosa iznad koga storno traži odobrenje supervizora (podešava se u fiskalnom profilu).
- [ ] Licenca restorana aktivna i pokrivena unapred. Ističe li ili se suspenduje, naplata otvorenih računa
      i njihov fiskalni račun rade dalje, ali storno, kopija i ponovno slanje stoje dok se licenca ne obnovi.
- [ ] Pozitivan test pre otvaranja: jedan pravi račun na pravom uređaju, uporediti iznos, poreske oznake i
      QR kod sa onim što uređaj odštampa.
- [ ] Plan za dan kad uređaj ne radi: ko se zove, i šta kasir radi sa gostom (zavisi od odgovora
      računovođe na pitanja 2 i 3).

## 2. Šta mora računovođa

- [ ] Poreske oznake i stope za jela i pića. Kasa danas šalje jednu oznaku (Đ) za svaku stavku; ako
      restoran ima i druge stope, to se mora rešiti pre otvaranja (pitanje 6).
- [ ] Sme li prodaja da se naplati kad PFR ne radi i u kom roku se tada izdaje račun (pitanja 2 i 3).
- [ ] Sme li prekid licence da ostavi naplaćenu prodaju bez fiskalnog računa (pitanje 4, i 17 do 20).
- [ ] Storno: kasa danas radi samo pun storno računa, ne delimičan (pitanje 13). Potvrditi da je dovoljno.
- [ ] Avansni račun: oznaka, odbijanje na konačnom računu, kopija (pitanja 11, 12 i 14).
- [ ] Da li su Z i X izveštaji obavezni; u kasi ih nema (pitanje 15).
- [ ] Arhiva žurnala uređaja i rok čuvanja; kasa žurnal uređaja ne čuva (pitanje 5).
- [ ] Bakšiš: ulazi li u promet i sme li van računa; do odgovora ga nema na računu (pitanje 9).
- [ ] Podela računa po gostu i način plaćanja na jednom računu (pitanja 7, 8 i 10 u odeljku o podeli).
- [ ] Gotovina u evrima: kasa je nema (pitanje 16).

## 3. Šta kasa već radi, a šta ne

Radi:
- Račun se prvo upisuje u red pa šalje; pad veze ne gubi račun. Posle 5 neuspešnih pokušaja račun se
  označava kao odustao (`failed_terminal`) i čeka čoveka.
- Supervizor takav račun vraća u red dugmetom „Pošalji ponovo“ uz svoj PIN. Ostaje isti dokument sa istim
  `RequestId`, nikad drugi račun; ko je poslao i ko je odobrio ostaje upisano.
- Ponovno slanje se odbija ako je uplata tog računa poništena ili promenjena (račun bi bio neistinit).
- Zaključana licenca ne briše red: već stavljeni računi se šalju i dalje.

Ne radi, i vlasnik to zna pre otvaranja:
- Nema SEF-a, Z/X izveštaja, evra, delimičnog storna, ni arhive žurnala uređaja.
- Odustali račun se ne vraća sam; dok ga niko ne vrati u red, prodaja je naplaćena a račun nije izdat.
  Neko mora svakog dana da pogleda listu nedavnih računa.
- Odgovori dobavljača na pitanja o ponovljenom slanju nisu stigli; do tada ponovno slanje nije dokazano
  bezbedno protiv duplog računa na pravom uređaju.

## 4. Redosled na dan puštanja u rad

1. Odgovori dobavljača i računovođe stigli i upisani ovde (datum, ko je odgovorio).
2. Profil prebačen na `http` sa ključem koji je upisao vlasnik.
3. Jedan probni račun na pravom uređaju i poređenje sa odštampanim.
4. Jedan namerno prekinut račun (isključen kabl) pa vraćanje u red uz PIN supervizora; proveriti na
   uređaju da je izdat tačno jedan račun.
5. Tek tada prva prava naplata.
