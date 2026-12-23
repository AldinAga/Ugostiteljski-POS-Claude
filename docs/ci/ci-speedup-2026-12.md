# CI: merenje i predlog ubrzanja (decembar 2026)

Datum merenja: 23.12.2026. Samo analiza. Ovaj dokument ne menja `.github/workflows`; izmene u odeljku 4 primenjuje vlasnik.

## 1. Šta je mereno i kako

Izvor: `gh run list --workflow CI` i `gh run view <id> --json jobs` (vremena posla i koraka). Lista je imala 150 pokretanja u razmaku od oko 10 sati (22.12. 22:37 do 23.12. 08:42 UTC): 123 uspešna, 14 otkazanih, 10 neuspešnih, 3 u toku. Svih 150 su `workflow_dispatch`. Automatski okidači `push` i `pull_request` su isključeni od 30.9.2026, pa CI radi samo kad ga neko ručno pokrene (u `ci.yml` stoji samo `workflow_dispatch`).

Detaljno je obrađeno 55 pokretanja: 39 uspešnih, 11 neuspešnih, 5 otkazanih. Neuspešnih u listi ima manje nego što je traženo (10 do 12), pa su uzeta sva dostupna. Runner je `ubuntu-latest` (browser poslovi `ubuntu-24.04`), GitHub-hosted. Samostalnog (NAS) runnera u radnom toku nema.

Definicije: trajanje celog pokretanja je razmak od `createdAt` pokretanja do kraja poslednjeg posla. Red je razmak od `createdAt` do početka prvog posla. Čekanje posla je razmak od završetka poslova od kojih zavisi (`needs`) do njegovog početka. Kritičan put je zbir trajanja najdužeg lanca poslova sa `needs`. Sve vrednosti su u sekundama osim ako piše drugačije.

## 2. Merenja

### 2.1 Ceo run (samo uspešni, n=39)

| Mera                                                                | Medijana    | p90  | Min | Maks | Dokaz (ID runa)                                                          |
| ------------------------------------------------------------------- | ----------- | ---- | --- | ---- | ------------------------------------------------------------------------ |
| Trajanje celog runa                                                 | 537         | 683  | 412 | 950  | medijana 51260198829, p90 51274731275, min 51267675916, maks 51273375222 |
| Red do prvog posla                                                  | 9           | 79   | -   | 135  | -                                                                        |
| Kritičan put (zbir trajanja poslova)                                | 420         | 480  | -   | 550  | -                                                                        |
| Zbir trajanja svih poslova (runner-sekunde)                         | 1750        | 1843 | -   | -    | oko 29 runner-minuta po runu                                             |
| Bootstrap po poslu (checkout, pnpm, node, keš, install) bez `setup` | 341 po runu | 368  | -   | -    | oko 19% runner-vremena                                                   |

Razlika između trajanja runa (537) i kritičnog puta (420) je oko 117 s medijane. To je čekanje na runner između poslova (razlika medijana, približno).

Neuspešni runovi (n=11): medijana trajanja 459, p90 624, najduži 635 (51264784718). Prvi pravi crveni posao (bez informativnog OSV i `CI gate`) pada tek posle 129 do 391 s: Unit tests 286 do 391 s (5 puta), Lint 129 do 346 s (4 puta), Typecheck 202 s, Build 181 s. Run se završava tek 401 do 635 s od početka, jer ostali poslovi dovršavaju rad iako je ishod već crven.

### 2.2 Po poslu (uspešni runovi)

Trajanje posla, zatim čekanje posla posle poslova od kojih zavisi.

| Posao                                         | Medijana | p90 | Maks | Čekanje med / p90       |
| --------------------------------------------- | -------- | --- | ---- | ----------------------- |
| Unit tests                                    | 290      | 367 | 386  | 12 / 108                |
| Browser (pos-web)                             | 255      | 292 | 312  | 4 / 125                 |
| Browser (admin-web)                           | 255      | 289 | 313  | 5 / 114                 |
| Service suite + real-Postgres (`integration`) | 200      | 249 | 272  | 12 / 60 (posle `build`) |
| Build                                         | 138      | 163 | 195  | 15 / 103                |
| Guest Lighthouse                              | 97       | 106 | 132  | 18 / 140                |
| Lint                                          | 95       | 110 | 140  | 8 / 125                 |
| Typecheck                                     | 94       | 106 | 110  | 13 / 123                |
| Format                                        | 62       | 71  | 79   | 17 / 121                |
| Migrations                                    | 59       | 70  | 103  | 13 / 88                 |
| Setup workspace                               | 48       | 103 | 126  | 10 / 82                 |
| Security & dependency                         | 40       | 47  | 58   | 20 / 123                |
| Contract                                      | 36       | 43  | 51   | 8 / 112                 |
| OSV advisory (informativan)                   | 17       | 20  | 25   | -                       |
| CI gate                                       | 3        | 5   | 5    | -                       |

Kritičan lanac je `setup` (48) pa `build` (138) pa `integration` (200), zbir medijana 386 s. Sledeći je `setup` pa `unit` (338 s), pa `browser` (303 s).

### 2.3 Koraci koji troše najviše (medijana, uspešni runovi, n=39)

| Korak                                            | Medijana | p90      |
| ------------------------------------------------ | -------- | -------- |
| Unit: `pnpm test`                                | 251      | 336      |
| Browser pos-web: `test:browser`                  | 194      | 230      |
| Browser admin-web: `test:browser`                | 185      | 222      |
| Integration: real-Postgres tier                  | 105      | 138      |
| Build: `pnpm build`                              | 97       | 132      |
| Typecheck: `pnpm typecheck`                      | 56       | 73       |
| Lighthouse CI                                    | 53       | 61       |
| Integration: service suite (in-memory)           | 42       | 56       |
| Format: `prettier --check`                       | 27       | 36       |
| Lint: `pnpm lint`                                | 25       | 33       |
| Lint: drugi prolaz `--max-warnings=0`            | 23       | 30       |
| Service kontejneri (Postgres/Redis) init         | 22 do 24 | 25 do 27 |
| Chromium OS deps (keš pogodak), po browser poslu | 16       | 30 do 31 |
| Setup: `Install dependencies` (frozen)           | 9        | 69       |

Iz loga unit posla u runu 51260198829 (posao 158340641528): cloud-api Jest je 151 suite, 2059 testova, 186 s, odnosno oko 74% koraka `pnpm test`. Iz loga build posla (posao 158340641540): turbo javlja `17 successful, 0 cached`, 2 m 2 s. Turbo keš dakle nikad ne pogađa.

### 2.4 Red i preklapanje runova

Uspešni runovi, po broju drugih runova koji su bili u toku u trenutku pokretanja:

| Drugi runovi u toku | n   | Red med | Trajanje runa med |
| ------------------- | --- | ------- | ----------------- |
| 0                   | 3   | 7       | 445               |
| 1                   | 7   | 9       | 508               |
| 2                   | 6   | 8       | 481               |
| 3 ili više          | 23  | 16      | 602               |

Najsporiji run (51273375222, 950 s): `setup` je gotov u 117. s, ali su `Build`, `Unit` i `Lint` počeli tek u 491. do 528. s, a `integration` u 700. s. To je čekanje na runner, a ne rad. Najbrži run (51267675916, 412 s) nije imao čekanja: svi poslovi su počeli između 48. i 64. s.

Svaki run pokreće 15 poslova (uključujući informativni OSV i `CI gate`) i prosečno 29 runner-minuta. Pri oko 15 pokretanja na sat to je prosečno oko 7 istovremenih poslova, a u uzorku je izmereno do 25 istovremenih poslova. Stvarni limit istovremenih poslova za nalog nije izmeren i ovde se ne tvrdi.

## 3. Top 5 gubitaka vremena

1. Čekanje na runner (red). Kad su u toku 3 ili više drugih runova, trajanje poraste sa 445 na 602 s (medijana), a u najgorem uzorku jedan run izgubi 6 do 9 minuta. Ceo run košta 15 slotova i 29 runner-minuta, što pojačava gužvu.
2. Serijski lanac `build` pa `integration`. `integration` čeka `build` (138 s plus čekanje), a ništa iz njega ne koristi: nema `download-artifact`, i sam gradi pakete preko turbo `^build`. To je najduži put (386 s).
3. cloud-api Jest u jednom poslu: 186 s od 290 s koliko traje `unit`. Drugi najduži lanac (338 s).
4. Ponovljen bootstrap i `setup` kao kapija. Svaki od 10 poslova ponovo radi checkout, pnpm, node, vraćanje keša i `pnpm install` (oko 341 s po runu, 19% runner-vremena), a `setup` (48 s medijane, p90 103 s) staje ispred svih.
5. Dupli i nepotrebni radovi: ESLint se pokreće dvaput (25 plus 23 s), turbo keš nikad ne pogađa (17 od 17 zadataka promašeno), Lighthouse (97 s plus bootstrap) radi u svakom runu iako nije u `ci-gate`, a OSV je u svakom runu crven (informativan, 17 s).

## 4. Predlog izmena (rangirano po dobitku i riziku)

Sve procene uštede su procene iz izmerenih medijana, ne merenja posle izmene. Diff-ovi su u odnosu na `ci.yml` iz `master` (62006bf).

### P1. `integration` ne čeka `build`

Dobitak: oko 50 do 80 s po runu (procena): lanac `setup` pa `build` pa `integration` (386 s) postaje `setup` pa `unit` (338 s). Rizik: nizak. Ako `build` pukne, `integration` ipak potroši oko 200 runner-sekundi pre otkaza. Neuspešnih runova u kojima je pao baš `build` je 1 od 11.

```diff
   integration:
@@
     runs-on: ubuntu-latest
     timeout-minutes: 40
-    needs: [build]
+    needs: [setup]
```

`ci-gate` ostaje nepromenjen: već traži `integration` i `build`.

### P2. Ukloniti `setup` kao kapiju i koristiti ugrađeni keš `setup-node`

Dobitak: oko 48 s sa kritičnog puta plus 10 s čekanja, i oko 90 runner-sekundi po runu (procena: uklanja ručni `actions/cache` korak od 9 do 10 s u svakom od 10 poslova). Rizik: srednje nizak. Posle izmene `pnpm-lock.yaml` svi poslovi istovremeno promaše keš i svaki povlači pakete (u uzorku je `Install dependencies` u `setup` trajao preko 30 s u 9 od 39 runova, p90 69 s). Restore-keys pokrivaju to delimično. Ostaje i `setup` posao, ali kao paralelni posao koji priprema keš.

Isti obrazac primeniti na `format`, `lint`, `typecheck`, `unit`, `contract`, `build`, `browser`, `browser-admin`, `security` i `guest-lighthouse`. Primer za `typecheck`:

```diff
   typecheck:
     name: Typecheck (tsc)
     runs-on: ubuntu-latest
     timeout-minutes: 20
-    needs: [setup]
     steps:
       - name: Checkout
         uses: actions/checkout@v7

       - name: Setup pnpm
         uses: pnpm/action-setup@v6
         with:
           version: ${{ env.PNPM_VERSION }}

       - name: Setup Node.js ${{ env.NODE_VERSION }}
         uses: actions/setup-node@v7
         with:
           node-version: ${{ env.NODE_VERSION }}
+          cache: pnpm

-      - name: Restore pnpm cache
-        uses: actions/cache@v6
-        with:
-          path: ~/.pnpm-store
-          key: pnpm-store-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}
-          restore-keys: |
-            pnpm-store-${{ runner.os }}-
-
-      - name: Enable pnpm store
-        run: pnpm config set store-dir ~/.pnpm-store && pnpm install --frozen-lockfile --prefer-offline
+      - name: Install dependencies
+        run: pnpm install --frozen-lockfile --prefer-offline
```

U `setup` poslu se pritom može zadržati samo `cache: pnpm` i `pnpm install`, a korak `Cache pnpm store` (14 s) ukloniti, jer `setup-node` sam čuva keš. `ci-gate` može da zadrži `setup` u `needs`.

### P3. Lint jednom umesto dvaput

Dobitak: oko 23 s u poslu `lint` i 23 runner-sekunde po runu (merenje drugog prolaza). Nije na kritičnom putu. Rizik: nizak. Jedan prolaz sa `--max-warnings=0` daje isti ishod kao dva prolaza: pada ako ima grešaka ili upozorenja. Komentar o `--fix` u fajlu ostaje na snazi.

```diff
-      - name: Lint
-        run: pnpm lint
-
@@
-      - name: Verify no unfixed lint errors remain
-        run: pnpm lint -- --max-warnings=0
+      - name: Lint (warnings are errors)
+        run: pnpm lint -- --max-warnings=0
```

### P4. Lighthouse samo na zahtev

Dobitak: oko 125 runner-sekundi po runu (97 s posla plus bootstrap, procena) i jedan slot manje od 15, što smanjuje red. Direktan dobitak u trajanju runa je nizak. Rizik: nizak, ali se gubi signal budžeta pri svakom runu; posao ionako nije u `ci-gate`. Opciono: `with_lighthouse: true` pri ručnom pokretanju.

```diff
 on:
-  workflow_dispatch:
+  workflow_dispatch:
+    inputs:
+      with_lighthouse:
+        description: 'Run the guest-menu Lighthouse budget (not a merge gate)'
+        type: boolean
+        default: false
@@
   guest-lighthouse:
     name: Guest menu Lighthouse budget
+    if: inputs.with_lighthouse || github.ref == 'refs/heads/master'
     runs-on: ubuntu-latest
```

### P5. Cloud-api Jest u 3 šarda (tek posle P1 do P4)

Dobitak: oko 35 s trajanja runa posle P1 (`unit` pada sa oko 290 na oko 130 s po šardu, a kritičan put postaje `browser`, oko 303 s). Rizik: srednji. Ova izmena povećava opterećenje runnera za oko 90 runner-sekundi po runu (još tri bootstrap-a), što u gužvi može da pogorša red. Zato ide poslednja, tek kad P2 do P4 smanje potrošnju. Jest 29.7 podržava `--shard`. Stvarno trajanje po šardu nije izmereno.

```diff
   unit:
@@
-      - name: Run unit tests
-        # Plain `pnpm test` (turbo run test) so each package's own runner
-        # (Vitest, Jest) and config is used; avoids cross-package CLI flags.
-        run: pnpm test
+      - name: Run unit tests (all packages except cloud-api)
+        run: pnpm turbo run test --filter='!@ugostiteljski-pos/cloud-api'
@@
+  unit-cloud-api:
+    name: Unit tests (cloud-api, shard ${{ matrix.shard }}/3)
+    runs-on: ubuntu-latest
+    timeout-minutes: 25
+    needs: [setup]
+    strategy:
+      fail-fast: false
+      matrix:
+        shard: [1, 2, 3]
+    steps:
+      - uses: actions/checkout@v7
+      - uses: pnpm/action-setup@v6
+        with:
+          version: ${{ env.PNPM_VERSION }}
+      - uses: actions/setup-node@v7
+        with:
+          node-version: ${{ env.NODE_VERSION }}
+          cache: pnpm
+      - run: pnpm install --frozen-lockfile --prefer-offline
+      - name: Build workspace dependencies of cloud-api
+        run: pnpm turbo run build --filter='@ugostiteljski-pos/cloud-api^...'
+      - name: Jest shard
+        run: pnpm --filter @ugostiteljski-pos/cloud-api exec jest --shard=${{ matrix.shard }}/3
@@
   ci-gate:
     needs:
       - unit
+      - unit-cloud-api
@@
             "${{ needs.unit.result }}"
+            "${{ needs.unit-cloud-api.result }}"
```

Pre primene proveriti lokalno da `--filter='@ugostiteljski-pos/cloud-api^...'` gradi sve što cloud-api testovi traže (CLAUDE.md navodi `module-registry` i `contracts`). Ako šard podeli suite neravnomerno, trajanja se mogu razlikovati; nije izmereno.

### P6. Turbo keš između runova (opciono)

Dobitak: nije izmereno. Svaki posao koji zove `turbo` sada gradi sve iz početka (`0 cached`). Realan dobitak je samo na poslovima sa `^build` zadacima: `build` (97 s), `typecheck` (56 s), delimično `unit`. Browser poslovi grade pakete samo 4 s. Procena je 0 do 40 s po poslu, zavisi od toga koliko paketa se menja između commit-a. Rizik: srednji. Turbo mora tačno da deklariše ulaze, inače keš daje zastarele izlaze i zeleno kad ne bi smelo. Zato ide posle P1 do P5 i uz probu sa namerno pokvarenim paketom.

```diff
+      - name: Restore turbo cache
+        uses: actions/cache@v6
+        with:
+          path: .turbo
+          key: turbo-${{ runner.os }}-${{ github.job }}-${{ github.sha }}
+          restore-keys: |
+            turbo-${{ runner.os }}-${{ github.job }}-
```

(Postaviti posle `pnpm install` u poslovima `build` i `typecheck`. Turbo 2 po podrazumevanoj vrednosti čuva lokalni keš u `.turbo/cache`.)

### Procena zbira

Kritičan put (zbir medijana poslova): sada oko 386 do 420 s. Posle P1 oko 338 s, posle P1 i P2 oko 290 s, posle P1, P2 i P5 oko 255 do 260 s (kritičan postaje `browser`, 48 plus 255, ili posle P2 samo 255). Runner-sekunde po runu: oko 1750 sada, oko 1500 posle P2, P3 i P4 (procena). Manje runner-sekundi znači i kraći red kad se pokreće više runova odjednom, što je najveća neizmerena korist.

## 5. Ostalo što je pregledano

- Concurrency: već postoji `group: ci-${{ github.ref }}` sa `cancel-in-progress: true`. Otkazanih je 14 od 150 runova, što pokazuje da radi. Nema šta da se doda u `ci.yml`. Dodatni dobitak je u pokretanju: ne pokretati novi run za SHA koji je već zelen (to je pravilo za orkestratora, ne za `ci.yml`).
- `paths` filteri: ne mogu da se primene dok je okidač samo `workflow_dispatch`. Ako se `push` ili `pull_request` vrate, `paths-ignore` na nivou workflow-a ostavlja obavezni `CI gate` u stanju čekanja, pa bi filter morao da ide na nivou poslova (npr. uslovom `if`) i da `ci-gate` prihvata `skipped`.
- Matrice: nema matrica u `ci.yml`; P5 uvodi prvu. Poslova je 15 po runu.
- Runner: `ubuntu-latest` je GitHub-hosted. Veći runneri (više jezgara) nisu isprobani i trošili bi plaćene minute: nije izmereno.
- Chromium: `Install Chromium OS deps (cache hit)` troši po 16 s u oba browser posla. Playwright kontejner bi to uklonio, ali bi vezao verziju slike za verziju Playwrighta: nije isprobano.
- Spajanje malih poslova (format 62 s, contract 36 s, security 40 s) u jedan štedi bootstrap od oko 35 s po poslu i dva slota, ali gubi pojedinačan crveni signal. Nije obrađeno diff-om.
- Neuspešni runovi: pošto prvi pravi crveni posao često pada tek posle 130 do 390 s, a run traje do 635 s, otkazivanje preostalih poslova pri prvom crvenom (`cancel` u koraku koji čeka) bi štedelo runner-vreme. Nije izmereno koliko, i nije predloženo jer menja ponašanje `ci-gate`.

## 6. Šta nije izmereno

- Ograničenje istovremenih poslova na nalogu (plan) i stvarna cena minuta.
- Trajanje po šardu cloud-api Jest-a, dobitak od turbo keša i rezultat izmena iz odeljka 4 (sve su procene).
- Raspodela vremena unutar browser testova po specifikacijama i unutar real-Postgres tiera.
- Stanje pre 22.12.2026 22:37 UTC (u uzorku su samo poslednjih 150 runova).
- Samo jedan unit i jedan build log su pregledani za unutrašnja vremena (51260198829), pa su brojevi iz 2.3 o cloud-api Jest-u i turbo kešu za taj run.
