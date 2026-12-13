# Predlog: CI za Admin Panel, Hotelski sistem i Platform Kit na GitHub-hosted runnerima

Datum: 2026-12-13 (provera koda), prvi nacrt 2026-12-10. Status: predlog za odluku vlasnika. Nijedan workflow nije menjan i nijedan runner nije dirnut.
Odluka vlasnika (2026-12-08): sav CI ide na GitHub-ove runnere, ne na NAS. POS je već prebačen
(`ci.yml` na `ubuntu-latest`); ovde su tri repoa koja još koriste `runs-on: [self-hosted, nas]`.

## 1. Stanje

| Repo            | Vidljivost | Workflow                   | Runner               | Zašto je vezan za NAS                                                                                                                          |
| --------------- | ---------- | -------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Admin Panel     | privatan   | `.github/workflows/ci.yml` | `[self-hosted, nas]` | `@platform/licensing` 0.3.0 dolazi iz Verdaccio-a (`http://192.168.1.199:4873`); baza je dugovečni `postgres-test-claude` na NAS-u             |
| Hotelski sistem | javan      | `.github/workflows/ci.yml` | `[self-hosted, nas]` | `@platform/licensing` 0.3.0 i `@platform/money` 0.2.1 iz Verdaccio-a; baza je `hotel-postgres-test-claude` na mreži `claude-gh-runner_default` |
| Platform Kit    | privatan   | `.github/workflows/ci.yml` | `[self-hosted, nas]` | Ništa. Kit nema spoljnu `@platform/*` zavisnost ni bazu; runner mu daje samo `~/.npmrc` koji install ne koristi (vidi 2.1)                     |

Vidljivost je provereno sa `gh repo view AldinAga/<repo> --json isPrivate`: `Admin-Panel-Claude` privatan, `Hotelski-System-Claude` javan, `Platform-Kit-Claude` privatan.

Svi koriste pnpm 9.6.0 i Node 20, što `ubuntu-latest` ima kroz `pnpm/action-setup` i `actions/setup-node`.

## 2. Šta se menja

### 2.1 Zavisnosti `@platform/*`: vendorovani tarballi

Provereno u `package.json` fajlovima:

| Potrošač    | Paket                 | Verzija | Gde                                                             |
| ----------- | --------------------- | ------- | --------------------------------------------------------------- |
| Admin Panel | `@platform/licensing` | 0.3.0   | `apps/admin-api/package.json`, `apps/admin-worker/package.json` |
| Hotel       | `@platform/licensing` | 0.3.0   | `apps/hotel-api/package.json`                                   |
| Hotel       | `@platform/money`     | 0.2.1   | `apps/hotel-api/package.json`                                   |

Platform Kit sadrži četiri paketa: `licensing` 0.3.0, `money` 0.2.1, `fiscal-rs` 0.1.2, `onboarding` 0.1.0. Nijedan ne
zavisi od drugog `@platform/*` paketa, pa tarball ne vuče ništa iz registry-ja. Verzije u Kitu se poklapaju sa onim što potrošači traže.

Isti postupak kao u POS-u (`vendor/platform/*.tgz` plus `pnpm.overrides` na `file:vendor/platform/...`).
Time `pnpm install --frozen-lockfile` ne traži registry i `.npmrc` bez `@platform:registry` radi i na GitHub-u.

1. U Platform Kitu `pnpm build`, pa `pnpm --filter @platform/licensing pack` i `pnpm --filter @platform/money pack`
   (paketi izdaju `dist` kroz `tsup`). Nastaju `platform-licensing-0.3.0.tgz` i `platform-money-0.2.1.tgz`.
   Admin Panel treba samo `licensing`; Hotel treba oba.
2. Kopirati ih u `vendor/platform/` svakog potrošača pod tim imenima.
3. U korenskom `package.json` potrošača dodati `pnpm.overrides`:
   `"@platform/licensing": "file:vendor/platform/platform-licensing-0.3.0.tgz"` (Hotel dodaje i
   `"@platform/money": "file:vendor/platform/platform-money-0.2.1.tgz"`).
4. Ukloniti `@platform:registry=...` iz `.npmrc` (u oba potrošača sada stoji `http://192.168.1.199:4873/`), pa `pnpm install`
   bez `--frozen-lockfile` jednom, i commitovati novi `pnpm-lock.yaml`. Danas lockfile Admin Panela za
   `@platform/licensing@0.3.0` čuva samo `integrity` hash, bez URL-a registry-ja; posle overrides-a taj zapis postaje `file:` tarball.
5. Provera: `grep -n "192.168.1.199" pnpm-lock.yaml .npmrc` ne sme ništa da vrati.

Platform Kit: repo ima samo `.npmrc.example` (pravi `.npmrc` je u gitignore i pokazuje na `localhost:4873`), a install
ne razrešava nijedan `@platform/*` paket. Zato Kit prelazi samo promenom `runs-on`.

Cena: nova verzija paketa znači novi tarball u svakom potrošaču. To je ručni korak pri izdavanju
(`pnpm pack` u Kitu, kopiranje, promena imena u overrides). U POS-u je to već prihvaćeno; ako postane
učestalo, tarballi mogu da idu kao GitHub Release asset Platform Kita uz `pnpm.overrides` na release URL,
ali to traži token za privatni repo pa se za sada ne predlaže.

Tarballi nisu tajna: paketi nemaju pristupne podatke i `scripts/guard-registry.test.mjs` u Kitu već čuva
da se u njih ne upiše adresa registry-ja.

### 2.2 Baze: service kontejneri umesto NAS baza

GitHub-hosted runner ima Docker, pa job sam podiže Postgres. Razlog zbog kog su NAS workflow-i izbegavali
kontejnere (mail vlasniku pri svakom zaustavljanju) ovde ne važi: kontejneri žive u GitHub-ovoj VM, ne na NAS-u.

Verzija je provereno u compose fajlovima: NAS test baze su `postgres:16-alpine` (`infra/staging/ci-compose.yml` u Admin Panelu,
`infrastructure/nas/ci-compose.yml` u Hotelu), a specifikacije oba repoa ciljaju PostgreSQL 16. Migracije traže
samo ekstenzije koje dolaze uz image: `citext` i `pgcrypto` (Admin, `0001_init.sql`), `btree_gist` i `citext` (Hotel,
`0001_foundation.sql`, `0003_auth.sql`). Predlog koristi isti tag `postgres:16-alpine`.

Admin Panel:

```yaml
services:
  postgres:
    image: postgres:16-alpine
    env:
      POSTGRES_PASSWORD: postgres
    ports: ['5432:5432']
    options: >-
      --health-cmd "pg_isready -U postgres" --health-interval 5s --health-timeout 5s --health-retries 10
env:
  PGHOST: localhost
  PGUSER: postgres
  PGPASSWORD: postgres
  DATABASE_URL: postgresql://postgres:postgres@localhost:5432/admin_ci_${{ github.run_id }}_${{ github.run_attempt }}_test
```

Ime baze ostaje na `_test` jer `apps/admin-api/test/db-harness.ts` odbija ostala imena. Korak „Drop per-run
database“ postaje nepotreban (VM se briše), ali može da ostane; `psql` je na `ubuntu-latest` instaliran.

Hotelski sistem:

```yaml
services:
  postgres:
    image: postgres:16-alpine
    env:
      POSTGRES_PASSWORD: postgres
    ports: ['5432:5432']
    options: >-
      --health-cmd "pg_isready -U postgres" --health-interval 5s --health-timeout 5s --health-retries 10
env:
  DATABASE_URL: postgres://postgres:postgres@localhost:5432/postgres
  HOTEL_TEST_DB_PREFIX: gh${{ github.run_id }}_${{ github.run_attempt }}_
```

Korak „Test database reachable“ (`getent hosts hotel-postgres-test-claude`) se zamenjuje sa
`PGCONNECT_TIMEOUT=10 psql "$DATABASE_URL" -At -c 'select 1'`. Hotelski specovi prave sopstvene baze (`hotel_test_N`,
`hotel_migrate_N`), pa korisnik `postgres` mora ostati superuser, što image daje.
Korak „Drop this run's test databases“ ostaje isti; radi protiv `localhost`.

Redis: ne dodaje se. Provereno pretragom (bez `pnpm-lock.yaml` i `node_modules`):

- Admin Panel: nijedan `package.json` nema `redis`, `ioredis` ni `bullmq`, pa ih `admin-worker` ne koristi. Jedini pomen u kodu je komentar u `apps/admin-web/lib/bff.ts` o mogućem deljenom store-u. BullMQ se pominje samo u planu `docs/plans/2026-10-12-phase-2-pos-as-child.md`.
- Hotelski sistem: u `apps/` nema nijednog pominjanja Redisa ni BullMQ-a. Redis postoji samo u `.env.example`, `CLAUDE.md` i `infrastructure/docker/docker-compose.yml` (deploy na NAS-u). Testovi ga ne traže.
- Platform Kit: nema pominjanja.

Ako neki budući spec doda Redis, u workflow ide `redis:7-alpine` service na 6379, isto kao u POS `ci.yml`.

Platform Kit: nema baze ni registry-ja. Menja se samo `runs-on`.

### 2.3 Izmene workflow-a

Za svaki repo:

- `runs-on: [self-hosted, nas]` -> `runs-on: ubuntu-latest`.
- uklanja se komentar o NAS runneru, Verdaccio-u i `~/.npmrc`.
- `pnpm install --frozen-lockfile --prefer-offline` ostaje.
- dodaje se `services:` blok iz 2.2 (Admin, Hotel).
- Hotel: uklanja se pasus „Security: the repository is public and the runner is self-hosted“, jer više ne važi.
- `permissions: contents: read` i `concurrency` ostaju.
- aktiviranje: Admin i Platform Kit danas rade na `pull_request` i `workflow_dispatch`; Hotel i na `push` u
  `master` i `phase-**`. Ne menjati okidače u ovom koraku (POS je `workflow_dispatch` samo zato što je
  odlučeno da CI ne troši minute na svaki push; ovo je posebna odluka vlasnika po repou).

## 3. Rizici i troškovi

- **Minute.** Hotel je javan, pa su minute na GitHub-hosted Linux runnerima za njega besplatne. Admin Panel i Platform Kit su
  privatni: GitHub Free daje 2000 minuta mesečno, Linux minut je 1x. Ova tri workflow-a su po jedan posao
  (timeout 30, 30 i 20 minuta); stvarno trajanje na GitHub-u nije mereno. Budžet se deli sa POS-om ako je i on privatan.
  Proveriti `Settings -> Billing` pre prebacivanja.
- **Javni Hotel repo.** Danas fork PR izvršava kod na NAS-u. Prelaskom na GitHub-hosted taj rizik nestaje.
  To je razlog više za prebacivanje, ne samo ušteda. Do prelaska važi pravilo iz komentara u workflow-u:
  nikad `pull_request_target`, odobrenje za spoljne saradnike ostaje uključeno.
- **Drugačije okruženje.** NAS baza radi na tmpfs-u sa `fsync=off`; GitHub service kontejner to nema, pa su moguće
  razlike u brzini. Verzija je ista (`postgres:16-alpine`). Ako testovi budu spori, `-c fsync=off` se dodaje kroz `options`.
- **Prvi zeleni run nije zagarantovan.** Ova tri repoa su dugo radila samo na NAS-u; nakon prelaska mogu
  izaći na videlo greške koje je NAS okruženje skrivalo (kao u POS-u, gde je master imao latentne padove).
  Plan: prvi run `workflow_dispatch` na grani, pa tek onda spajanje.
- **Lockfile posle vendorovanja.** `pnpm-lock.yaml` se menja za `@platform/*` zapise; to je mehanički diff.
  Proveriti da instalacija ne dira `node_modules` van repoa.
- **Dvostruki izvor istine.** Tarball u potrošaču i izvorni kod u Kitu mogu da se razilaze. Ublažavanje: u
  `vendor/platform/README.md` potrošača navesti iz kog commita Kita je tarball.

## 4. Redosled i provera

1. Platform Kit: samo `runs-on: ubuntu-latest`, `workflow_dispatch` na grani. Najmanje rizika: nema baze ni registry-ja.
2. Admin Panel: tarball `platform-licensing-0.3.0.tgz`, `pnpm.overrides`, service `postgres:16-alpine`, `workflow_dispatch` na grani, zelen run, pa PR.
3. Hotelski sistem: tarballi `platform-licensing-0.3.0.tgz` i `platform-money-0.2.1.tgz`, service `postgres:16-alpine`, isto.
4. Posle zelenog runa sva tri: ukloniti `github-runner-claude`, volumene `claude-gh-runner-home` i
   `claude-gh-runner-state`, četiri GitHub runnera u podešavanjima repoa, i ostatke
   `ci-runner-claude`, `postgres-test-claude`, `hotel-ci-runner-claude`, `hotel-postgres-test-claude`
   (vlasnik potvrđuje brisanje; stanje NAS-a nije proveravano u ovom predlogu).
5. Ažurirati `NAS-MAPA-PORTOVA.md` (redovi „claude-ci“, „claude-hotel-ci“, „github-runner-claude“).

Svaki korak ide kao zaseban PR u odgovarajućem repou, bez spajanja dok vlasnik ne odobri.

## 5. Šta ostaje otvoreno

Provereno u kodu 2026-12-13: Redis (2.2), verzija Postgresa i ekstenzije (2.2), zavisnosti Platform Kita (2.1), vidljivost repoa (odeljak 1).

Nije provereno:

- Pokrenuti kontejneri na NAS-u. Verzija je zaključena iz compose fajlova u repoima, bez SSH-a.
- Stvarno trajanje CI-ja na `ubuntu-latest` i preostali budžet minuta za privatne repoe (`Settings -> Billing`).
- Da li će prvi run na GitHub-u biti zelen. To pokazuje tek `workflow_dispatch` na grani.
