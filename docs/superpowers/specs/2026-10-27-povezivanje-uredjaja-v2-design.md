# Povezivanje gateway-a i uređaja, verzija 2 — „dalje, dalje, gotovo“

Datum: 2026-10-27. Status: predlog, čeka odobrenje vlasnika.
Zamenjuje korisnički tok iz `docs/plans/2026-10-19-wizard-onboarding.md` (Admin Panel); zaštitni
slojevi iz te grane (tajni ključ po uređaju, SHA-256 u bazi, ograničenje pokušaja, opoziv, provera
porekla zahteva) ostaju i nadograđuju se.

## Zašto

Vlasnik je na stagingu prošao postojeći tok i zapeo: dve adrese (`:13001/uredjaj` u oblaku i
`:13100` na gateway-u) između kojih uređaj skače bez objašnjenja, poseban kod od 8 znakova za
svaki uređaj koji se prepisuje sa računara na uređaj i brzo ističe, biranje stanice pre koda,
uparivanje koje se gubi u anonimnom prozoru, „ranije upisani uređaji“ koji moraju ponovo. Uz to
instalacija samog gateway-a nema nikakav vodič (ručni `.env`, `install-service.js`, fiksna adresa
po README-u).

Vlasnikov zahtev: ceo postupak iz početka, toliko jednostavan da je „next, next, next“, sa
zaštitom na vrhunskom nivou, plus čarobnjak za instalaciju gateway-a u lokalu.

## Ciljevi

1. Instalacija gateway-a: jedan instalacioni program za Windows, koraci „Dalje“, na kraju gateway
   radi kao servis i povezan je sa lokalom.
2. Dodavanje kase ili kuhinjskog ekrana: na novom uređaju se otvori JEDNA adresa (ili skenira QR),
   a vlasnik ga odobri jednim klikom. Na uređaju se ništa ne kuca osim PIN-a zaposlenog na kasi.
3. Zaštita jača nego danas: tajna uređaja ne može da se iskopira iz pregledača, nijedan uređaj
   ne ulazi bez odobrenja prijavljenog vlasnika ili menadžera, sve je zapisano u dnevnik.

## Ne-ciljevi

- Promena prijave zaposlenih PIN-om, smena, naplate, fiskalizacije.
- Rad bez gateway-a (kasa direktno na oblak) ostaje kakav jeste.
- Linux/NAS instalacija za lokale (ostaje Docker za naš staging; čarobnjak je za Windows).

## Anti-ciljevi (ovo bi bio neuspeh i kad tehnički radi)

- Bilo koji korak u kome vlasnik mora da prepisuje dugačak kod ili adresu.
- Uređaj koji uđe u lokal samo zato što je neko u istoj Wi-Fi mreži otvorio adresu.
- Poruke na engleskom, ili poruke koje ne kažu šta da se uradi dalje.
- Tihi gubitak uparivanja (anonimni prozor, promena adrese) bez jasnog uputstva na ekranu.

## Pristupi koje sam razmotrio

|                                    | Kako se dodaje uređaj                                                                                                                                                                                          | Dobro                                                                                                                                 | Loše                                                                   |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **A. Odobravanje (predlog)**       | Uređaj otvori adresu gateway-a i pokaže „broj za proveru“ (npr. **48 21 73**); vlasnik u „Povezivanje restorana“ vidi uređaj koji čeka sa istim brojem, izabere Kasa ili Kuhinja + stanicu i klikne **Odobri** | Na uređaju se ništa ne kuca; vlasnik je prijavljen, pa je odobrenje autentikovano; broj za proveru sprečava odobravanje tuđeg uređaja | Treba izgraditi listu „čeka odobrenje“ i odobravanje u realnom vremenu |
| B. Današnji kod, samo jedna adresa | Kod se pravi na računaru i kuca na uređaju, ali uvek na adresi gateway-a                                                                                                                                       | Najmanje izmena                                                                                                                       | I dalje prepisivanje i istek koda — upravo ono što je vlasnika zbunilo |
| C. QR na uređaju, telefon vlasnika | Uređaj pokaže QR, vlasnik ga skenira telefonom na kome je prijavljen                                                                                                                                           | Najbrže kad je telefon pri ruci                                                                                                       | Zavisi od kamere i prijave na telefonu; ne radi sa računara            |

Predlog: **A**, a QR iz C dolazi kao besplatan dodatak — QR na ekranu „čeka odobrenje“ vodi
pravo na stranu za odobravanje tog uređaja, za vlasnika koji drži telefon. Kod iz B ostaje samo
kao rezervni put kad nema interneta (postojeći šestocifreni kod sa kase menadžera).

## Tok 1 — čarobnjak za instalaciju gateway-a (Windows)

Jedan fajl `UgostiteljskiPOS-Gateway-Setup.exe`, potpisan (isti ključ kao ažuriranja iz ADR-0021).

1. **Dobrodošli.** „Ovaj računar postaje lokalni server vašeg lokala. Kase i kuhinja rade preko
   njega i kad nestane interneta.“ → Dalje.
2. **Provera računara.** Automatski, sa zelenim kvačicama: Windows 10/11 64-bit, slobodan prostor,
   mrežni kabl ili Wi-Fi, internet do oblaka, port 13100 slobodan. Ako nešto ne valja: jedna
   rečenica šta uraditi i dugme „Proveri ponovo“.
3. **Instalacija.** Traka napretka. Program sam: raspakuje Node runtime i gateway (bez instaliranja
   Node-a na sistem), registruje Windows servis sa automatskim pokretanjem i ponovnim pokretanjem
   posle pada, dodaje pravilo u Windows zaštitni zid samo za privatnu mrežu, samo za port 13100.
4. **Stalna adresa.** Prikaže adresu računara (npr. `192.168.1.50`) i objasni jednom rečenicom da
   ruter treba da je „rezerviše“. Dugme „Pokaži mi kako“ otvara kratko uputstvo; korak se može
   preskočiti, jer gateway već sam javlja oblaku novu adresu i uređaji je sami preuzimaju
   (samopreuzimanje iz prethodne verzije).
5. **Poveži sa lokalom.** Čarobnjak (zapravo lokalna strana gateway-a u ugrađenom prozoru) pokazuje
   veliki **kod gateway-a** i QR. Tekst: „Na računaru ili telefonu otvorite Upravljanje lokalom →
   Povezivanje restorana → Dodaj gateway i upišite ovaj kod.“ Kad vlasnik potvrdi u admin-u, ekran
   sam pređe na zeleno: „Povezan sa: Dunja — Lokal 1“.
6. **Gotovo.** Prikaže adresu i QR za dodavanje uređaja („Na svakoj kasi i kuhinjskom ekranu
   otvorite ovu adresu“), dugme „Odštampaj nalepnicu“ (A6 nalepnica sa QR-om i adresom za
   lepljenje na gateway) i „Otvori Upravljanje lokalom“.

Zašto kod ide sa gateway-a ka admin-u, a ne obrnuto kao danas: vlasnik kuca na mestu gde je već
prijavljen, a gateway ne mora da zna ništa unapred. Gateway pri prvom pokretanju sam napravi svoj
par ključeva; kod gateway-a je kratki otisak zahteva koji je gateway poslao oblaku.

## Tok 2 — dodavanje kase ili kuhinjskog ekrana

Na novom uređaju (kasa, tablet):

1. Otvori adresu sa nalepnice (ili skeniraj QR). Strana gateway-a pita samo jedno, velikim
   dugmićima: **„Ovo je kasa“** / **„Ovo je kuhinjski ekran“**.
2. Ekran „Čeka odobrenje“: naziv uređaja koji je predložio sam (npr. „Kasa 2“), **broj za proveru
   48 21 73**, QR za vlasnikov telefon, tekst „Vlasnik ili menadžer treba da odobri ovaj uređaj u
   Upravljanju lokalom.“ Ekran čeka sam, bez osvežavanja.

Kod vlasnika („Povezivanje restorana“, ili na telefonu posle skeniranja QR-a):

3. Na vrhu iskače kartica **„Novi uređaj čeka: Kasa 2 · broj 48 21 73“**. Vlasnik proveri da je
   broj isti kao na uređaju, za kuhinju izabere stanicu (ako postoji samo jedna, već je izabrana),
   po želji promeni ime, klikne **Odobri**. Dugme **Odbij** briše zahtev.
4. Uređaj za sekundu prelazi sam: kasa na unos PIN-a, kuhinja na tablu svoje stanice.

To je ceo postupak: jedna adresa, dva klika na uređaju, jedan na računaru.

Promena stanice na kuhinji, uklanjanje uređaja i zamena gateway-a ostaju gde su (PIN menadžera
na kuhinji; „Ukloni uređaj“ i „Zameni gateway“ u admin-u).

Bez interneta: gateway ne može da pita oblak, pa se lista „čeka odobrenje“ prikazuje na **kasi
na kojoj je prijavljen menadžer** (postojeći put „Dodaj uređaj“ sa šestocifrenim kodom se zamenjuje
istim odobravanjem na kasi). Gateway zapisuje odobrenje i javlja ga oblaku kad se veza vrati.

## Zaštita

1. **Tajna koja ne može da se iskopira.** Uređaj pri uparivanju napravi par ključeva u pregledaču
   (WebCrypto ECDSA P-256, `extractable: false`, čuva se u IndexedDB). Gateway pamti samo javni
   ključ. Umesto današnjeg trajnog ključa u localStorage koji se šalje uz svaki zahtev, uređaj
   na izazov gateway-a potpiše jednokratnu vrednost i dobije kratkotrajni token (15 min, obnavlja
   se sam). Ukradeni token važi minute, a privatni ključ ne izlazi iz pregledača ni kroz XSS
   (može da se koristi dok je strana otvorena, ali ne i da se odnese).
2. **Niko ne ulazi bez odobrenja.** Zahtev za uparivanje sam ne daje nikakav pristup. Odobrava
   samo prijavljena osoba sa dozvolom za upravljanje uređajima, u admin-u ili na kasi menadžera.
   Broj za proveru (6 cifara izvedenih iz javnog ključa uređaja) mora da se poklopi, kao kod
   Bluetooth uparivanja, pa se ne može greškom odobriti tuđi uređaj iz iste mreže.
3. **Zahtevi su retki i kratko žive.** Najviše 5 zahteva na čekanju po gateway-u, svaki ističe za
   10 minuta, ograničenje broja zahteva po IP adresi, primaju se samo iz lokalne mreže.
4. **Gateway ↔ oblak.** Gateway ima svoj par ključeva (privatni ključ zaštićen Windows DPAPI-jem
   na nivou servisa). Oblak vezuje gateway za lokal po javnom ključu; svaki poziv gateway-a je
   potpisan. Kod gateway-a iz Toka 1 je jednokratan, važi 15 minuta, a vezivanje je uslovni
   UPDATE (pravilo projekta „claim, don't check-then-write“).
5. **Opoziv odmah.** „Ukloni uređaj“ briše javni ključ na gateway-u i u oblaku; otvoreni socket
   kuhinje se zatvara, uređaj za najviše minut pokazuje „Uređaj je uklonjen“.
6. **Dnevnik.** Svaki zahtev, odobrenje, odbijanje, uklanjanje i zamena gateway-a ide u postojeći
   audit log sa imenom osobe koja je odobrila.
7. **Instalacioni program.** Potpisan ključem za ažuriranja; gateway servis radi pod
   ograničenim nalogom; zaštitni zid otvara samo port 13100 i samo za privatnu mrežu.
8. **Anonimni prozor.** Strana na uređaju proveri da li je pregledač privatan (trajno skladište
   odbijeno) i pre uparivanja kaže: „Ovaj prozor je privatan i zaboraviće uparivanje. Otvorite
   običan prozor.“

## Šta nestaje iz današnjeg toka

- Kodovi od 8 znakova za kase i kuhinje (kod ostaje samo za gateway, u Toku 1).
- Početna strana `/uredjaj` kao obavezna stanica i prebacivanja `#sacuvaj=` / `#preuzmi=` između
  dve adrese. `/uredjaj` ostaje samo kao „pronađi moj gateway“ za uređaj koji ima internet a ne
  zna adresu; nalepnica i QR čine je nepotrebnom u svakodnevnom radu.
- Stari ključevi u localStorage: uređaji upareni starim putem jednom dobiju ekran „Ponovo
  povežite ovaj uređaj“ i prolaze Tok 2 (na stagingu ih ima nekoliko, u produkciji nijedan).

## Šta ostaje iz postojeće grane

Gateway proksi ka oblaku, provera porekla, ograničenje PIN pokušaja (i deljeni limit za nove
uređaje), heartbeat i lista uređaja „Na mreži“, samopreuzimanje posle promene adrese, „Zameni
gateway“, opoziv sa kaskadom, tekstovi na srpskom.

## Odluke koje sam doneo sam (posle provere graditelja)

- **Broj za proveru je odbrana i od napadača, ne samo od zabune.** Broj bira gateway, slučajno
  (6 cifara, jedinstven među zahtevima na čekanju), i vezuje ga za zahtev na svojoj strani; ni
  uređaj ni napadač ne utiču na njega. (Prvobitna ideja da se broj izvodi iz javnog ključa uređaja
  bila je složenija bez dobitka, a na http adresi pregledač ni nema SHA-256.) Uz najviše 5 zahteva na čekanju i
  ograničenje po IP-u, šansa da pogodi tuđi broj je oko jedan u milion po pokušaju. Dva zahteva
  sa istim brojem se oba prikazuju, a admin traži da se jedan odbije pre odobrenja.
- **Kako odobrenje stiže do gateway-a.** Oblak je izvor istine kad ima interneta. Gateway, dok
  ima zahteva na čekanju, pita oblak svake 2 sekunde (postojeća veza gateway → oblak), inače ide
  uobičajeni heartbeat. Bez interneta odobrava se na kasi menadžera; gateway to šalje oblaku kad
  se veza vrati, a oblak može samo da zapiše takvo odobrenje, ne i da ga poništi tiho (za
  uklanjanje postoji „Ukloni uređaj“, kao i danas za offline uparene uređaje).
- **Kod gateway-a nije otisak, nego slučajan kod.** Gateway pri prvom pokretanju pošalje oblaku
  svoj javni ključ (neautentikovan poziv, ograničen po IP-u, zapis ističe za 15 minuta) i dobije
  slučajan kod od 8 znakova (azbuka bez sličnih znakova, oko 40 bita). Kod može da iskoristi samo
  prijavljen vlasnik, uz ograničenje pokušaja po nalogu; vezivanje je uslovni UPDATE.
- **Veza gateway → oblak u ovoj rundi ostaje postojeća** (tajna gateway-a, sada zaštićena
  DPAPI-jem na disku umesto u `.env`). Potpisivanje svakog poziva gateway-a ostaje za kasnije.
  Kratkotrajni token uređaja gateway prevodi u postojeći identitet terminala prema oblaku, pa se
  čuvari u oblaku ne prepisuju. Gateway-i i uređaji na stagingu se jednom ponovo povezuju.

## Odluke vlasnika (2026-10-27)

1. **HTTPS u lokalu: DA, pod našim domenom.** Svaki gateway dobija ime pod našim domenom koje
   pokazuje na njegovu lokalnu adresu, sa pravim sertifikatom koji oblak sam izdaje i obnavlja
   (DNS-01 izazov preko DNS-a pod našom kontrolom). Ključ uređaja je zaključan u pregledaču
   (WebCrypto, `extractable: false`). Koji domen i kod kog DNS dobavljača: pitanje za plan, ne
   menja dizajn.
2. **Authenticode sertifikat: kasnije.** Instalacioni program se pravi tako da se potpis doda bez
   izmena; dok ga nema, Windows pri prvom pokretanju pita „Ipak pokreni“, i uputstvo to kaže.
3. **Postojeća grana: prvo se završe ispravke (Start u kuhinji, smena, napomene, kuhinjska veza),
   grana `wizard-onboarding` se spaja u `master`, a ovaj tok se gradi na novoj grani.**

## Pitanja za vlasnika (odgovorena gore)

1. **HTTPS u lokalu.** Zaključani ključ u pregledaču (WebCrypto) i trajno skladište rade samo na
   zaštićenoj (https) adresi, a gateway danas radi na `http://192.168.x.x`. Rešenje kakvo koristi
   Plex: svaki gateway dobija ime pod našim domenom (npr. `gw-7k2m.lokal.<naš-domen>.rs`) koje
   pokazuje na njegovu lokalnu adresu, sa pravim sertifikatom koji oblak obnavlja sam. Uređaji
   ne traže nikakvu instalaciju. Cena: domen i DNS pod našom kontrolom. Bez toga ključ ostaje kao
   danas (trajni, u localStorage), uz ostala poboljšanja.
2. **Sertifikat za potpis instalacionog programa (Authenticode).** Bez njega Windows pri
   pokretanju pokaže plavo upozorenje „Windows je zaštitio vaš računar“. Sertifikat se kupuje
   godišnje.
3. **Postojeća grana.** Završiti ispravke (Start u kuhinji, smena, napomene, kuhinjska veza),
   spojiti postojeći rad u `master`, pa graditi ovaj tok na novoj grani; ili zadržati spajanje
   dok novi tok ne bude gotov.

## Otvoreno za graditelja

- Tačan oblik izazova i tokena između uređaja i gateway-a (JWT ili sopstveni format), i kako
  gateway taj token prevodi u postojeći identitet terminala prema oblaku.
- Alat za pravljenje instalacionog programa (NSIS, Inno Setup ili WiX) i kako se Node runtime
  pakuje; nalepnica kao PDF ili HTML za štampu.
- Kako admin prima zahteve u realnom vremenu (postojeći socket ili kratko osvežavanje).
- Redosled uvođenja: predlog je prvo Tok 2 sa odobravanjem (najveći dobitak za vlasnika), zatim
  ključevi u pregledaču, pa instalacioni program.

## Raniji kvar kuhinjskog socketa (ispravljen)

Kuhinjski socket preko gateway-a bio je kratko „Uživo“, pa „Oflajn“. Uzrok: `@fastify/websocket`
je obmotao rutu `/ws/kds` i zatvarao svaki socket (1005) odmah posle upgrade-a. Ispravljeno
commit-om `441d332` (27.10.2026); klijent „Uživo“ prikazuje tek po prvom okviru servera.
Pokriveno testom `kds-socket-through-gateway.test.ts`. Provera sa pravim oblakom i pravim
kuhinjskim ekranom nije rađena.
