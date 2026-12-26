# Nestabilni testovi u CI-ju, decembar 2026

Izvor: `gh run list --workflow CI --limit 400` (21.12.2026 23:20 UTC do 23.12.2026 07:43 UTC) i
logovi neuspelih poslova. Zahtev je bio zadnjih 50 završenih run-ova; u njima je bilo samo 3 neuspeha,
pa je uzorak proširen na 400 run-ova: 316 uspešnih, 50 neuspelih, 34 otkazanih (concurrency).
Tri uspešna run-a su prošla tek na ponovnom pokretanju (attempt 2).

Nestabilan test ovde znači: pao na kodu na kom je drugi pokušaj prošao, ili pao na više nepovezanih
grana bez promene koda koji testira, a uzrok je vreme, opterećenje ili redosled. Pad zbog izmene
na grani nije nestabilnost.

## Tabela po poslu

| Posao / korak                                                      | Padova                                                               | Nestabilnih                             | Uzrok                                                                                                                                                                             |
| ------------------------------------------------------------------ | -------------------------------------------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit tests                                                         | 29 (+1 iz prvog pokušaja run-a 51244720440)                          | 5 od 29 (6 računajući taj prvi pokušaj) | vidi tabelu ispod                                                                                                                                                                 |
| Security & dependency check, korak "Audit production dependencies" | 16                                                                   | 0                                       | u jednom otvorenom logu `pnpm audit --prod` javlja 2 ranjivosti (1 umerena, 1 visoka); ostalih 15 logova nije otvoreno                                                            |
| Security & dependency check, korak "Secret scan (gitleaks)"        | 1                                                                    | nije proveravano                        | log nije otvoren                                                                                                                                                                  |
| Lint (ESLint)                                                      | 7                                                                    | 0                                       | koraci "Lint" (5) i "Verify no unfixed lint errors remain" (2): greške u kodu grane, logovi nisu otvarani                                                                         |
| Format (Prettier)                                                  | 3                                                                    | 0                                       | korak "Check formatting", logovi nisu otvarani                                                                                                                                    |
| Typecheck (tsc), Build                                             | po 1                                                                 | 0                                       | greške u kodu grane, logovi nisu otvarani                                                                                                                                         |
| Service suite (in-memory DB)                                       | 1                                                                    | nije proveravano                        | Jest e2e: 3 suite-a pala (`gateway-terminal`, `order-kds-delta`, `kds.gateway`), grana `feat/licence-lapsed-read`; uzrok nije istražen                                            |
| Browser tests (pos-web / Playwright)                               | 1                                                                    | 0                                       | infrastruktura: korak "Setup pnpm" ("self-installer exits with code 1"), test nije ni krenuo                                                                                      |
| Security advisory (OSV)                                            | pada u gotovo svakom neuspelom ili otkazanom run-u koji je pregledan | nije test                               | informativan posao koji ne gejtuje spajanje; u dva run-a (51241398711, 51112075078) su prvi pokušaj pali samo OSV i CI gate, pa je ponovno pokretanje prošlo, uzrok nije istražen |

## Unit tests: padovi po testu

| Test                                                                                                                                    | Padova                      | Nestabilnih          | Uzrok                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `site-gateway` `kds-local-routes.test.ts`, "a SLOW cloud that applies the bump after the gateway gave up..."                            | 3 + 1                       | 4                    | pad `expect(cloudPatches()).toHaveLength(1)` dobija 0: test je koristio pravi tajmer od 100 ms, koji na opterećenom runneru istekne pre nego što zahtev uopšte stigne do oblaka. Run 51244720440 pao u prvom pokušaju i prošao u drugom na istom SHA. Već ispravljeno na masteru (5a5d6a65, 23.12. 05:43 CET: give-up trenutak bira sam test); posle toga nema pada ovog testa |
| isti fajl, "the probe also learns the table names of the cloud board it got"                                                            | 1 (master, run 51196473501) | 1                    | pozadinska proba je "fire and forget" pa je test čekao fiksno vreme; već ispravljeno helperom `settle()` koji čeka da se svaka proba javi (komentar u testu navodi baš taj run)                                                                                                                                                                                                |
| `site-gateway` `hard-lock-locked-at.test.ts`, "stays one minute ahead of the real elapsed time however many ticks a forward clock gets" | 1 (run 51168837750)         | 1                    | "Test timed out in 5000ms". Test radi 240 `forceRefresh` poziva, svaki upisuje u pravi SQLite fajl sa podrazumevanim žurnalom i fsync-om. Lokalno je trajao 4,5 do 18,3 s i u 1 od 6 pokretanja pao. Ispravljeno u ovoj grani (vidi dole)                                                                                                                                      |
| `kds-web` `gatewayCloudOutage.e2e.test.tsx`                                                                                             | 9                           | 0                    | test je tražio stari tekst greške, posle #319 tekst je "Nema veze sa oblakom"; pao na 8 različitih grana i na masteru (run 51053529343) dok test nije usklađen (c465256f, 22.12. 13:12 CET). Stvaran pad, ne nestabilnost                                                                                                                                                      |
| `hard-lock.test.ts`, `licence-manager.test.ts`, `fiscal-lock-wiring`, `fiscal-mock-production` (fiscal pod zaključavanjem)              | 5                           | 0                    | grane `feat/fiscal-issue-under-lock` i `test/fiscal-stops-when-licence-locked`, posao u toku                                                                                                                                                                                                                                                                                   |
| `fiscal-flows.test.ts`, `fiscal-split-skeleton.test.ts`                                                                                 | 4                           | 0                    | migracija šeme: "expected 29 to be 28" na grani `feat/gateway-local-kds-board`, 4 uzastopna run-a                                                                                                                                                                                                                                                                              |
| `cloud-api` `graceful-shutdown.spec.ts`, "a hung close is cut off and exits 1"                                                          | 2                           | 0                    | isti SHA (1fa469be) pao dvaput sa izlaznim kodom 0 umesto 1: grana `fix/graceful-shutdown-exit0`                                                                                                                                                                                                                                                                               |
| `cloud-api` `sync.service.spec.ts`                                                                                                      | 1                           | 0                    | "this.db.transaction is not a function", 34 testa palo, greška u kodu grane                                                                                                                                                                                                                                                                                                    |
| `cloud-api` `guest-allowed-routes.spec.ts`, `edge-internal-block.spec.ts`                                                               | po 1                        | 0                    | stvarne greške na tim granama, uzrok nije dalje istraživan                                                                                                                                                                                                                                                                                                                     |
| `kds-web` `Expo.test.tsx` (3 testa), `expo.e2e.test.tsx`                                                                                | 1 + 1                       | 0 / nije proveravano | `Expo.test.tsx`: "Found multiple elements with the role status", deterministična; uzrok `expo.e2e` nije očitan                                                                                                                                                                                                                                                                 |

## Šta je ispravljeno u ovoj grani

`apps/site-gateway/src/components/hard-lock-locked-at.test.ts`:

- Pomoćnik `open()` sada postavlja `journal_mode = MEMORY` i `synchronous = OFF`. Test ne proverava
  trajnost pri padu napajanja, a svaki od 240 koraka je potvrđen upis u pravi fajl. Proizvodni kod
  (`database/connection.ts`, WAL) nije dirnut.
- Test sa 240 koraka dobio je izričit rok od 20 s, jer i posle ove izmene na zauzetoj mašini traje 4 do 6 s,
  a podrazumevanih 5 s je tesno za petlju te dužine. Ostali testi ostaju na podrazumevanom roku.

Merenje (Vitest 2.1.9 iz glavnog checkout-a, jedan test, računar na skoro punom CPU-u, pa su brojke grube):

|       | pokretanja | trajanje testa                                                                     | padova |
| ----- | ---------- | ---------------------------------------------------------------------------------- | ------ |
| pre   | 6          | 4,5 / 10,1 / 14,7 / 18,3 / 9,6 s, jedno pokretanje palo (uzrok pada nije snimljen) | 1      |
| posle | 6          | 3,7 / 3,9 / 3,9 / 4,9 / 6,1 / 6,2 s                                                | 0      |

Šta to ne dokazuje: uzorak je mali, a pre izmene test na ovoj mašini prolazi i kad traje duže od 5 s
(sinhrona petlja ne daje tajmeru priliku da okine), pa se CI-jev pad od 5000 ms lokalno nije mogao
reprodukovati dok se ne uporede uslovi. Dokaz je skraćenje trajanja 2 do 3 puta, ne reprodukovan pad pre i nestanak posle.

## Šta nije ispravljeno, samo predlog

- OSV: posao pada gotovo uvek. Pošto je informativan, njegov crveni status zagušuje pregled run-ova;
  predlog je `continue-on-error: true` na tom poslu ili ispravka uzroka (nije istraživan). Moguća je veza
  sa ponovnim pokretanjima koja prolaze (51241398711, 51112075078), pa treba proveriti da li "CI gate"
  čita rezultat OSV-a. Workflow nije dirnut.
- pos-web "Setup pnpm" (jednom, infrastruktura): `retry` oko koraka instalacije ili `pnpm/action-setup`
  na fiksnoj verziji. Jedan slučaj nije dovoljan za izmenu.
- Sam Unit tests posao traje oko 170 do 190 s i testovi sa pravim tajmerima ili fajlovima padaju kad je
  runner opterećen. Opšti predlog: u testovima `site-gateway` ne koristiti pravi tajmer kao "trenutak odustajanja"
  (obrazac iz ispravke 5a5d6a65) i ne čekati fiksno vreme (obrazac `settle()`).

## Nije proveravano

- Uzrok 15 od 16 padova koraka "Audit production dependencies" i padova Lint, Prettier, tsc i Build.
- Uzrok pada `expo.e2e.test.tsx` i Service suite posla na `feat/licence-lapsed-read`.
- Padovi starije od 21.12.2026 23:20 UTC, i CI posao "Browser tests (admin-web)": u uzorku nije imao pad.
- Lokalno nije pokretan nijedan Jest test niti Postgres/Redis nivo.
