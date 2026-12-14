# Nadzor NAS staginga (staging-watch)

Skripta `infrastructure/nas/staging-watch.sh` svakih 5 minuta proverava staging POS na NAS-u i javlja
čim nešto stane. Čista je bash skripta, radi samo čitanje (ništa ne pokreće, ne zaustavlja i ne
restartuje) i ne traži instalaciju bilo čega na NAS-u.

## Šta tačno javlja

Jedan red po problemu, u obliku `ključ: tekst`. Izlaz je 0 kad je sve u redu, 1 kad postoji bar jedan problem.

| Ključ                 | Kada                                                                                                                                                                                                |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docker`              | nijedan kontejner `pos-*-claude` (niti Centralnog admina: `postgres-claude`, `admin-api-claude`, `admin-web-claude`, `admin-worker-claude`) nije pronađen (Docker ne odgovara ili je stack nestao)  |
| `container:<ime>`     | status kontejnera nije `running` (exited, restarting, dead...)                                                                                                                                      |
| `health:<ime>`        | healthcheck kontejnera je `unhealthy`                                                                                                                                                               |
| `restart:<ime>`       | `RestartCount` je veći nego pri prošloj proveri. Ovako se vidi petlja kao ona od 2026-12-13, kad je gateway izlazio sa kodom 0                                                                      |
| `http:<port/putanja>` | adresa na 192.168.1.199 ne odgovara 2xx/3xx u 5 s: 13000/api/v1/health/live, 13100/admin, 13100/kasa/, 13100/kuhinja/, 13001, 13005, 13006, 18081, 18082 i 4100/v1/keys (roditelj, Centralni admin) |
| `disk`                | na `/volume1` je slobodno manje od 15% (upozorenje) ili manje od 8% (kritično)                                                                                                                      |
| `backup`              | nema `*.sql.gz` u `/volume1/ci/pos/backup` ili je najnoviji stariji od 24 h                                                                                                                         |

Pri prvom pokretanju nema prethodnog `RestartCount`, pa se restart ne javlja; brojač se samo upiše.

## Kako se javlja

Alarm se javlja jednom, kad se njegov ključ prvi put pojavi, a ne svakih 5 minuta. Stanje prošle provere
je u `/volume1/ci/pos/watch.keys` (i `watch.restarts` za brojače restarta). Kad svi ključevi nestanu,
stiže jedna poruka "recovered". Ako problem nestane pa se vrati, javlja se ponovo.

Svako javljanje se upisuje u `/volume1/ci/pos/watch.log` (poslednjih 2000 redova). Ako je u okruženju
postavljen `WATCH_NOTIFY_URL`, ista poruka se šalje i POST-om na tu adresu. Uzmi ntfy.sh temu, na primer
`https://ntfy.sh/<tvoja-tajna-tema>`, pa pretplatu na tu temu otvori u ntfy aplikaciji na telefonu
(ntfy može da prosledi poruku i na e-mail, to se podešava u ntfy aplikaciji, ne u skripti). Bez
`WATCH_NOTIFY_URL` skripta samo piše u log. Ako POST ne uspe, stanje se ne upisuje i sledeća provera
pokušava ponovo.

Adresa teme je tajna: ne ide u repozitorijum, samo u DSM zadatak.

## Uvođenje u DSM

1. Pošalji skriptu na NAS uz deploy (`deploy.sh` već šalje `infrastructure/nas/` u `/volume1/ci/pos/src`),
   ili je kopiraj ručno u `/volume1/ci/pos/staging-watch.sh`.
2. DSM, Control Panel, Task Scheduler, Create, Scheduled Task, User-defined script.
3. User: `root` (treba pristup Dockeru i `/volume1`). Schedule: svakih 5 minuta, ceo dan.
4. Task Settings, User-defined script:

   ```bash
   WATCH_NOTIFY_URL="https://ntfy.sh/<tvoja-tajna-tema>" \
     bash /volume1/ci/pos/src/infrastructure/nas/staging-watch.sh
   ```

   Bez `WATCH_NOTIFY_URL` u prvom redu dobijaš samo log.

5. Pokreni zadatak ručno (Run) i pogledaj `/volume1/ci/pos/watch.log`.

Opcije kroz okruženje: `WATCH_HOST` (podrazumevano 192.168.1.199), `WATCH_URLS` (lista `port/putanja`
razdvojena razmakom), `WATCH_BACKUP_MAX_HOURS` (24), `BACKUP_DIR`, `STATE_DIR`, `WATCH_LOG`.

## Kako se testira

Bez NAS-a, sa lažnim docker, curl i df:

```bash
bash infrastructure/nas/staging-watch.test.sh
```

Test pokriva: sve u redu, zaustavljen kontejner, `unhealthy`, rast `RestartCount`, HTTP 503 i 000,
disk 10%, 5% i tačno 15% slobodno, star i nepostojeći backup, jedno javljanje za tri uzastopna alarma,
"recovered", ponovni alarm posle oporavka, ponovni pokušaj kad POST ne uspe i režim samo-log.

Na pravom NAS-u: pokreni zadatak ručno, pa zaustavi jedan nebitan kontejner (`docker stop pos-guest-web-claude`),
sačekaj sledeću proveru, očekuj red `container:pos-guest-web-claude` u logu i poruku na telefonu, pa ga
pokreni nazad i očekuj "recovered".

## Šta NE pokriva

- Ne radi ako je sam NAS ugašen ili mu je Task Scheduler pao: nema nikoga ko bi to javio. Spoljni
  pregled (npr. UptimeRobot ka javnoj adresi) nije deo ovog rešenja.
- Backup se pravi samo pri deploy-u (`backup-db.sh`). Posle dana bez deploy-a alarm `backup` će se
  javiti iako ništa nije pokvareno. Ako to smeta, podigni `WATCH_BACKUP_MAX_HOURS` ili uvedi
  noćni backup posebnim zadatkom.
- Proverava da dump postoji i koliko je star, ne i da se može vratiti.
- HTTP provera gleda samo status kod, ne sadržaj odgovora.
- Restart se hvata samo ako se desio između dve provere i brojač je porastao; kontejner koji se
  ponovo napravi (`docker compose up` sa novom slikom) vraća brojač na 0 i ne javlja se kao restart.
- Ne meri CPU, memoriju ni dužinu reda poslova. Za to postoji Prometheus stack u
  `infrastructure/monitoring/`, koji još nije povezan ni sa kim.
