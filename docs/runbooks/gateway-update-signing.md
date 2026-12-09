# Potpisivanje Gateway izdanja: uputstvo za vlasnika

Privatni kljuc drzi vlasnik. Potpisivanje se radi na njegovoj masini. Kljuc nikad ne ide u repo,
na NAS, u CI ni u cloud-api podesavanja. Cloud-api samo servira vec potpisane fajlove, pa ni pad
servera ni upad na NAS ne mogu da lazno "izdaju" azuriranje.

Skripte su u `apps/site-gateway/installer/signing/`. Sve komande se pokrecu iz `apps/site-gateway`.

## 1. Prvo generisanje kljuca (jednom)

1. Izaberi masinu koja nije build server. Disk mora biti sifrovan (korak 3).
2. Pokreni:

   ```
   node installer/signing/keygen.mjs --key-id rel-2026-1
   ```

   Folder za kljuceve je podrazumevano `%USERPROFILE%\ugpos-signing-keys`. Drugi folder zadaj sa
   `--out <folder>`. Skripta odbija svaki folder unutar git repozitorijuma.

3. Unesi lozinku (najmanje 12 znakova) dva puta. Za automatizaciju postoji `UGPOS_SIGN_PASSPHRASE`,
   ali za rucno potpisivanje ukucaj lozinku u prompt da ne ostane u istoriji komandi.
4. Skripta ispisuje liniju oblika `rel-2026-1:MCowBQYDK2Vw...`. To je javni kljuc. Upisi je u
   `UPDATE_TRUSTED_PUBLIC_KEY` (cloud-api) odnosno `UGPOS_UPDATE_TRUSTED_PUBLIC_KEY` (instalater) i
   sacuvaj je i u `rel-2026-1.pub` pored kljuca. Javni kljuc nije tajna.
5. Skripta trazi da upises `KOPIJA`. Upisi tek kad zavrsis korak 2. Ako ne potvrdis, kljuc ne
   koristi za izdanje.

## 2. Rezervna kopija na USB

1. Kopiraj `rel-2026-1.key.pem` na USB (sifrovan, npr. BitLocker To Go).
2. Napravi drugu kopiju na drugi USB i drzi ga na drugom fizickom mestu (sef, drugi objekat).
3. Lozinku cuvaj odvojeno od fajla: menadzer lozinki i papir u sefu. Fajl bez lozinke je beskoristan,
   lozinka bez fajla takodje.
4. Jednom godisnje proveri da se kopija otvara: potpisi probni release (korak 4) iz kopije.

Ako ne postoji nijedna ispravna kopija i lozinka, novi release se ne moze potpisati (korak 7).

## 3. Sifrovanje diska

Na masini za potpisivanje ukljuci BitLocker (Postavke, Privatnost i bezbednost, Sifrovanje uredjaja
ili Upravljanje BitLocker-om) i sacuvaj recovery kljuc van te masine. Privatni kljuc je vec
sifrovan lozinkom; disk stiti ostatak (lozinke u istoriji, `out/` sa buildom).

## 4. Potpisivanje release-a

1. Build: `node installer/build.mjs --update-zip`. Daje `installer/out/update/bundle-<verzija>.zip` i
   `manifest.unsigned.json`. Ako build radi druga masina, prenesi oba fajla na masinu za potpisivanje.
2. Potpisi:

   ```
   node installer/signing/sign-manifest.mjs ^
     --key D:\kljucevi\rel-2026-1.key.pem ^
     --channel pilot ^
     --bundle-url https://<cloud-api>/updates/pilot/site-gateway/<verzija>/bundle-<verzija>.zip ^
     --out D:\release-staging
   ```

   `--channel` je `internal`, `pilot` ili `stable` (prvo internal, pa pilot, pa stable).
   `--bundle-url` mora biti https i mora pokazivati na cloud-api adresu tog zipa.
   `keyId` se uzima iz imena fajla; drugaciji zadaj sa `--key-id`.

3. Skripta sama proverava SHA-256 i velicinu zipa prema manifestu i ne potpisuje ako se ne poklapaju.
   Odbija i da prepise verziju koja vec postoji u izlaznom folderu (`--force` samo svesno).
4. Rezultat: `D:\release-staging\pilot\site-gateway\<verzija>\` sa `bundle-<verzija>.zip` i
   `manifest.json`.

## 5. Kopiranje na NAS (`UPDATES_DIR`)

1. Kopiraj ceo folder `<channel>\site-gateway\<verzija>\` u `${UPDATES_DIR}` na NAS-u, ocuvaj istu
   strukturu. Prvo kopiraj zip, `manifest.json` poslednji, da nepotpuno kopirano izdanje nikad ne bude
   objavljeno.
2. Proveri: `GET https://<cloud-api>/updates/<channel>/site-gateway/<verzija>/manifest.json` vraca
   manifest sa `signature` i `keyId`, a link iz `bundleUrl` vraca zip iste velicine kao `bundleBytes`.
3. Na probnoj masini sacekaj da Gateway povuce azuriranje i proveri da je prosao. Tek onda prebaci
   isto izdanje na sledeci kanal (ponovi korak 4 sa novim `--channel`; to je novi potpis, ne kopija).

Pokvareno izdanje se ne brise iz kanala: vidi `incident-bad-release-rollback.md`.

## 6. Rotacija kljuca

Radi se planski (npr. jednom godisnje) ili kad se kljuc zameni iz opreza.

1. Generisi drugi kljuc: `node installer/signing/keygen.mjs --key-id rel-2027-1`. Nov kljuc dobija
   svoju rezervnu kopiju (korak 2).
2. Dodaj oba javna kljuca u skup, odvojena zarezom ili razmakom:
   `UPDATE_TRUSTED_PUBLIC_KEY=rel-2026-1:...,rel-2027-1:...`
3. Izdaj release potpisan STARIM kljucem (`rel-2026-1`) koji u sebi nosi Gateway sa oba javna kljuca.
4. Kad sve masine predju na taj Gateway, potpisuj novim kljucem (`--key rel-2027-1.key.pem`).
5. U jednom kasnijem izdanju izbaci stari javni kljuc iz skupa i sigurno obrisi stari privatni kljuc
   i sve njegove kopije.

## 7. Kljuc izgubljen ili ukraden

Izgubljen, a nema kopije ili lozinke:

- Postojeci Gateway-i rade dalje, ali se ne mogu azurirati preko ovog kanala.
- Generisi novi kljuc i izdaj NOV instalater sa novim javnim kljucem; Gateway-i se rucno
  reinstaliraju ili azuriraju tim instalaterom na licu mesta.
- Prvo proveri kopije i lozinku (USB, sef, menadzer lozinki) pre nego sto proglasis kljuc izgubljenim.

Ukraden ili sumnja na kompromitaciju (fajl i lozinka, ili masina):

1. Odmah prestani da potpisujes tim kljucem i obavesti sve koji odrzavaju sajtove.
2. Napadac sa ukradenim kljucem moze da potpise sta hoce, ali ga mora i servirati. Privremeno iskljuci
   servirenje azuriranja: isprazni `${UPDATES_DIR}` ili zaustavi rutu u cloud-api.
3. Generisi nov kljuc na cistoj masini i napravi nov instalater u kome je stari javni kljuc izbacen.
   Manifest potpisan kompromitovanim kljucem ne moze da se "ispravi" udaljeno, jer ga Gateway i dalje
   prihvata; zato je jedini lek nov instalater.
4. Reinstaliraj Gateway na svim sajtovima tim instalaterom, pa tek onda ponovo ukljuci servirenje.
5. Zabelezi sta je procurilo i kada; lozinku i sve drugo sto je bilo na toj masini promeni.

## Provera pre prvog pravog izdanja

- `npx vitest run installer/signing` prolazi (potpis iz skripte prolazi proveru Gateway-a, izmenjen
  bajt pada, kljuc u repo folderu se odbija, pogresna lozinka pada).
- Ceo tok (build, potpis, kopiranje, Gateway povlaci azuriranje) nije proveren na zivom cloud-api i
  Gateway-u; uradi to na probnoj masini sa kanalom `internal` pre `pilot` i `stable`.
