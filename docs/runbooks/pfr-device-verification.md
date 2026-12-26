# Provera fiskalizacije na pravom PFR uređaju, pre prvog restorana

Stanje: 2026-12-23. Ovo je spisak provera koje se rade jednom, sa pravim ili probnim PFR uređajem,
pre nego što `FISCAL_PROVIDER=http` zaživi u restoranu. Do sada je sve dokazano samo na fixture-ima
(`apps/site-gateway/src/components/fiscal/__vectors__/pfr-v1.json`) i na mock provajderu; nijedan
račun nije prošao kroz pravi uređaj. Šire stanje i odluke vlasnika su u
`fiscalization-production-checklist.md`; ovde su koraci.

## Šta je "očekivano" u ovom spisku

Kolona "Očekujemo" kaže šta gateway radi sa odgovorom uređaja i šta mora da se vidi u našem
sistemu. Ono što uređaj sam ispisuje (broj računa, potpis, QR) ne znamo unapred: to se upisuje u
kolonu "Stvarno" i poredi sa onim što gateway sačuva. Prazna polja se ne popunjavaju iz glave.

Pre početka, upisati: proizvod uređaja (L-PFR ili V-PFR), verzija, adresa, port, ime promenljive u
`api_key_ref`, datum i ko radi proveru.

## Priprema

1. Probno okruženje ili uređaj koji ne šalje u produkciju, sa ključem izdatim za taj uređaj. Ključ ide
   u promenljivu okruženja na gateway-u, nikad u bazu ni u dokument.
2. Gateway sa profilom `provider=http`, `base_url` uređaja i `api_key_ref`. Lokacija mora biti
   potvrđena kao stvarna (ne demo), inače gateway drži račun umesto da ga pošalje (PR #188).
3. Sat gateway računara tačan (račun nosi vreme uređaja, a zaključavanje licence računa od sata).
4. Proveriti da kasa i gateway vide uređaj: `GET /health` na gateway-u pokazuje `fiscalDrain` bez
   čekanja, a jedan probni račun (korak 1) prolazi.

## Provere, redom

| #   | Šta radimo                                                                              | Očekujemo                                                                                                                                                                                                      | Stvarno |
| --- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| 1   | Prodaja gotovinom, jedna stavka (npr. 100,00)                                           | Status `succeeded`; `invoice_number` popunjen; slika računa i QR sačuvani; ukupan iznos na računu jednak iznosu na kasi (proveriti jedinicu iznosa: 100,00 ne sme postati 1,00 ni 10000,00)                    |         |
| 2   | Prodaja karticom, više stavki, više količina                                            | Zbir stavki jednak iznosu na računu; tip plaćanja `Card` na računu; `payments` sačuvan                                                                                                                         |         |
| 3   | Račun sa više vrsta plaćanja (gotovina i kartica)                                       | Oba plaćanja na računu, zbir jednak ukupnom                                                                                                                                                                    |         |
| 4   | Poreske oznake: svaka oznaka koju restoran stvarno koristi                              | Oznaka na računu odgovara onoj koju je vlasnik dobio od knjigovođe; stopa i iznos poreza po stavci tačni. Do sada kasa šalje jednu oznaku (`Đ`) za sve stavke; ovde se vidi da li je to dovoljno               |         |
| 5   | Ćirilična oznaka `Ђ`                                                                    | Uređaj je prihvata ili odbija; zapisati tačan odgovor. Do odgovora ostaje latinica                                                                                                                             |         |
| 6   | Storno cele prodaje (`referentDocumentNumber` i `referentDocumentDT` originala)         | Novi račun tipa Refund, `succeeded`; uređaj prihvata format datuma `2026-11-02T10:15:30.000+01:00`; drugi storno istog računa odbijen sa `ALREADY_REFUNDED`. Ako uređaj odbije datum, ovo je ispravka u paketu |         |
| 7   | Storno iznad praga potvrde nadzornika                                                   | Bez PIN-a nadzornika: 403 `APPROVAL_REQUIRED`; sa PIN-om: prolazi i ide na uređaj                                                                                                                              |         |
| 8   | Kopija (copy) uspelog računa                                                            | Račun tipa Copy, `succeeded`; kopija kopije je odbijena sa `COPY_NOT_ALLOWED`, kopija neizdatog računa sa `NOT_FISCALIZED`                                                                                     |         |
| 9   | Kopija storna                                                                           | Nije dokazano ni na fixture-u kao proizvodni slučaj; zapisati šta uređaj kaže                                                                                                                                  |         |
| 10  | Avans (`Advance`) i storno avansa                                                       | Račun tipa Advance `succeeded`; storno zadržava tip Advance; zapisati odgovor uređaja                                                                                                                          |         |
| 11  | Kupac sa PIB-om (`buyerId`)                                                             | Polje stiže na račun; neispravan PIB daje grešku uređaja koju kasa prikazuje razumljivo                                                                                                                        |         |
| 12  | Ispis: kasa štampa onaj ispis koji vraća uređaj (slika ili HTML), bez našeg dopisivanja | Isto što uređaj ispiše sam; polje `journal` iz odgovora se odbacuje. Ako Poreska uprava traži arhivu žurnala, ovo ne zadovoljava (otvoreno pitanje vlasnika)                                                   |         |

## Ponašanje pri smetnjama (svaka se radi namerno)

| #   | Šta radimo                                                                                    | Očekujemo                                                                                                                                                                                                                                          | Stvarno |
| --- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| 13  | Isključiti uređaj ili kabl, napraviti prodaju                                                 | Prodaja se prihvata, račun ostaje `failed_retryable`, kasa ne pokazuje lažan uspeh. Posle 3 neuspešna pokušaja ili 5 minuta kasa pokazuje "Fiskalni procesor nedostupan" sa brojem računa koji čekaju (PR #500)                                    |         |
| 14  | Vratiti uređaj posle 10 minuta                                                                | Računi se šalju redom i prelaze u `succeeded`; traka nestaje; u dnevniku jedna prijava ispada, ne po jedna na svaki pokušaj                                                                                                                        |         |
| 15  | **Isti račun dvaput** (najvažnija provera): prekinuti vezu posle slanja zahteva, pre odgovora | Uređaj na ponovljeni zahtev sa istim `RequestId` vraća ISTI račun (isti broj i potpis), ne novi. Pogledati žurnal uređaja: mora biti jedan račun. Ako nastanu dva, ponavljanje ne sme u produkciju (`docs/pfr-dobavljac-pitanja-deduplikacija.md`) |         |
| 16  | Odgovor sporiji od 15 s (ako uređaj to može da se izazove)                                    | Kasa prekida čekanje i šalje ponovo sa istim `RequestId`; ishod kao u 15                                                                                                                                                                           |         |
| 17  | Neispravan zahtev (npr. nepoznata oznaka) da uređaj vrati 4xx                                 | Račun odmah `failed_terminal`, bez ponavljanja; kasa pokazuje "Jedan račun nije mogao da se fiskalizuje" (ne "nedostupan"); poruka greške uređaja sačuvana u `last_error`                                                                          |         |
| 18  | Uređaj vrati 408 ili 429 (ako može da se izazove)                                             | Danas se tretira kao trajan neuspeh. Zapisati da li uređaj ove šifre koristi; ako da, pravilo ponavljanja se menja tek tada, po odluci vlasnika                                                                                                    |         |
| 19  | Uređaj vrati 200 bez broja računa, ili 204                                                    | Račun je `failed_terminal` (bez broja nema uspeha); 204 se danas čita kao privremena greška. Zapisati šta uređaj stvarno znači                                                                                                                     |         |
| 20  | Restart gateway-a dok račun čeka                                                              | Posle podizanja račun se šalje sa istim `RequestId` i istim telom (pokriva `fiscal-retry-idempotency.test.ts`, ovde se potvrđuje sa uređajem)                                                                                                      |         |
| 21  | Pogrešan ili istekao ključ                                                                    | Greška se vidi kao neuspeh sa čitljivim razlogom, ne kao uspeh; ključ se ne pojavljuje u dnevniku                                                                                                                                                  |         |
| 22  | Zaključavanje licence dok račun čeka (samo na stagingu, ne na uređaju vlasnika)               | Prodaja prihvaćena pre zaključavanja ipak dobija račun; nova prodaja se odbija sa 423                                                                                                                                                              |         |

## Posle provere

1. Svako polje "Stvarno" je popunjeno ili je upisano "nije moglo da se izazove" sa razlogom.
2. Za svaki red gde se stvarno razlikuje od očekivanog otvara se zaseban zadatak; ne popravlja se u
   hodu. Poznati kandidati: oblik datuma storna (korak 6), jedinica iznosa i poreza (1, 4), 408/429
   (18), 204 (19).
3. `FISCAL_PROVIDER=http` u restoranu uključuje vlasnik, a ne deploy, tek kad su redovi 1, 2, 4, 6,
   13, 14, 15 i 17 prošli i kad je knjigovođa potvrdio oznake poreza.
4. Ažurirati `fiscalization-production-checklist.md` (Us, tačka 1 i 2) datumom i rezultatom.

## Šta ovaj spisak ne pokriva

SEF (e-fakture), Z/X izveštaje, podelu računa po gostu i režim `optional` kad račun kasni: sve to
čeka odgovore knjigovođe (v. `fiscalization-production-checklist.md`).
