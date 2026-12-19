# Owner Mobile: spremnost za App Store i Google Play

Stanje: 2026-12-13, osnova je master na commit-u 35792c81.
Aplikacija: `apps/owner-mobile` (Expo SDK 51, React Native 0.74).
Dokument je samo analiza. Kod, `eas.json` i nalozi nisu menjani.

Oznake: "dokaz" je fajl i red koji sam pročitao. "Nije provereno" znači da to ne mogu da vidim iz repozitorijuma.

## Kratak zaključak

Aplikacija se može sagraditi, ali ne može u prodavnice. Ne postoji nijedan nalog (Expo, Apple, Google). Domen za API ne postoji u DNS-u. Ikona i notifikaciona ikona imaju probleme. Ciljni Android API je verovatno prenizak za Google Play. Dobra vest: struktura (bundle id, profili, push, secure store) je postavljena kako treba.

## 1. Šta je gotovo

| Stavka                                                                                                      | Dokaz                                                                                            |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Bundle id i Android paket `rs.ugostiteljski.owner`                                                          | `app.config.ts` red 26 i 30; test u `src/buildConfig.test.ts`                                    |
| Naziv, slug, verzija `0.1.0`, portret, tema auto                                                            | `app.config.ts` redovi 14 do 19                                                                  |
| Ikona, splash, adaptive ikona, notifikaciona ikona postoje                                                  | `app.config.ts` redovi 18, 21, 31, 37; fajlovi u `assets/`                                       |
| Profili `development`, `preview`, `production`                                                              | `eas.json`; test `buildConfig.test.ts`                                                           |
| Production gradi `app-bundle` (AAB), ne APK                                                                 | `eas.json` red 17                                                                                |
| Preview gradi interni APK                                                                                   | `eas.json` redovi 10 i 11                                                                        |
| `appVersionSource: remote` i `autoIncrement` za production                                                  | `eas.json` redovi 2 i 16                                                                         |
| Push obaveštenja: traži dozvolu tek kad treba, Android kanal, lepe poruke za odbijeno i bez paketa          | `src/push/pushRegistration.ts`, `src/push/expoPushDeps.ts`                                       |
| Push se ne pravi lažno: bez `projectId` javlja grešku, ne traži token                                       | `app.config.ts` redovi 3 do 9; `pushRegistration.ts`                                             |
| Odjava briše push token na serveru (najbolji pokušaj)                                                       | `pushRegistration.ts`, funkcija `unregisterPush`                                                 |
| Tokeni prijave u SecureStore (Keychain i Keystore)                                                          | `src/api/client.ts` red 75; `src/hooks/useSecureStorage.ts`                                      |
| Nema kamere, lokacije, kontakata ni galerije                                                                | `package.json`: nema `expo-camera`, `expo-location`, `expo-image-picker`, `expo-contacts`        |
| Nema analitike ni reklamnih SDK-ova                                                                         | `package.json` (svi paketi pregledani)                                                           |
| Crash reporter je isključen dok se ne zada `EXPO_PUBLIC_CRASH_REPORT_URL`, bez tokena i ID-jeva u izveštaju | `src/components/ErrorBoundary.tsx` redovi 15 do 31; `src/utils/crashReporter.ts` redovi 24 do 49 |
| Dugme "Back to top"                                                                                         | `src/components/BackToTop.tsx`                                                                   |
| Prikaz verzije i broja build-a u podešavanjima                                                              | `src/utils/version.ts`                                                                           |
| Dubinski linkovi, šema `pos-owner`                                                                          | `app.config.ts` red 20; `src/components/DeepLinkHandler.tsx`                                     |
| Adresa API-ja ne sme da se zaboravi u production-u                                                          | `eas.json` redovi 13 i 18 (ali vidi odeljak 3)                                                   |

## 2. Šta fali za prodavnice

### 2.1 Google Play

| Stavka                                                | Stanje                                                                                                                                                                                                                                         |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Developer nalog, 25 USD jednokratno                   | Ne postoji. Vlasnik.                                                                                                                                                                                                                           |
| Test pre produkcije                                   | Novi lični nalozi su u pravilu obavezni da pokrenu zatvoreni test sa najmanje 12 testera 14 dana pre produkcije. Nije provereno, proveriti u Play Console-u. Ovo može biti najduža stavka.                                                     |
| Ikona 512x512 PNG                                     | Nema. Postojeća `icon.png` je 1024x1024, treba izvoz na 512x512.                                                                                                                                                                               |
| Feature graphic 1024x500                              | Nema.                                                                                                                                                                                                                                          |
| Snimci ekrana telefona (najmanje 2, preporuka 4 do 8) | Nema.                                                                                                                                                                                                                                          |
| Kratak opis (do 80 znakova) i dug opis (do 4000)      | Nacrt u prilogu B. Srpski i engleski.                                                                                                                                                                                                          |
| Kategorija                                            | Predlog: Business. Odluka vlasnika.                                                                                                                                                                                                            |
| URL politike privatnosti                              | Ne postoji. Nacrt teksta u prilogu A. Mora biti javna stranica.                                                                                                                                                                                |
| Data safety obrazac                                   | Nije popunjen. Predlog odgovora u prilogu C.                                                                                                                                                                                                   |
| Ocena sadržaja (upitnik)                              | Nije popunjena. Aplikacija nema korisnički sadržaj, kockanje ni nasilje.                                                                                                                                                                       |
| Deklaracija o oglasima                                | Aplikacija nema oglase (potvrđeno pregledom `package.json`).                                                                                                                                                                                   |
| Ciljni API                                            | Expo SDK 51 podrazumeva `targetSdkVersion` 34. Google traži noviji nivo za nove aplikacije i ažuriranja. Nije provereno koji je tačno rok u 2026, ali 34 je skoro sigurno nedovoljno. Rešenje je nadogradnja Expo SDK-a, što je zaseban posao. |
| App bundle umesto APK                                 | Gotovo u konfiguraciji (production). `preview` je APK samo za interno testiranje.                                                                                                                                                              |
| Potpisivanje                                          | Play App Signing. EAS može da napravi upload keystore. Vlasnik mora da ga sačuva (backup).                                                                                                                                                     |
| Push na Androidu (FCM)                                | U repozitorijumu nema `google-services.json`. Za Expo push potreban je Firebase projekat i FCM v1 ključ otpremljen u Expo nalog. Nije provereno da li postoji.                                                                                 |
| Pristup za reviewer-a                                 | Demo nalog i dostupan server (vidi 2.2).                                                                                                                                                                                                       |
| Brisanje naloga                                       | Google traži putanju za brisanje naloga ako aplikacija pravi naloge. Nalozi izgleda nastaju u admin panelu, ne u aplikaciji (nije provereno). Dati tačan odgovor u formi.                                                                      |

### 2.2 App Store

| Stavka                                                              | Stanje                                                                                                                                                                                                                                |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Apple Developer nalog, 99 USD godišnje                              | Ne postoji. Vlasnik. Za firmu treba i D-U-N-S broj, nije provereno.                                                                                                                                                                   |
| Ikona 1024x1024 bez alfa kanala                                     | `assets/icon.png` je 1024x1024 ali je format piksela 32bppArgb (ima alfa kanal). Uzorak piksela je potpuno neproziran, ali Apple proverava sam kanal. Treba izvoz bez alfa kanala.                                                    |
| Snimci ekrana po veličinama                                         | Nema. Treba set za najveći iPhone (6.9 inča). Pošto je `supportsTablet: true` (`app.config.ts` red 25), traži se i set za iPad. Tačne dimenzije proveriti u App Store Connect-u. Alternativa: isključiti tablet i izbeći iPad snimke. |
| Opis, podnaslov, ključne reči (do 100 znakova), tekst "šta je novo" | Nacrt u prilogu B.                                                                                                                                                                                                                    |
| URL podrške                                                         | Ne postoji. Vlasnik.                                                                                                                                                                                                                  |
| URL politike privatnosti                                            | Ne postoji (prilog A).                                                                                                                                                                                                                |
| App Privacy nalepnice                                               | Nisu popunjene. Predlog u prilogu C.                                                                                                                                                                                                  |
| Izvoz-usaglašenost enkripcije                                       | `ITSAppUsesNonExemptEncryption` nije postavljen u `app.config.ts`. Aplikacija koristi samo HTTPS, što je obično izuzeto, ali izjavu daje vlasnik. Bez ključa Apple pita na svakom build-u.                                            |
| Review nalog za demo prijavu                                        | Ne postoji. Treba nalog sa podacima koje reviewer vidi (restoran, promet, upozorenja) i server koji je dostupan sa interneta.                                                                                                         |
| Push / APNs ključ                                                   | Nema. EAS ga pravi kad se vlasnik prijavi Apple nalogom (`eas credentials`).                                                                                                                                                          |
| `UIBackgroundModes: remote-notification`                            | Postavljeno (`app.config.ts` red 27). Apple u review-u pita zašto, odgovor: tihi push radi osvežavanja upozorenja. Nije provereno da aplikacija stvarno koristi pozadinski prijem. Ako ne koristi, ukloniti.                          |
| Privacy manifest (`PrivacyInfo.xcprivacy`)                          | U `app.config.ts` nije podešen. Expo moduli donose svoje manifeste, ali nije provereno da li pokrivaju sve "required reason" API-je ovih verzija. Proveriti nakon prvog build-a.                                                      |
| Verzija Xcode-a i SDK-a                                             | Apple traži noviji iOS SDK za nove prijave. SDK 51 build image može biti star. Nije provereno, proveriti pri prvom `eas build -p ios`.                                                                                                |
| Brisanje naloga u aplikaciji                                        | Apple traži ako aplikacija dozvoljava pravljenje naloga. Vidi napomenu iznad.                                                                                                                                                         |
| Bundle id `rs.ugostiteljski.owner`                                  | Postavljen. Mora se registrovati u Apple nalogu (EAS to radi).                                                                                                                                                                        |

## 3. Tehnički nedostaci u konfiguraciji

1. **Dve različite verzije.** `package.json` ima `0.0.1`, `app.config.ts` ima `0.1.0` (red 16). Prodavnica gleda samo `app.config.ts`. Uskladiti pre prvog izdanja.
2. **Nema `buildNumber` ni `versionCode`.** Zbog `appVersionSource: remote` i `autoIncrement: true` ih EAS vodi sam, i to je ispravno za production. Ali `preview` i `development` nemaju `autoIncrement` (`eas.json` redovi 4 do 14), pa interni build-ovi nose isti broj. Za internu distribuciju je to prihvatljivo. Prvi `eas build` će tražiti inicijalnu vrednost iz naloga.
3. **Adresa API-ja.** U master-u oba profila (`preview` red 13, `production` red 18) pokazuju na `https://api.ugostiteljskipos.com/api/v1`. U lokalnoj, još neobjavljenoj izmeni vlasnika pokazuje na `https://pos.ald1n.com/api/backend` (nisam video tu izmenu, preuzeto iz zadatka). Domen `pos.ald1n.com` još ne postoji u DNS-u. Do tada svaki build koji se ne može povezati ne može proći review. Dva dodatna pitanja: u kodu je komentar da cloud-api koristi prefiks `/api/v1` (`src/utils/config.ts` redovi 24 do 26), pa treba potvrditi da `/api/backend` proksi stvarno mapira na taj prefiks. Takođe, kad se adresa uskladi, `eas.json` se menja samo uz odobrenje vlasnika.
4. **`EXPO_PUBLIC_EAS_PROJECT_ID`.** Nastaje tek posle `eas init`. Dok ga nema, `extra.eas` se izostavlja (`app.config.ts` red 41) i push se ne registruje. `eas init` pokreće vlasnik. Vrednost se zatim stavlja u EAS env ili `.env`, ne u repozitorijum kao zalepljen UUID.
5. **Cleartext (http).** `development` profil koristi `http://10.0.2.2:13000` (`eas.json` red 7). To radi u dev klijentu. Release APK sa http adresom (na primer ako se `preview` usmeri na http staging) Android 9+ blokira. Rešenje bi bilo `usesCleartextTraffic` kroz `expo-build-properties`, koji nije u zavisnostima. Preporuka: staging mora biti na https. Ne dodavati cleartext u production.
6. **Dozvole u manifestu.** `android.permissions: ['NOTIFICATIONS']` (`app.config.ts` red 32). To nije standardno Android ime dozvole (Android 13+ koristi `POST_NOTIFICATIONS`). Nije provereno šta završi u spojenom manifestu. Proveriti posle prvog build-a (na primer `npx expo prebuild` u privremenom folderu) i ostaviti samo ono što aplikacija zaista koristi.
7. **Notifikaciona ikona.** `assets/notification-icon.png` je 96x96, ali su svi uzorkovani pikseli potpuno neprozirni (alfa 255, ugao beo). Android crta samo alfa oblik, pa će ikona izgledati kao beo kvadrat. Treba bela silueta na providnoj pozadini.
8. **Adaptive ikona.** `adaptive-icon.png` ima isti broj bajtova kao `icon.png` (5705) i izgleda isto, neprozirna je, a pozadina u konfiguraciji je `#0b0d10` dok je ugao slike `#1a1a2e`. Foreground treba da bude providan sa sadržajem u središnjih 66 odsto. Hash fajlova nisam poredio.
9. **Ikona ima alfa kanal.** Vidi 2.2.
10. **Pristup crash reporter-u.** Isključen je, pa prodavnicama ne treba izjava o prikupljanju crash podataka. Čim se uključi (`EXPO_PUBLIC_CRASH_REPORT_URL`), Data safety i App Privacy treba dopuniti. Server ruta još ne postoji (komentar u `crashReporter.ts` red 16).
11. **Platforme.** `platforms` uključuje `web` (`app.config.ts` red 33). Ne utiče na prodavnice.
12. **Obaveštenja zavise od paketa.** Push vraća `not_entitled` za naloge bez paketa Starter ili višeg (`pushRegistration.ts`). Demo nalog za review mora imati odgovarajući paket, inače reviewer vidi "Nije u vašem paketu".
13. **Nije provereno uopšte:** da li `eas build` stvarno prolazi (zabranjeno ga je pokretati u ovom zadatku), veličina aplikacije, rad na fizičkom uređaju, sadržaj spojenog manifesta i Info.plist-a.

## 4. Ko šta radi

| Zadatak                                                                    | Vlasnik         | Claude / tim                 |
| -------------------------------------------------------------------------- | --------------- | ---------------------------- |
| Expo nalog i `eas init`                                                    | Da              | Priprema uputstva            |
| Apple Developer nalog (99 USD godišnje) i plaćanje                         | Da              |                              |
| Google Play nalog (25 USD jednokratno) i plaćanje                          | Da              |                              |
| Firebase projekat i FCM ključ                                              | Da              | Uputstvo                     |
| DNS za `pos.ald1n.com` i HTTPS na NAS-u                                    | Da              | Provera kad domen proradi    |
| Odluka o adresi API-ja i odobrenje izmene `eas.json`                       | Da              | Izmena posle odobrenja       |
| Potpisivanje: čuvanje keystore-a i Apple naloga                            | Da              |                              |
| Politika privatnosti: pregled, pravna odluka, objava na javnom URL-u       | Da              | Nacrt (prilog A)             |
| URL podrške i e-pošta podrške                                              | Da              |                              |
| Konačni tekstovi na srpskom i engleskom                                    | Odobrava        | Nacrti (prilog B)            |
| Izjave: enkripcija, ocena sadržaja, Data safety, App Privacy               | Potvrđuje       | Predlog (prilog C)           |
| Demo nalog i demo podaci za reviewer-a                                     | Odobrava        | Priprema na staging-u        |
| Usklađivanje verzija, `ITSAppUsesNonExemptEncryption`, dozvole u manifestu |                 | Da                           |
| Ikone u tačnim dimenzijama (1024 bez alfe, 512, adaptive, notifikaciona)   | Odobrava izgled | Da                           |
| Snimci ekrana (telefon i iPad)                                             |                 | Da, sa staging-a             |
| Feature graphic 1024x500                                                   | Odobrava izgled | Da                           |
| Nadogradnja Expo SDK-a zbog ciljnog API-ja                                 | Odobrava        | Da, zaseban posao            |
| Probni build `eas build -p android --profile preview`                      | Pokreće (nalog) | Priprema i provera rezultata |
| Slanje u prodavnice (`eas submit`) i klik "Submit for review"              | Da              |                              |

## 5. Redosled koraka i šta šta blokira

1. **DNS i HTTPS za `pos.ald1n.com`.** Blokira sve što zahteva živ server: demo nalog, snimke ekrana sa pravim podacima, test na telefonu, review. Vlasnik.
2. **Expo nalog i `eas init`.** Blokira push, build u oblaku i `eas credentials`. Vlasnik. Zatim projectId u EAS env.
3. **Odluka o adresi API-ja i izmena `eas.json`.** Zavisi od koraka 1. Blokira smislen preview build.
4. **Popravke u konfiguraciji** (verzije, ikone, notifikaciona ikona, enkripcija, dozvole). Ne zavisi ni od čega, Claude može odmah. Treba završiti pre prvog store build-a.
5. **Preview APK** (`eas build -p android --profile preview`) i test na telefonu. Zavisi od koraka 2 i 3. Prvi dokaz da aplikacija radi van razvojnog okruženja.
6. **Odluka o nadogradnji Expo SDK-a.** Mora pre prvog Google Play izdanja (ciljni API). Najveći tehnički posao, može da povuče popravke u kodu. Najbolje je odlučiti pre nego što se potroši vreme na snimke ekrana.
7. **Nalozi prodavnica** (Apple 99 USD, Google 25 USD). Odmah posle koraka 1, jer verifikacija identiteta može trajati dani. Google zatvoreni test od 14 dana (ako važi za nalog) startuje tek tada.
8. **Politika privatnosti na javnom URL-u, URL podrške.** Blokira oba obrasca i prijavu.
9. **Materijali:** ikone, snimci, feature graphic, tekstovi, Data safety i App Privacy. Zavisi od koraka 1, 4, 8.
10. **Production build, interni test (TestFlight i Play zatvoreni test), pa slanje na review.**

Najduža staza: nalozi, zatim zatvoreni test na Google Play-u, pa review. Kodni posao je kraći od administrativnog.

---

## Prilog A: nacrt politike privatnosti (predlog, nije pravni tekst)

Pre objave mora da je pregleda vlasnik, a po potrebi pravnik. Polja u uglastim zagradama popunjava vlasnik. Ništa o firmi nije izmišljeno.

**Politika privatnosti: aplikacija "Ugostiteljski POS - Vlasnik"**

Poslednja izmena: [datum].

Rukovalac podacima: [pun naziv firme], [adresa], [matični broj], [e-pošta za privatnost].

Šta aplikacija radi. Aplikacija je namenjena vlasnicima ugostiteljskih objekata. Prikazuje promet, stanje kasa, zalihe i upozorenja iz vašeg POS sistema.

Koje podatke obrađujemo:

- Podaci za prijavu: e-pošta ili korisničko ime i lozinka. Lozinka se šalje serveru preko HTTPS-a. Na telefonu se čuva samo token prijave, u zaštićenom skladištu uređaja (Keychain ili Keystore).
- Poslovni podaci vašeg objekta: promet, računi, kase, zalihe. Aplikacija ih samo prikazuje, a vlasnik je vaš objekat.
- Token za obaveštenja (Expo push token) i vrsta platforme, ako dozvolite obaveštenja. Koristimo ga samo da vam pošaljemo upozorenja. Obaveštenja se isporučuju preko Expo servisa i Google (FCM) odnosno Apple (APNs) servisa.
- Izveštaji o padovima aplikacije: [trenutno isključeni / uključeni od datuma]. Ne sadrže tokene, ID-jeve objekata ni lozinke.

Šta ne prikupljamo: lokaciju, kameru, kontakte, fotografije, reklamne identifikatore. Ne prikazujemo oglase i ne prodajemo podatke.

Čuvanje: [rok čuvanja]. Brisanje naloga i podataka: [e-pošta ili postupak].

Prava: pristup, ispravka, brisanje, prigovor, u skladu sa Zakonom o zaštiti podataka o ličnosti. Kontakt: [e-pošta]. Nadzorni organ: Poverenik za informacije od javnog značaja i zaštitu podataka o ličnosti.

Obrađivači: [hosting], Expo (obaveštenja), Google, Apple.

## Prilog B: nacrti opisa (predlozi)

**Srpski, kratak (do 80 znakova):**
Promet, kase i zalihe vašeg lokala na telefonu, u svakom trenutku.

**Srpski, dug:**
Ugostiteljski POS za vlasnike pokazuje šta se dešava u vašem lokalu, bez odlaska u objekat.

Pogledajte dnevni promet, otvorene i zatvorene kase, stanje zaliha i izveštaje. Ako imate više lokacija, birate jednu ili gledate sve zajedno.

Upozorenja stižu kao obaveštenja na telefon. Svetla i tamna tema prate podešavanje telefona.

Za prijavu je potreban nalog vašeg objekta u Ugostiteljski POS sistemu. [Dopuniti: paketi i cena, ako se prikazuju.]

**Engleski, kratak:**
Sales, cash sessions and stock of your venue on your phone.

**Engleski, dug:**
Ugostiteljski POS for owners shows what is happening in your venue without being there.

See daily sales, open and closed cash sessions, stock levels and reports. With several locations, pick one or view them together.

Alerts arrive as push notifications. The light and dark theme follow your phone setting.

Sign-in requires a venue account in the Ugostiteljski POS system. [Add: plans and price, if shown.]

**Ključne reči za App Store (do 100 znakova, predlog):** pos,restoran,kafić,promet,kasa,zalihe,vlasnik,izveštaji

**Tekst "šta je novo" za prvo izdanje:** Prva verzija: pregled prometa, kasa, zaliha i upozorenja.

## Prilog C: predlog odgovora za Data safety i App Privacy

Zasnovano na pregledu `package.json` i koda. Vlasnik potvrđuje pre slanja.

| Podatak                                                        | Prikuplja se                             | Koristi se za                      | Povezano sa korisnikom | Deli se sa trećima                          |
| -------------------------------------------------------------- | ---------------------------------------- | ---------------------------------- | ---------------------- | ------------------------------------------- |
| E-pošta ili korisničko ime                                     | Da                                       | Prijava, funkcionalnost aplikacije | Da                     | Ne                                          |
| Lozinka                                                        | Šalje se serveru, ne čuva se na telefonu | Prijava                            | Da                     | Ne                                          |
| Identifikator uređaja (push token)                             | Da, ako se dozvole obaveštenja           | Obaveštenja                        | Da                     | Expo, Google FCM, Apple APNs kao obrađivači |
| Poslovni podaci (promet, računi)                               | Prikazuju se, ne prikupljaju sa telefona | Funkcionalnost                     | Da                     | Ne                                          |
| Dnevnik padova                                                 | Trenutno ne (isključeno)                 | Stabilnost                         | Ne                     | Ne                                          |
| Lokacija, kontakti, fotografije, zdravlje, finansije korisnika | Ne                                       |                                    |                        |                                             |
| Praćenje (tracking) i oglasi                                   | Ne                                       |                                    |                        |                                             |

Prenos: sve preko HTTPS-a (pod uslovom da je adresa iz odeljka 3 https). Brisanje na zahtev: [postupak vlasnika].
