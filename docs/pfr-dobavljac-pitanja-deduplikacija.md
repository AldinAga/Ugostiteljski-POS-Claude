# Pitanja za PFR dobavljača: ponovljeno slanje istog računa

Kasa ponekad mora da pošalje isti račun dvaput. Razlog je prekid veze, odgovor koji nije stigao u 15 sekundi, greška 5xx ili restart računara. U svakom od tih slučajeva uređaj je možda već izdao račun. Dupli fiskalni račun nastaje samo ako uređaj ponovljeni zahtev ne prepozna.

Šta kasa šalje: HTTP zaglavlje `RequestId` sa jedinstvenim brojem računa, svaki put istim, i telo zahteva koje je pri svakom pokušaju identično. Posle neuspeha kasa ponovi slanje do 5 puta, posle 3, 6, 12 i 24 sekunde. Kasa ne proverava unapred da li je uređaj već izdao taj račun. Zaštita od duplog računa zavisi samo od odgovora na pitanja ispod.

1. Ako stigne drugi zahtev sa istim `RequestId` i istim telom, da li uređaj vraća isti račun (isti broj, potpis i QR kod), ili izdaje novi?
2. Koliko dugo uređaj pamti `RequestId`? Važi li to posle restarta uređaja, posle nestanka struje, posle jednog dana?
3. Šta uređaj odgovara na ponovljen zahtev: 200 sa originalnim računom, ili grešku (koji kod)? Kasa greške 4xx smatra trajnim neuspehom i više ne šalje, pa bi „već izdato" kao greška 4xx ostavilo račun označen kao neizdat iako postoji.
4. Šta se dešava ako ponovljeni zahtev stigne dok se prvi još obrađuje (naš prag je 15 sekundi)?
5. Šta uređaj radi ako stigne isti `RequestId` sa drugačijim telom: odbija ga ili izdaje račun?
6. Postoji li upit za status po `RequestId` („da li je ovaj zahtev izdat, pod kojim brojem")? Ako postoji, kasa bi ga pozivala pre svakog ponovnog slanja.
7. Šta znači odgovor 204 bez tela na izdavanje računa? Kasa ga danas čita kao privremenu grešku i pokušava ponovo.
8. Može li se u žurnalu uređaja naći račun po `RequestId`, kako bi se ručno proverio sumnjiv slučaj posle prekida?
9. Postoji li probno okruženje u kom možemo da pošaljemo isti zahtev dva puta i vidimo odgovor pre puštanja u rad?
10. Kasa odustane od računa posle 5 pokušaja (oko 45 sekundi ispada), a radnik ga može ručno vratiti u red uz odobrenje supervizora, često tek posle sati. Da li uređaj tada, sa istim `RequestId`, vraća račun koji je možda ranije izdao, ili izdaje novi? Kako radnik na samom uređaju može da proveri da li je taj račun već izdat, pre nego što ga pošalje ponovo?

Dok na prva tri pitanja nema pisanog odgovora, pokušaji ponavljanja ostaju onakvi kakvi su, a ispad uređaja duži od nekoliko minuta treba tretirati kao rizik od duplog računa.
