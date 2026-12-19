# Rezervna kopija baze van NAS-a

Stanje danas: `infrastructure/nas/backup-db.sh` pravi `pg_dump` pre svakog deploya i čuva tri poslednja na
istom disku kao baza. To štiti od loše migracije. Ne štiti od kvara diska, požara, krađe ili
ransomware-a na NAS-u. Ovaj dokument opisuje drugi nivo iz `docs/deploy/produkcija-ald1n.md`, odeljak 5:
šifrovan dump koji svaki dan odlazi na lokaciju van kuće, uz probni restore.

Isporučeno u ovoj grani:

- `infrastructure/nas/offsite-backup.sh`: šifruje poslednji dump i šalje ga.
- `infrastructure/nas/offsite-restore-check.sh`: preuzima, dešifruje, vraća u privremeni Postgres i proverava.
- `infrastructure/nas/offsite-backup.test.sh`: test sa lažnim `age`, `rclone` i `docker`.

Skripte ništa ne šalju dok vlasnik ne postavi `OFFSITE_ENABLE=1`.

## Kako radi

1. U 03:15 NAS pokreće `offsite-backup.sh` sa `FRESH=1`. Skripta pozove `backup-db.sh` i dobije svež dump
   (`pg_dump` kroz `docker exec`, kontejner se ne dira). Bez `FRESH=1` uzima najnoviji dump iz foldera.
2. Dump se proveri (`gzip -t`, početak i kraj `pg_dump` izlaza).
3. `age` ga šifruje javnim ključem. Na NAS-u postoji samo javni ključ. Ako fajl sa ključem sadrži
   `AGE-SECRET-KEY`, skripta staje.
4. Računa se `sha256` šifrovanog fajla i broj redova u `tenants`, `locations`, `orders`, `order_items`,
   `payments`, `employees`, `products`. Brojevi se čitaju iz samog dump-a, pa važe baš za taj fajl.
5. `rclone` šalje tri objekta na `OFFSITE_REMOTE`: `pos-<UTC vreme>.sql.gz.age.sha256`, `...age.counts`,
   pa na kraju `...age`. Objekat koji postoji je zato uvek kompletan. Veličina na udaljenoj strani se
   uporedi sa lokalnom.
6. Čuvanje: najnoviji objekat svakog od poslednjih 14 dana, 8 nedelja (ISO, od ponedeljka) i 12 meseci.
   Sve ostalo se briše, zajedno sa `.sha256` i `.counts`. Fajlovi čije ime ne liči na `pos-...sql.gz.age`
   ostaju netaknuti. Brisanje se preskače ako novi objekat nije u listi.

Skripta izlazi sa 1 pri svakoj grešci: nema dump-a, loš ključ, neuspeo upload, pogrešna veličina.

## Ko čuva ključ

`age` ključ je par: javni (`age1...`) i privatni (`AGE-SECRET-KEY-...`). Ko izgubi privatni ključ, gubi
sve rezervne kopije. Ko ga ukrade i dođe do bucket-a, čita sve račune.

- Privatni ključ pravi vlasnik na svom računaru, ne na NAS-u: `age-keygen -o pos-backup.key`.
- Čuva se na najmanje dva mesta van NAS-a: menadžer lozinki i odštampan primerak ili USB u sefu.
- Na NAS ide samo javni ključ, u fajl `/volume1/prod/pos/offsite.pub` (ili env `AGE_RECIPIENT`).
- U repou nema ključeva ni tajni. Pristupni podaci za `rclone` stoje u `rclone.conf` na NAS-u, režim 600.
- Vlasnik određuje jednu zamensku osobu koja zna gde je ključ. Bez nje je vlasnik jedina tačka otkaza.

## RPO i RTO

RPO (koliko podataka se najviše gubi): do 24 sata plus vreme do sledećeg uspešnog slanja. Dump je u 03:15,
pa račun izdat u 21:00 ne postoji van kuće do sledeće noći. Ako NAS pukne pre toga, taj dan se
rekonstruiše iz fiskalnih izveštaja i papirnih računa. Za manji RPO treba česće slanje (na primer na 6
sati) ili replikacija toka (WAL), a to ovaj posao ne radi.

RTO (koliko traje povratak): nije izmeren. Procena je za sat do dva sata, i to uz pretpostavku da postoji
drugi Postgres 16 računar i da je privatni ključ pri ruci: preuzimanje, dešifrovanje, `psql` restore,
podizanje `cloud-api`, provera. Prvi probni restore odredi pravu brojku, upisati je ovde.

## Alarmi

Skripta sama ne šalje poruke. Alarm dolazi iz načina na koji se pokreće:

- Synology Task Scheduler: uključiti "Send run details by email" i "only when the script terminates
  abnormally". Izlaz 1 tada pošalje mejl.
- Dojava da je slanje stalo ćutke (NAS ugašen, zadatak isključen): na kraj komande dodati poziv servisa tipa
  Healthchecks.io: `... offsite-backup.sh && curl -fsS -m 10 https://hc-ping.com/<uuid>`. Servis javlja ako
  dojava ne stigne u 26 sati. To je jedini podatak koji napušta mrežu mimo bucket-a, i nije u skripti.
- Mesečni restore (dole). Prvi ga treba uraditi pre prvog pravog računa u produkciji.

## Rizici

- Izgubljen privatni ključ: kopije su neupotrebljive. Zato dva mesta i zamenska osoba.
- Ukraden privatni ključ: poslati dump-ovi se čitaju. Zamena ključa traži novi par i novo slanje; stare
  objekte treba obrisati ili ponovo šifrovati.
- Napadač na NAS-u ima `rclone` pristup i može da obriše sve u bucket-u. Ublažavanje: aplikacioni ključ
  ograničen na jedan bucket, B2 lifecycle pravilo koje čuva obrisane verzije najmanje 30 dana, ili Hetzner
  snapshot-i. Bez toga rezervna kopija nije zaštićena od ransomware-a.
- Dump nije samo baza. `prod.env` (uključujući `PIN_LOOKUP_KEY`) ne ulazi u ovaj dump i mora zasebno, šifrovan.
  Bez `PIN_LOOKUP_KEY` PIN-ovi iz vraćene baze ne rade.
- Podaci gostiju i zaposlenih napuštaju kuću: bucket u EU regionu i šifrovanje pre slanja (ovde je
  `age`) pokrivaju GDPR deo. Pravni osnov i ugovor sa pružaocem proverava vlasnik.
- `FRESH=1` ostavlja novi `.sql.gz` u `/volume1/.../backup`, a `backup-db.sh` čuva samo tri najnovija.
  Dnevni dump-ovi mogu da istisnu pre-migracioni dump istog dana. Ako to smeta, dnevni zadatak treba da
  koristi poseban `BACKUP_DIR`.
- Veliki dump + spor upload mogu da traju duže od prozora. Izmeriti prvi put, pa pomeriti sat.
- Nije proveren rad na pravom NAS-u i pravom bucket-u (vidi "Šta nije testirano").

## Šta vlasnik radi, korak po korak

1. Izabrati pružaoca u EU:
   - Backblaze B2, region EU Central (Amsterdam), ili
   - Hetzner Storage Box (Nemačka ili Finska), pristup kroz SFTP.
2. Napraviti nalog, bucket `pos-backup-prod` (B2) ili podnalog (Storage Box). B2: napraviti aplikacioni
   ključ samo za taj bucket, sa pravima čitanja, pisanja i brisanja. Uključiti lifecycle koji čuva
   prethodne verzije 30 dana.
3. Na svom računaru: `age-keygen -o pos-backup.key`. Javni ključ se ispiše ("Public key: age1..."). Privatni
   fajl odmah na dva mesta iz odeljka "Ko čuva ključ".
4. Na NAS-u (jednom): instalirati `rclone` i `age`, pa `rclone config` i napraviti remote, na primer
   `b2pos`. Upisati javni ključ u `/volume1/prod/pos/offsite.pub`.
5. Probni krug bez slanja (podrazumevano je suvo pokretanje):
   `BACKUP_DIR=/volume1/prod/pos/backup AGE_RECIPIENT_FILE=/volume1/prod/pos/offsite.pub OFFSITE_REMOTE=b2pos:pos-backup-prod/db FRESH=1 bash infrastructure/nas/offsite-backup.sh`
   Treba da piše `DRY RUN` i "would upload".
6. Prvo pravo slanje, uz dodato `OFFSITE_ENABLE=1`. Proveriti u konzoli pružaoca da postoje tri objekta.
7. Odmah posle: probni restore sa drugog računara (sledeći odeljak). Dok to ne prođe, kopija se ne računa.
8. Synology Task Scheduler, dnevno u 03:15, korisnik root (treba mu `docker`): ista komanda sa
   `OFFSITE_ENABLE=1`, mejl pri grešci i dojava iz odeljka "Alarmi".

## Probni restore, jednom mesečno

Na računaru sa `docker`, `rclone` i `age`, ne na NAS-u. Privatni ključ se prosleđuje lokalno:

```bash
AGE_IDENTITY_FILE=/put/do/pos-backup.key \
OFFSITE_REMOTE=b2pos:pos-backup-prod/db \
bash infrastructure/nas/offsite-restore-check.sh
```

Skripta uzima najnoviji objekat (ili `OBJECT=<ime>`), proverava `sha256`, dešifruje, podiže
`postgres:16-alpine` pod jedinstvenim imenom bez otvorenog porta, vraća dump, pokreće
`infrastructure/backup/restore-drill-checks.sql` i poredi broj redova sa brojevima zapisanim pri
pravljenju kopije. Kontejner i dešifrovani fajlovi se brišu na kraju, i pri grešci. Izlaz 0 znači da je sve
prošlo, izlaz 1 da nešto nije. Rezultat se beleži po `docs/runbooks/backup-restore-drill.md`, odeljak 5.

## Šta nije testirano

Skripte su proverene samo sa lažnim `age`, `rclone` i `docker` (`bash infrastructure/nas/offsite-backup.test.sh`).
Nije bilo pravog `age`, pravog `rclone`-a, pravog bucket-a, pravog Postgres kontejnera ni pokretanja na
NAS-u. Ne znamo još: kako se `age` i `rclone` ponašaju na DSM-u, tačno vreme uploada, RTO.
`shellcheck` nije bio dostupan.
