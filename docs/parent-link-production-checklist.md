# POS cloud-api kao dete Centralnog Admina: spisak za produkciju

Stanje: priprema. Ništa od ovoga nije pokrenuto u produkciji; korake sa tokenima radi vlasnik.

## 1. Šta cloud-api traži od okruženja

| Promenljiva                    | Pravilo                                                         |
| ------------------------------ | --------------------------------------------------------------- |
| `NODE_ENV` ili `APP_ENV`       | `production`                                                    |
| `CENTRAL_ADMIN_URL`            | `https://...` (običan http samo za localhost)                   |
| `CENTRAL_ADMIN_SERVICE_TOKEN`  | servisni token koji izdaje Centralni Admin, najmanje 32 znaka   |
| `INTERNAL_JOB_TOKEN`           | drugi, različit token, najmanje 32 znaka; isti upisan u workeru |
| `CENTRAL_ADMIN_ALLOW_INSECURE` | ne sme postojati u produkciji (cloud-api odbija da se pokrene)  |

Tokeni se ne upisuju u fajlove u repou ni u čet.

## 2. Provera pre prvog deploya

Na serveru, sa učitanim produkcionim okruženjem:

```powershell
npx ts-node -r tsconfig-paths/register src/scripts/parent-link-preflight.ts
```

Čita samo okruženje, ne zove Centralni Admin i ne ispisuje tokene. Ispis `OK` ili spisak šta da se promeni; izlazni kod 1 kad nešto fali.

## 3. Redosled posle provere (vlasnik ili orkestrator, uz odobrenje)

1. Deploy cloud-api sa gornjim okruženjem; `GET /health/ready` mora biti zelen.
2. Pokrenuti `POST /internal/jobs/parent-feed` (zaglavlje `x-internal-job-token`) i proveriti da feed povlači `/v1/products/pos/changes`.
3. Pokrenuti `POST /internal/jobs/parent-licence-sweep` i proveriti da licence pristižu.
4. Pozivnica vlasniku restorana ide kroz Centralni Admin (`owner-invite`), a vlasnik je prihvata kroz aktivaciju u POS-u.
5. Worker ima raspored za oba posla (sada ga u produkciji nema u ovom repou: proveriti).

## 4. Otvoreno

- Ko izdaje servisni token u Centralnom Adminu i gde se čuva: odluka vlasnika.
- Živa proba feeda i pozivnice nije rađena.
