# Dokaz backup/restore-a (Postgres + uploads)

Dopuna `backup-restore-drill.md`. Drill proverava skinuti backup iz object
storage-a; ova skripta dokazuje da se `pg_dump` -> `pg_restore` ciklus vraća
bez gubitka podataka i da kopija uploads foldera ima isti checksum. Radi bez
cloud pristupa i bez npm zavisnosti.

## Pokretanje

Potrebni su `pg_dump`, `pg_restore` i `psql` (na PATH-u ili u `PG_BIN`) i
nalog koji sme da pravi i briše baze na tom serveru.

```bash
# Samostalan dokaz: skripta sama pravi izvornu bazu i uploads sa svojim podacima
PGPASSWORD=... node scripts/backup-restore-proof.mjs \
  --admin-url=postgresql://postgres@localhost:5432/postgres --self-seed

# Dokaz nad postojećom bazom (samo čitanje: sesija je read-only)
node scripts/backup-restore-proof.mjs --admin-url=<url> \
  --source-db=<ime-baze> --uploads-dir=<putanja do uploads>
```

Izlaz je JSON izveštaj (`ok`, brojevi redova i md5 po tabeli, checksum
uploads-a, `problems`). Izlazni kod je 0 samo kad se sve poklapa.

## Šta tačno radi

1. `pg_dump --format=custom` izvorne baze u privremeni folder.
2. Pravi NOVU bazu `pos_restore_proof_<vreme>` i vraća dump sa `pg_restore`.
3. Po tabeli (svi šemi osim sistemskih) poredi tačan broj redova i md5 sadržaja
   redova. Prazan izvor (nula tabela) je greška, ne uspeh.
4. Kopira uploads u privremeni folder i poredi sha256 stabla (putanje + bajtovi)
   i broj fajlova. Uploads bez ijednog fajla je greška.
5. U `finally` briše samo baze koje je sam napravio (ime mora početi sa
   `pos_restore_proof_`) i svoj privremeni folder.

## Testovi

```bash
node --test scripts/backup-restore-proof.test.mjs                      # jedinični, bez baze
PROOF_ADMIN_URL=postgresql://postgres@localhost:5432/postgres \
  PGPASSWORD=... node --test scripts/backup-restore-proof.test.mjs     # + pravi dump/restore
```

Integracioni slučajevi bez `PROOF_ADMIN_URL` ili bez klijentskih alata se
preskaču (vidljivo kao `skipped`), ne prolaze tiho. Jedan od njih briše i menja
red u vraćenoj bazi i traži da dokaz padne.

## Ograničenja

- Proverava logičku istovetnost podataka, ne format fajlova ni performanse.
- Na sporom serveru `CREATE DATABASE` može da traje minutima (lokalno je
  merena jedna runda od oko 2,5 minuta uz druge sesije na istom serveru).
- md5 sadržaja čita celu tabelu: za veoma velike baze pokretati na kopiji.
- Ne dokazuje šifrovanje, offsite upload ni skidanje iz S3; to pokrivaju
  `restore-drill.yml` i `infrastructure/nas/offsite-restore-check.sh`.

## Predlog za CI (nije dodato, workflow fajlovi nisu menjani)

Job na `ubuntu-24.04` sa `services: postgres:16`, pa
`node --test scripts/backup-restore-proof.test.mjs` uz `PROOF_ADMIN_URL` na taj
servis. Pošto `postgresql-client-16` mora da odgovara serveru, instalirati ga
isto kao u postojećim Postgres job-ovima.
