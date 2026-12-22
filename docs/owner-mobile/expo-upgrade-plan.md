# Owner Mobile: plan nadogradnje Expo SDK-a

Stanje: 2026-12-21, osnova je `origin/master`.
Aplikacija: `apps/owner-mobile`, danas Expo SDK 51 i React Native 0.74.
Dokument je samo plan. Nijedan paket, `package.json` ni `pnpm-lock.yaml` nisu menjani, nadogradnja nije pokrenuta.

Oznake: "pročitao" znači fajl ili stranica koju sam otvorio danas. "Pretpostavka" znači da to nisam video i da treba proveriti pre koraka.

## Kratak zaključak

1. Ciljni SDK je 58 (React Native 0.88, React 19.3). To je poslednji stabilan na dan 2026-12-21. SDK 59 je u beta fazi.
2. Zvanično uputstvo kaže da se SDK podiže jedan po jedan. Put je dakle 51, 52, 53, 54, 55, 56, 57, 58: sedam koraka.
3. Procena je oko 65 sati rada i jedan krug provere na pravim uređajima. To ne staje u deset dana do 31. decembra.
4. Rok za "glob 7" se ne sme vezati za ovu nadogradnju. Za glob 7 postoji brži put (scoped override), a Expo ostaje poseban projekat sa svojim datumom.
5. SDK 58 traži Node 22.13 ili noviji. CI, Dockerfile i NAS skripte danas rade na Node 20. To je odluka za ceo repo, ne samo za ovu aplikaciju.

## 1. Šta znači "glob 7 rok"

Pročitao sam `docs/security/audit-exceptions.md` i `docs/security/major-upgrades-plan.md`.

- Vlasnik je 2026-12-17 odlučio da se svi redovi iz liste izuzetaka uklone pre produkcije, u decembru 2026. Poslednji mogući dan je 2026-12-31.
- Od 77 nalaza (2026-12-09) ostao je jedan: `glob` (CVE-2026-144291, GHSA-c6wh-w8c3-cv3g, pogođeno `<=14.0.5`, popravka `>=14.0.6`, produkcijska zavisnost).
- PR #187 (`deps/glob-minimatch`, merge `0d29ca85`) prebacio je glob 10 i 13 na 14.0.9 i minimatch na 11.0.19, preko scoped override-a u korenskom `package.json`.
- Ostale su kopije `glob` 7.2.3 i 7.1.6. Plan ih vezuje za četiri paketa: `exceljs > archiver > archiver-utils` (cloud-api), te `@expo/config`, `@expo/cli` i `react-native` (owner-mobile i ui-mobile). Ciljni datum PR-a je 2026-12-30.
- Od 2026-12-22 na listi izuzetaka je i `plist` 3.1.1 (CVE-2026-124078, GHSA-rwwr-mcmf-whxp, high, pogođeno `<5.0.1`), samo kroz build alat: `expo > @expo/cli > @expo/config-plugins > xcode > simple-plist > plist`. Override na plist 5 nije moguć jer je plist 5 samo ESM, a `simple-plist` ga učitava preko `require()`. Ova nadogradnja mora da ukloni i taj red; posle nje proveriti `pnpm audit --prod` sa praznim `ignoreCves` (da li novi SDK i dalje vuče plist ispod 5.0.1 nisam proverio).
- Plan predlaže scoped override na `glob` ^14.0.6 za svaku od četiri putanje, pa proveru `expo export` i Excel izvoza. Ako nešto pukne, rezervni put je dopis na listu izuzetaka sa datumom isteka, što je odluka vlasnika.

Veza sa Expo SDK-om, proverena u npm registru danas:

| Paket          | SDK 51 (danas)               | SDK 58                           |
| -------------- | ---------------------------- | -------------------------------- |
| `@expo/cli`    | 0.18.31: `glob ^7`, `tar ^6` | 58.1.26: nema `glob`, nema `tar` |
| `@expo/config` | 9.0.4: `glob 7.1.6`          | 58.0.0: `glob ^13.0.0`           |
| `metro`        | 0.80.12: `image-size ^1`     | 0.88.2: nema `image-size`        |

Dakle, nadogradnja Expo-a briše glob 7 iz `@expo/cli`, ali `@expo/config` i `@expo/metro-config` ostaju na glob 13. To je u opsegu `<=14.0.5`, pa bi override na 14 ostao potreban i posle nadogradnje. Za `react-native` nisam našao `glob` u njegovim direktnim zavisnostima (0.74.5 i 0.88.2), pa putanju koju plan navodi nisam mogao da potvrdim. Verovatno ide preko tranzitivnog paketa; nisam je pratio kroz `pnpm-lock.yaml`.

Zaključak: nadogradnja Expo-a bi rešila deo glob 7, ali ne sav, i ne može da se završi do 2026-12-31. Predlog je da glob 7 ide kroz override na SDK 51 kako plan kaže, a da se ova nadogradnja vodi odvojeno. Rok za Expo (pre ili posle produkcije) je pitanje za vlasnika, vidi odeljak 9.

Ista veza važi za `tar`, `image-size` i zakrpu `patches/metro@0.80.12.patch`. Audit dokument kaže da noviji metro možda čini override-e i zakrpu nepotrebnim. Metro 0.88.2 nema `image-size` u zavisnostima, pa je to verovatno tačno, ali nisam pokrenuo build da bih potvrdio.

## 2. Trenutno stanje

Pročitao: `apps/owner-mobile/package.json`, `eas.json`, `app.config.ts`, `metro.config.js`, `babel.config.js`, `vitest.config.ts`, `pnpm-lock.yaml` (samo pretraga).

| Stavka             | Vrednost                                                                                                                                                                                           |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Expo               | `~51.0.0`, u lock-u 51.0.39                                                                                                                                                                        |
| React Native       | `^0.74.5`, u lock-u 0.74.5 (owner-mobile) i 0.74.7 (ui-mobile)                                                                                                                                     |
| React, react-dom   | `^18.2.0`, `18.2.0`                                                                                                                                                                                |
| Navigacija         | `@react-navigation/native` 7, `bottom-tabs` 7, `native-stack` 7. Expo Router se ne koristi                                                                                                         |
| Notifikacije       | `expo-notifications ^0.28.19` (lock 0.28.19)                                                                                                                                                       |
| Tajne              | `expo-secure-store ^13.0.2` (lock 13.0.2)                                                                                                                                                          |
| Fajlovi            | `expo-file-system 17.0.1`                                                                                                                                                                          |
| Ostalo             | `expo-asset ~10.0.10`, `expo-constants ^16.0.2`, `expo-linking ^6.3.1`, `expo-splash-screen ^0.27.7`                                                                                               |
| Native             | `react-native-screens 3.31.1`, `react-native-gesture-handler ^2.16.2`, `react-native-safe-area-context ^4.10.5`                                                                                    |
| Web                | `react-native-web ~0.19.10`, `@expo/metro-runtime ~3.2.3`, `web.bundler: metro`, `output: single`                                                                                                  |
| Babel              | `babel-preset-expo ~11.0.0`, bez dodatnih plugin-a                                                                                                                                                 |
| Arhitektura        | `newArchEnabled` nije podešen u `app.config.ts`                                                                                                                                                    |
| EAS                | `eas.json`: `cli >= 12.0.0`, `appVersionSource: remote`, profili development, preview (APK), production (AAB)                                                                                      |
| Overrides u korenu | `@expo/cli>tar`, `cacache>tar`, `metro>image-size`, `@types/react 18.3.3`, `@pos/owner-mobile>@types/react ~18.2.79`, zakrpa `metro@0.80.12.patch`                                                 |
| Test               | vitest u čistom node okruženju (`src/**/*.test.ts`), bez React Native renderera. Playwright u `e2e-nove-ekrane/` radi nad web izvozom                                                              |
| Web na NAS-u       | `infrastructure/docker/Dockerfile.owner-mobile-web` (`node:20-alpine`) i `infrastructure/nas/build.sh` pokreću `expo export --platform web --output-dir dist-web`                                  |
| CI                 | `.github/workflows/ci.yml` ima `NODE_VERSION: 20`. U `ci.yml` nisam našao poseban korak za owner-mobile (pretraga na "owner-mobile" i "expo" nije vratila korak); EAS build se ne pokreće iz CI-ja |

`packages/ui-mobile` ima `react-native ^0.74.5` kao dev i peer `>=0.70.0 <0.75.0`. Taj peer opseg pada čim se podigne RN.

## 3. Ciljni SDK

Izvori, pročitani 2026-12-21:

- `https://expo.dev/changelog` i objave `sdk-52` do `sdk-58`.
- `https://docs.expo.dev/workflow/upgrading-expo-sdk-walkthrough/` (stranica kaže "Last updated on November 02, 2026").
- npm registar: `expo` dist-tags (`latest` = 58.1.4, `next` = 59.0.5), `bundledNativeModules.json` svakog SDK-a preko unpkg-a.

Nalazi:

- SDK 58 je objavljen 2026-10-14. SDK 59 beta je od 2026-11-18. Cilj je 58, ne beta.
- Objava SDK-a 58 kaže da Expo Go za 58 stiže u prodavnice "u roku od nekoliko nedelja". Da li je danas u prodavnicama nisam proverio.
- Preskakanje: dokumentacija kaže doslovno "We recommend upgrading SDK versions incrementally, one at a time." Zabrana nije napisana, ali preporuka je jasna, a svaka objava ima svoja uputstva za migraciju. Plan ide korak po korak.
- SDK 56 i 57 imaju novi model: 57 je "skoro manje izdanje" (RN 0.86 bez lomljivih izmena). To je najjeftiniji korak.

Matrica verzija (iz `bundledNativeModules.json`, pročitano):

| SDK | RN      | React  | react-native-web | screens | gesture-handler | safe-area | notifications | secure-store |
| --- | ------- | ------ | ---------------- | ------- | --------------- | --------- | ------------- | ------------ |
| 51  | 0.74.5  | 18.2.0 | ~0.19.10         | 3.31.1  | ^2.16.2         | ^4.10.5   | 0.28.19       | 13.0.2       |
| 52  | 0.76.9  | 18.3.1 | ~0.19.13         | ~4.4.0  | ~2.20.2         | 4.12.0    | ~0.29.14      | ~14.0.1      |
| 53  | 0.79.6  | 19.0.0 | ~0.20.0          | ~4.11.1 | ~2.24.0         | 5.4.0     | ~0.31.5       | ~14.2.4      |
| 54  | 0.81.5  | 19.1.0 | ~0.21.0          | ~4.16.0 | ~2.28.0         | ~5.6.0    | ~0.32.17      | ~15.0.8      |
| 55  | 0.83.10 | 19.2.0 | ~0.21.0          | ~4.23.0 | ~2.30.0         | ~5.6.2    | ~55.0.27      | ~55.0.18     |
| 56  | 0.85.3  | 19.2.3 | ~0.21.0          | ~4.26.0 | ~2.31.1         | ~5.7.0    | ~56.0.26      | ~56.0.4      |
| 57  | 0.86.3  | 19.2.3 | ~0.21.0          | ~4.26.0 | ~2.32.0         | ~5.7.0    | ~57.0.26      | ~57.0.4      |
| 58  | 0.88.2  | 19.3.0 | ~0.21.4          | ~4.31.0 | ~3.3.0          | ~5.11.1   | ~58.1.12      | ~58.0.4      |

Verzije u SDK 51 redu su iz `package.json` i lock-a, ostale iz `bundledNativeModules.json` odgovarajućeg `expo` paketa.

## 4. Šta se lomi

### 4.1 React Native i React

- React 18 na 19 u koraku 53. Ovo je najveći skok u kodu.
- Koren `package.json` ima override `@types/react: 18.3.3` i `@pos/owner-mobile>@types/react: ~18.2.79`. Moraju se promeniti zajedno sa React 19 tipovima, a zajednički `packages/ui-mobile` ima `react ^18.3.1`. Pretpostavka: ui-mobile mora na React 19 istovremeno, jer dva Reacta u jednom bundle-u ne rade.
- Peer opseg `react-native >=0.70.0 <0.75.0` u `ui-mobile` mora da se proširi.
- `react-dom` za web izvoz mora da prati React (19.x).

### 4.2 Nova arhitektura

- Pročitao: SDK 54 je poslednji koji podržava staru arhitekturu. SDK 55 je uklonio opciju `newArchEnabled`. Od SDK 53 je nova arhitektura podrazumevana (iz objave 53, pročitao sam samo delove; pretpostavka da `app.config.ts` bez ključa znači "uključeno").
- Aplikacija nema svoj native kod, ni Reanimated. Rizik leži u bibliotekama: `react-native-screens`, `gesture-handler`, `safe-area-context` imaju novi major ili ~4.x, a to pokriva `expo install --fix`.
- Najveći skok je gesture-handler 2 na 3 u koraku 58. API izmene nisam čitao. Aplikacija koristi samo `GestureHandlerRootView` u `src/App.tsx`, pa je rizik mali (pretpostavka).

### 4.3 Navigacija

- Aplikacija koristi `@react-navigation` 7 direktno, bez Expo Routera. Objava SDK-a 56 kaže da `expo-router` više ne sedi na React Navigation-u i da `expo-doctor` upozorava na istovremenu instalaciju oba. Pošto Expo Router nije instaliran, taj lom se nas ne tiče. Ne uvoditi Expo Router u ovoj nadogradnji.
- Moguća tačka loma: kompatibilnost `@react-navigation` 7 sa React 19 i RN 0.88. Nisam proverio njihov `peerDependencies`. Proveriti u koraku 53.
- Objava SDK-a 58: na iPhone Duo i iOS 27 aplikacije bi trebalo da koriste sistemsku navigaciju; to važi za Expo Router i NativeTabs. JS tabovi iz React Navigation-a rade, ali bezbedna zona (safe area) postaje važnija. Proveriti vizuelno.

### 4.4 expo-notifications i push

- Aplikacija koristi: `setNotificationHandler` (`src/App.tsx`), `setNotificationChannelAsync` i `getExpoPushTokenAsync({ projectId })` (`src/push/expoPushDeps.ts`), `addNotificationResponseReceivedListener` (`src/components/DeepLinkHandler.tsx`).
- SDK 58: prikaz u prvom planu je sada podrazumevan, osim ako `setNotificationHandler` kaže drugačije. Naš handler je eksplicitan, pa bi ponašanje trebalo da ostane isto. Proveriti.
- SDK 54: polje `notification` u app config-u je zastarelo u korist plugin-a. Mi već koristimo plugin (`['expo-notifications', { icon, color }]`).
- Pretpostavka iz sećanja, nije potvrđeno čitanjem: od SDK 53 udaljeni push na Androidu ne radi u Expo Go aplikaciji, samo u development build-u. Proveriti u objavi 53 pre koraka.
- Android FCM i iOS APNs ključevi nisu podešeni (nema Expo naloga prema `docs/owner-mobile-store-readiness.md`). Push se ne može proveriti end to end dok to ne postoji.

### 4.5 expo-secure-store

- Koristimo ga za tokene prijave (`src/api/client.ts`, `src/hooks/useSecureStorage.ts`, `src/push/expoPushDeps.ts`).
- Verzije skaču 13, 14, 15, pa na verzije vezane za SDK (55 do 58). Nisam čitao dnevnik izmena paketa. Rizik je u formatu čuvanja i ključevima: ako novi major promeni šifrovanje ili `keychainService`, korisnik bi bio odjavljen. To je prihvatljivo, ali treba ga proveriti na uređaju (prijava, ponovno pokretanje, odjava).

### 4.6 expo-file-system (nije u zadatku, ali najopasniji)

`src/utils/durableStore.ts` učitava `expo-file-system` lenjo i očekuje staro API (`documentDirectory`, `writeAsStringAsync`, `readAsStringAsync`, `getInfoAsync`, `deleteAsync`, `makeDirectoryAsync`). Ako ga nema, tiho pada na `MemoryDurableStore`.

Pročitao sam `build/index.d.ts` paketa `expo-file-system` 19.0.24 (SDK 54): glavni izvoz je novi API (`File`, `Directory`, `Paths`), a `package.json` ima poseban izvoz `./legacy`. Znači posle koraka 54 `fs.writeAsStringAsync` ne postoji, uslov u `createDurableStore` je netačan i keš postaje samo u memoriji, bez ikakve greške. To je lažni uspeh u smislu pravila projekta: keš izgleda kao da radi, a ne preživljava restart.

Popravka (u koraku 54): učitavati `expo-file-system/legacy`, ili preći na novi API. Dodati test koji dokazuje da se izabere trajni store kada je dostupan, i da se pad na memoriju prijavi. Test mora da padne ako se promena vrati.

### 4.7 Web izvoz i staging bundle

- Izvoz: `expo export --platform web --output-dir dist-web`, nginx servira statiku. Dockerfile i `build.sh` pozivaju `node node_modules/expo/bin/cli`. Putanja `expo/bin/cli` postoji u SDK 58 (nisam proverio, pretpostavka).
- `react-native-web` ide 0.19 na 0.21. Dokumentacija 0.20 i 0.21 nije čitana.
- `@expo/metro-runtime ~3.2.3` postaje `~58.0.19`.
- `Platform.OS === 'web'` se javlja na 12 mesta u `src/`. Svaki ekran proveriti na web build-u posle koraka 53 i 58.
- `src/utils/webFonts.ts` koristi `expo-asset` i `.woff2` iz `metro.config.js`. `assetExts` ostaje.
- Pretpostavka: Dockerfile mora na Node 22 (vidi 4.9).

### 4.8 Metro konfiguracija i pnpm junction

- `metro.config.js` ručno postavlja `watchFolders = [workspaceRoot]` i `resolver.nodeModulesPaths`. Komentar opisuje viđeni problem: Metro razrešava simlinkove u stvarnu putanju u `node_modules/.pnpm/...` i odbija sve izvan posmatranih korena (`@babel/runtime` nije mogao da se nađe).
- Pretpostavka iz sećanja: Expo od SDK 52 sam podešava monorepo. Moj prvi korak je da probam sa i bez ručnih redova. Ne brisati ništa dok `expo export` ne prođe na NAS build-u (ne samo na lokalnoj mašini, jer problem je viđen na junction-ima).
- Objava SDK-a 56 pominje izolovane instalacije (pnpm, Bun) i nativni Node posmatrač umesto Watchman-a. To je pročitano, ali ne znam koliko menja našu konfiguraciju.
- SDK 53: `package.json:exports` je podrazumevano uključen u Metro-u. Objava navodi dupliran `commonjs` i `module` primerak `@react-navigation` paketa kao primer problema. U monorepu sa pnpm-om proveriti da se ne učitaju dva primerka `react` ili `@react-navigation/*`.
- `patches/metro@0.80.12.patch` i `pnpm.patchedDependencies` za metro: zakrpa je vezana za tačnu verziju 0.80.12 i mora da se obriše sa korakom 52 (RN 0.76 donosi drugi Metro). Ne nastavljati sa zakrpom na novom Metro-u.
- Overrides `@expo/cli>tar`, `cacache>tar`, `metro>image-size`: obrisati kad `expo install --fix` povuče nove verzije, pa proveriti `pnpm audit`.

### 4.9 Node i alati

- `expo@58.1.4` i `react-native@0.88.2` traže Node `^22.13.0 || ^24.3.0 || ^26.0.0` (npm registar, pročitano). RN 0.83 traži `>= 20.19.4`, RN 0.85 dozvoljava `^20.19.4` ili 22.13+.
- Ponovo: CI je `NODE_VERSION: 20`, Dockerfile `node:20-alpine`, korenski `engines.node >=20.0.0`. Moguće je ostati na Node 20 do koraka 57, a prebaciti na 22 pre koraka 58. Verzija 20.19.4 mora biti najmanje za korake 55 do 57 (pretpostavka da CI pokreće 20.19+ ili novije; proveriti).
- Prelazak celog repoa na Node 22 je odvojeni PR i odluka za vlasnika.

### 4.10 Testovi

- vitest testovi su čisti node testovi bez React Native renderera, pa se ne lome zbog Reacta. Lomi ih samo ono što uvozi izmenjene tipove ili `expo-file-system` (vidi 4.6).
- Posle svakog koraka: `pnpm --filter @pos/owner-mobile typecheck`, `lint`, `test`.
- Playwright (`e2e-nove-ekrane`) radi nad web izvozom: pokrenuti posle koraka 53, 54, 56 i 58, ne posle svakog.
- Nema testova komponenti (jest-expo nije dostupan, to piše u `vitest.config.ts`). Pokrivenost ekrana je ručna ili Playwright preko weba.

### 4.11 EAS profili

- `eas.json` koristi `cli >= 12.0.0` i `appVersionSource: remote`. Pretpostavka: EAS CLI 12 ne zna za nove SDK-ove; podići na aktuelnu verziju i proveriti.
- `development` profil ima `developmentClient: true`, pa traži `expo-dev-client`. Nije u `package.json`. To je postojeći dug, ne novi: bez njega profil ne daje dev build. Proveriti.
- `preview` pravi APK, `production` AAB. SDK 58 je "built for iOS 27" (Xcode 27). EAS image za iOS build mora da podržava to; nisam proveravao.
- EAS projekat ne postoji (nema `EXPO_PUBLIC_EAS_PROJECT_ID`), pa nijedan EAS build ne može da se proveri.

### 4.12 Minimalne verzije platformi

- iOS: pročitao da SDK 56 podiže minimum sa 15.1 na 16 (u diff-u podspec-a piše 16.4). SDK 55 još ima 15.1.
- Android: nisam našao navedenu minimalnu verziju ni ciljni API u objavama koje sam pročitao. SDK 53 i 55 pominju obavezan edge-to-edge za ciljni Android 16. Pretpostavka: izgled ekrana treba proveriti na Androidu 15 i 16, jer se sistemske trake sada crtaju preko sadržaja.
- `docs/owner-mobile-store-readiness.md` već beleži da je ciljni Android API verovatno prenizak za Google Play. Ova nadogradnja je prirodna prilika da se to reši, ali nisam proverio koji target API SDK 58 postavlja.

## 5. Redosled koraka

Jedna grana i jedan PR po koraku, svaki sa `master` kao osnovom posle merge-a prethodnog. Sve komande iz `apps/owner-mobile`, jedan `pnpm install` istovremeno.

Svaki korak, isti obrazac:

1. Grana `deps/owner-expo-NN` (NN = broj SDK-a).
2. Pročitati objavu `https://expo.dev/changelog/sdk-NN`, odeljke "Notable breaking changes" i "Upgrading your app".
3. `npx expo install expo@^NN.0.0 --fix`, pa `pnpm install`. Pre toga zabeležiti `git diff` lock-a.
4. `npx expo-doctor`. Ispraviti sve crvene stavke.
5. Prilagoditi kod prema objavi (spisak po koraku niže).
6. `pnpm --filter @pos/owner-mobile typecheck`, `lint`, `test`.
7. `expo export --platform web --output-dir dist-web`, zatim lokalni start i ručni prolaz ekrana.
8. Za korake koji menjaju native: `expo prebuild --no-install` (bez `android/` i `ios/` u repou), pa EAS development build kad nalog postoji.
9. `gitleaks`, PR, jedan CI, bez merge-a dok vlasnik ne pregleda.

| Korak | SDK                    | Šta je specifično                                                                                                                                         |
| ----- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0     | priprema               | Odluka o Node 22. Ukloniti zakrpu za metro i overrides koji više ne važe. Dodati test za `durableStore` na staro i novo API.                              |
| 1     | 52 (RN 0.76)           | Prvi korak. Brisanje `patches/metro@0.80.12.patch` i pnpm `patchedDependencies`. React ostaje 18.3.1. Provera Metro monorepo podešavanja.                 |
| 2     | 53 (RN 0.79, React 19) | React 19, tipovi, `ui-mobile`, `react-dom` 19. Nova arhitektura. `package.json:exports` u Metro-u. Provera `@react-navigation` peer opsega. Edge-to-edge. |
| 3     | 54 (RN 0.81)           | `expo-file-system` novi API: popraviti `durableStore`. Poslednji SDK sa starom arhitekturom (zadnja tačka povratka).                                      |
| 4     | 55 (RN 0.83)           | Stara arhitektura nestaje. Verzije paketa dobijaju broj SDK-a. Node 20.19.4 kao minimum.                                                                  |
| 5     | 56 (RN 0.85)           | iOS minimum 16. Provera da `expo-doctor` ne javlja Expo Router i React Navigation zajedno (ne koristimo Expo Router).                                     |
| 6     | 57 (RN 0.86)           | Kratak korak, RN bez lomljivih izmena. Hermes V1 regresija iz 56 je ispravljena u 57.                                                                     |
| 7     | 58 (RN 0.88)           | Node 22. gesture-handler 3. Scene life cycle na iOS 27 (nemamo prilagođen `AppDelegate`). Provera safe area. Konačno čišćenje overrides-a.                |

Posle koraka 7: `pnpm audit` sa praznom listom izuzetaka i ažuriranje `docs/security/audit-exceptions.md`.

## 6. Šta proveravam posle svakog koraka

- `expo-doctor` bez grešaka.
- `typecheck`, `lint`, `vitest` zeleno.
- Web izvoz prolazi i na NAS build-u (ne samo lokalno): `infrastructure/nas/build.sh`.
- Aplikacija se pokreće, prijava radi, tokeni ostaju posle restarta, odjava briše token.
- Keš se čuva posle restarta (test za `durableStore` i ručno).
- Dubinski link `pos-owner://` otvara pravi ekran.
- Push: dozvola, kanal, token. Završni test je moguć samo sa pravim EAS projektom.
- `pnpm audit` pre i posle, razlika zapisana u PR-u.

## 7. Rollback

- Svaki korak je odvojen PR, pa je rollback `git revert` tog PR-a, zajedno sa lock fajlom. Posle revert-a pokrenuti `pnpm install --frozen-lockfile`.
- Ne spajati dva koraka u jedan PR. Ako korak 4 pukne, vraća se samo on.
- Poslednja tačka bez migracije stare arhitekture je SDK 54. Ako se zapne posle 55, povratak je moguć samo na 54, ne na starije.
- Podaci na uređaju: `expo-secure-store` i keš. Ako novi major ne čita stare tokene, korisnik se odjavljuje; to nije gubitak podataka, ali se mora navesti vlasniku.
- Nijedna objavljena verzija u prodavnicama ne postoji, pa nema korisnika za koje rollback znači poseban build.

## 8. Procena sati

| Korak  | Opis                                                                       | Sati |
| ------ | -------------------------------------------------------------------------- | ---- |
| 0      | Priprema, testovi za `durableStore`, uklanjanje zakrpe                     | 4    |
| 1      | SDK 52                                                                     | 6    |
| 2      | SDK 53 (React 19, nova arhitektura, ui-mobile, web)                        | 14   |
| 3      | SDK 54 (file-system, popravka keša)                                        | 8    |
| 4      | SDK 55                                                                     | 7    |
| 5      | SDK 56                                                                     | 5    |
| 6      | SDK 57                                                                     | 3    |
| 7      | SDK 58 (Node 22, gesture-handler 3)                                        | 8    |
| 8      | EAS profili, dev build, provera na pravim uređajima, ažuriranje dokumenata | 10   |
| Ukupno |                                                                            | 65   |

Procena je moja, bez merenja. Najveća neizvesnost je korak 2. Računam na jednog programera i bez čekanja na naloge. Ako nalozi ne postoje, korak 8 ne može da se završi.

## 9. Rizici i pitanja za vlasnika

Rizici:

- Rok 2026-12-31 ne staje u 65 sati. Zato glob 7 ne sme da čeka ovu nadogradnju.
- Tihi pad keša na memoriju posle SDK 54 (4.6).
- Dva primerka Reacta ili `@react-navigation` u pnpm strukturi posle koraka 2.
- Metro i pnpm junction problem se može vratiti (4.8). Proveravati na NAS build-u.
- Gesture-handler 3 i `react-native-screens` novi major: nisam čitao njihove dnevnike izmena.
- `@expo/config` i `@expo/metro-config` na SDK 58 koriste glob 13, koji je ispod 14.0.6, pa red u listi izuzetaka ne nestaje sam od sebe.

Pitanja za vlasnika:

1. Da li je rok "pre produkcije, decembar 2026" i za Expo nadogradnju, ili samo za glob 7? Predlog: glob 7 ide kroz override do 30. decembra, Expo nadogradnja ima svoj datum.
2. Da li se Node 20 ukida u celom repou (CI, Dockerfile, NAS skripte)? SDK 58 to traži.
3. Postoje li Apple Developer i Google Play nalozi i Expo nalog? Bez njih push i EAS build nisu proverljivi. Apple traži noviji Xcode za iOS 27; tačan rok nisam proverio.
4. Da li testeri koriste Expo Go? Expo Go u prodavnici prati samo najnoviji SDK, pa aplikacija na SDK 51 gubi taj put čim se Expo Go osveži. Za push je potreban development build. (Pretpostavka iz sećanja; proveriti u dokumentaciji pre odluke.)
5. Koji su najstariji telefoni koje podržavamo? iOS 16 postaje minimum u koraku 5.

## 10. Šta nisam proverio

- Nijedna komanda nadogradnje nije pokrenuta. `expo install`, `expo-doctor`, `expo export` i testovi nisu izvršeni; sve u odeljcima 4 do 7 je plan.
- Nisam pročitao "Notable breaking changes" za SDK 52, 53, 54, 55 i 57 do kraja. Strane objava su učitane, ali sam iz njih izvukao samo odlomke vezane za naše module (izvod u odeljku 4).
- Nisam čitao dnevnike izmena za `expo-notifications`, `expo-secure-store`, `react-native-screens`, `gesture-handler`, `react-native-web` 0.20 i 0.21.
- Putanju `react-native > glob 7` iz audit plana nisam pratio kroz lock.
- Nisam pogledao PR #187 na GitHub-u; zaključke o njemu sam izvukao iz git istorije (`0d29ca85`, `7c015e99`) i dokumenta o izuzecima.
- Minimalni Android i ciljni API za SDK 58, kao i tačne zahteve prodavnica, nisam našao.
