# Predlog: CI za Admin Panel, Hotelski sistem i Platform Kit na GitHub-hosted runnerima

Datum: 2026-12-10. Status: predlog. Nijedan workflow nije menjan i nijedan runner nije dirnut.
Odluka vlasnika (2026-12-08): sav CI ide na GitHub-ove runnere, ne na NAS. POS je već prebačen
(`ci.yml` na `ubuntu-latest`); ovde su tri repoa koja još koriste `runs-on: [self-hosted, nas]`.

## 1. Stanje

| Repo            | Workflow                   | Runner               | Zašto je vezan za NAS                                                                                                                                     |
| --------------- | -------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Admin Panel     | `.github/workflows/ci.yml` | `[self-hosted, nas]` | `@platform/licensing` 0.3.0 dolazi iz Verdaccio-a (`http://192.168.1.199:4873`); baza je dugovečni `postgres-test-claude` na NAS-u                        |
| Hotelski sistem | `.github/workflows/ci.yml` | `[self-hosted, nas]` | `@platform/licensing` 0.3.0 i `@platform/money` 0.2.1 iz Verdaccio-a; baza je `hotel-postgres-test-claude` na mreži `claude-gh-runner_default`            |
| Platform Kit    | `.github/workflows/ci.yml` | `[self-hosted, nas]` | `.npmrc` repoa je u gitignore i pokazuje na localhost; install ide kroz `~/.npmrc` runnera. Sam Kit je izvor paketa, pa po svoj prilici ne treba registry |

Svi koriste pnpm 9.6.0 i Node 20, što `ubuntu-latest` ima kroz `pnpm/action-setup` i `actions/setup-node`.

## 2. Šta se menja

### 2.1 Zavisnosti `@platform/*`: vendorovani tarballi

Isti postupak kao u POS-u (`vendor/platform/*.tgz` plus `pnpm.overrides` na `file:vendor/platform/...`).
Time `pnpm install --frozen-lockfile` ne traži registry i `.npmrc` bez `@platform:registry` radi i na
GitHub-u.

1. Iz Platform Kita napraviti tarball svake verzije koju repoi koriste: `pnpm --filter @platform/<paket> pack`.
   Admin Panel treba `licensing` 0.3.0; Hotel treba `licensing` 0.3.0 i `money` 0.2.1.
2. Kopirati ih u `vendor/platform/` svakog potrošača, pod imenom `platform-<paket>-<verzija>.tgz`.
3. U korenskom `package.json` potrošača dodati `pnpm.overrides`:
   `"@platform/licensing": "file:vendor/platform/platform-licensing-0.3.0.tgz"` (i `money` u Hotelu).
4. Ukloniti `@platform:registry=...` iz `.npmrc`, pa `pnpm install` bez `--frozen-lockfile` jednom, da lockfile
   više ne sadrži URL registry-ja, i commitovati novi `pnpm-lock.yaml`.
5. Provera: `grep -n "192.168.1.199" pnpm-lock.yaml .npmrc` ne sme ništa da vrati.

Cena: nova verzija paketa znači novi tarball u svakom potrošaču. To je ručni korak pri izdavanju
(`pnpm pack` u Kitu, kopiranje, promena imena u overrides). U POS-u je to već prihvaćeno; ako postane
učestalo, tarballi mogu da idu kao GitHub Release asset Platform Kita uz `pnpm.overrides` na release URL,
ali to traži token za privatni repo pa se za sada ne predlaže.

Tarballi nisu tajna: paketi nemaju pristupne podatke i `scripts/guard-registry.test.mjs` u Kitu već čuva
da se u njih ne upiše adresa registry-ja.

### 2.2 Baze: service kontejneri umesto NAS baza

GitHub-hosted runner ima Docker, pa job sam podiže Postgres. Razlog zbog kog su NAS workflow-i izbegavali
kontejnere (mail vlasniku pri svakom zaustavljanju) ovde ne važi: kontejneri žive u GitHub-ovoj VM, ne na NAS-u.

Admin Panel:

```yaml
services:
  postgres:
    image: postgres:16
    env: { POSTGRES_PASSWORD: postgres }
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
database“ postaje nepotreban (VM se briše), ali može da ostane bez štete.

Hotelski sistem: isti `postgres:16` service, `DATABASE_URL: postgres://postgres:postgres@localhost:5432/postgres`,
`HOTEL_TEST_DB_PREFIX` ostaje. Korak „Test database reachable“ (`getent hosts hotel-postgres-test-claude`)
se zamenjuje običnim `pg_isready -h localhost`. Hotelski specovi prave sopstvene baze (`hotel_test_N`,
`hotel_migrate_N`), pa korisnik `postgres` mora ostati superuser, što `postgres:16` image daje.

Redis: u pregledanim workflow-ima Redis se ne koristi, pa se ne dodaje. Ako testovi `admin-worker` ili
hotelskog hub-a to traže (pri prvom pokretanju bi pali na vezi), dodaje se `redis:7-alpine` service na 6379,
isto kao u POS `ci.yml`.

Platform Kit: nema baze. Jedino treba proveriti da `pnpm install` radi bez registry-ja; ako Kit nema
spoljne `@platform/*` zavisnosti (a on ih izdaje), vendorovanje ne treba.

### 2.3 Izmene workflow-a

Za svaki repo:

- `runs-on: [self-hosted, nas]` -> `runs-on: ubuntu-latest`.
- uklanja se komentar o NAS runneru, Verdaccio-u i `~/.npmrc`.
- `pnpm install --frozen-lockfile --prefer-offline` ostaje.
- dodaje se `services:` blok iz 2.2 (Admin, Hotel).
- `permissions: contents: read` i `concurrency` ostaju.
- aktiviranje: Admin i Platform Kit danas rade na `pull_request` i `workflow_dispatch`; Hotel i na `push` u
  `master` i `phase-**`. Ne menjati okidače u ovom koraku (POS je `workflow_dispatch` samo zato što je
  odlučeno da CI ne troši minute na svaki push; ovo je posebna odluka vlasnika po repou).

## 3. Rizici i troškovi

- **Minute.** GitHub Free daje 2000 minuta mesečno za privatne repoe, a Linux minut je 1x. Raniji POS
  `ci.yml` je dug (13 poslova); ova tri workflow-a su po jedan posao od 5 do 15 minuta, što je u okviru,
  ali ako su repoi privatni i POS CI se pokreće često, budžet se deli. Proveriti
  `Settings -> Billing` pre prebacivanja.
- **Javni Hotel repo.** Danas fork PR izvršava kod na NAS-u. Prelaskom na GitHub-hosted taj rizik nestaje.
  To je razlog više za prebacivanje, ne samo ušteda. Do prelaska važi pravilo iz komentara u workflow-u:
  nikad `pull_request_target`, odobrenje za spoljne saradnike ostaje uključeno.
- **Drugačije okruženje.** Postgres 16 u kontejneru nije isti kao `postgres-test-claude` sa tmpfs-om. Moguće
  su razlike u vremenu izvršavanja i u verziji; proveriti verziju NAS baze pre prebacivanja
  (`docker exec postgres-test-claude postgres --version`) i uskladiti tag.
- **Prvi zeleni run nije zagarantovan.** Ova tri repoa su dugo radila samo na NAS-u; nakon prelaska mogu
  izaći na videlo greške koje je NAS okruženje skrivalo (kao u POS-u, gde je master imao latentne padove).
  Plan: prvi run `workflow_dispatch` na grani, pa tek onda spajanje.
- **Lockfile bez registry URL-ova.** Posle vendorovanja se `pnpm-lock.yaml` menja; to je veliki diff, ali
  mehanički. Proveriti da instalacija ne dira `node_modules` van repoa.
- **Dvostruki izvor istine.** Tarball u potrošaču i izvorni kod u Kitu mogu da se razilaze. Ublažavanje: u
  `vendor/platform/README.md` potrošača navesti iz kog commita Kita je tarball.

## 4. Redosled i provera

1. Platform Kit: provera da CI prolazi na `ubuntu-latest` bez registry-ja (najmanje rizika, nema baze).
2. Admin Panel: tarball `licensing`, service `postgres`, `workflow_dispatch` na grani, zelen run, pa PR.
3. Hotelski sistem: tarballi `licensing` i `money`, service `postgres`, isto.
4. Posle zelenog runa sva tri: ukloniti `github-runner-claude`, volumene `claude-gh-runner-home` i
   `claude-gh-runner-state`, četiri GitHub runnera u podešavanjima repoa, i ostatke
   `ci-runner-claude`, `postgres-test-claude`, `hotel-ci-runner-claude`, `hotel-postgres-test-claude`
   (vlasnik potvrđuje brisanje; stanje NAS-a nije proveravano u ovom predlogu).
5. Ažurirati `NAS-MAPA-PORTOVA.md` (redovi „claude-ci“, „claude-hotel-ci“, „github-runner-claude“).

Svaki korak ide kao zaseban PR u odgovarajućem repou, bez spajanja dok vlasnik ne odobri.

## 5. Šta ovaj predlog nije proverio

- Da li Admin worker ili Hotel hub traže Redis u testovima.
- Tačnu verziju Postgresa na NAS test bazama.
- Da li Platform Kit ima spoljne `@platform/*` zavisnosti.
- Da li su Admin Panel i Platform Kit repoi privatni (od toga zavise minute iz odeljka 3).
