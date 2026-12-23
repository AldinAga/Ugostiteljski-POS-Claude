# Licenca: pokrivenost ekrana po stanju

Stanje 23.12.2026, `apps/admin-web`. Putanje su relativne na `apps/admin-web`. Svaka tvrdnja ima fajl:red.

## Kako se stanje prenosi

| Stanje (GET /licence/status)                                                      | Nivo zaključavanja                        | Izvor                                                     |
| --------------------------------------------------------------------------------- | ----------------------------------------- | --------------------------------------------------------- |
| GRACE, VALID                                                                      | none: ništa nije zaključano               | `lib/licenceLock.ts:57-59`                                |
| EXPIRED, razlog `expired` (kod `subscription_expired`)                            | writes: čitanje ostaje, pisanje se odbija | `lib/licenceLock.ts:60-61`                                |
| EXPIRED, razlog suspended / revoked / cancelled / unknown (kod `licence_blocked`) | full                                      | `lib/licenceLock.ts:62`                                   |
| NONE (kod `no_entitlement`)                                                       | full                                      | `lib/licenceLock.ts:57-62`, `lockInfoForStatus` red 65-67 |

## Šta važi za svaki ekran (jedno mesto, ne po ekranu)

- **Traka** (`LicenceBanner`) stoji iznad sadržaja svake stranice u ljusci: `components/DashboardShell.tsx:52`.
  GRACE: status "radite u prelaznom roku". EXPIRED i blokada: alert sa rečenicom po razlogu (`lib/licence.ts`, `bannerFor`).
- **Pisanje** (POST/PUT/PATCH/DELETE i `postFile`) prolazi kroz `assertWritable` pre mreže: `api/client.ts:56` i `api/client.ts:112`. Pod bilo kojim zaključavanjem baca grešku sa srpskom porukom po razlogu (`lib/licenceLock.ts:89-99`). Izuzeci: `/auth/login`, `/auth/owner-activation`, `/auth/logout` (`lib/licenceLock.ts:86`).
- **Dugmad Sačuvaj / Dodaj / Obriši** nisu onemogućena. Klik se odbija porukom iz pre-flight provere i ekran je prikazuje u svom `role="alert"` polju. Jedini onemogućeni dugme je potvrda u `ConfirmDialog` (`components/ConfirmDialog.tsx:35,67`).
- **Potpuna blokada i NONE**: ljuska zamenjuje stranicu jednim obaveštenjem i dugmetom "Licenca"; samo `/pretplata` ostaje: `components/DashboardShell.tsx:54-66`.
- **Čitanje pod istekom**: server pušta samo deo ruta (`@AllowLapsedLicence`); ostalo vraća 402 i ekran prikazuje licencnu poruku kroz `QueryErrorNotice` (`components/QueryErrorNotice.tsx:16-24`) ili `licenceErrorText` (`lib/licenceError.ts:10`), nikad "nema podataka".

## Ekrani

Kolona "Čitanje 402" je red gde ekran prikazuje licencnu poruku za odbijeno čitanje. Kolona "Greška pisanja" je red gde catch prikazuje `err.message` (pre-flight tekst) ili tekst koji ga zadržava. Test: da = postoji test koji pada bez izmene.

| Ekran                                                                   | Čitanje 402                                                                | Greška pisanja                                                                                | Test čitanja                                                         | Test pisanja po stanju                                           |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `/login` (`app/(auth)/login/page.tsx`)                                  | nema čitanja                                                               | prijava je uvek dozvoljena (`licenceLock.ts:86`)                                              | ne                                                                   | ne (važi `clientLicenceLock.test.ts`, `/auth routes`)            |
| `/aktivacija` (`app/(auth)/aktivacija/page.tsx`)                        | nema čitanja                                                               | aktivacija je uvek dozvoljena (`licenceLock.ts:86`)                                           | ne                                                                   | ne (isto)                                                        |
| `/uredjaj` (`app/uredjaj/page.tsx`)                                     | nema                                                                       | direktan `fetch`, bez pre-flight (`page.tsx:119`); javni parovi uređaja, bez licencne provere | ne                                                                   | ne                                                               |
| `/` početna (`app/(dashboard)/page.tsx`)                                | `page.tsx:88,150,163`                                                      | nema pisanja                                                                                  | ne                                                                   | nema pisanja                                                     |
| `/pretplata`                                                            | prikazuje stanje i modul listu (`components/licence/SubscriptionPage.tsx`) | nema pisanja                                                                                  | da (`SubscriptionPage*.test.tsx`, e2e `licence-lock-states.spec.ts`) | nema pisanja                                                     |
| `/catalog`                                                              | `page.tsx:270,425`                                                         | `page.tsx:195,228,643,692,966`                                                                | ne                                                                   | ne                                                               |
| `/catalog` grupe modifikatora (`components/catalog/ModifiersPanel.tsx`) | nema                                                                       | poruka je ranije gubila licencni tekst (`lib/modifiers.ts:68`); popravljeno u ovom PR-u       | nema                                                                 | da (`lib/__tests__/modifiersLicence.test.ts`)                    |
| `/items`                                                                | `page.tsx:222`                                                             | `page.tsx:85`                                                                                 | da (`items/__tests__/licence402.test.tsx`)                           | da (`items/__tests__/licenceWrite.test.tsx`)                     |
| `/units-of-measure`                                                     | `page.tsx:211`                                                             | `page.tsx:89,98`                                                                              | da (`units-of-measure/__tests__/licence402.test.tsx`)                | da (`units-of-measure/__tests__/licenceWrite.test.tsx`)          |
| `/staff`                                                                | `page.tsx:391,545`                                                         | `page.tsx:193,40` (poruka PIN-a zadržava `err.message`)                                       | ne                                                                   | da (`staff/__tests__/licenceWrite.test.tsx`, postavljanje PIN-a) |
| `/magacin`                                                              | `page.tsx:276,561`                                                         | `page.tsx:177,189,438,450,755,784,1154,1183,1222`                                             | ne                                                                   | ne                                                               |
| `/inventory`                                                            | `page.tsx:207,417`                                                         | nema pisanja                                                                                  | ne                                                                   | nema pisanja                                                     |
| `/tables`                                                               | `page.tsx:133,147`                                                         | `page.tsx:514,528`                                                                            | ne                                                                   | ne                                                               |
| `/settings`                                                             | `page.tsx:109,442`                                                         | `page.tsx:96,222,232,248,516,659`; otpremanje slike ide kroz `postFile` (`api/client.ts:112`) | da (`settings/__tests__/read-error.test.tsx`)                        | ne                                                               |
| `/locations`                                                            | `page.tsx:258,356`                                                         | `page.tsx:124,139`                                                                            | ne                                                                   | ne                                                               |
| `/locations/compare`                                                    | `page.tsx:107`                                                             | nema pisanja                                                                                  | da (`locations/compare/__tests__/licence402.test.tsx`)               | nema pisanja                                                     |
| `/locations/connect`                                                    | `page.tsx:449`                                                             | `page.tsx:257,313,349`                                                                        | da (`locations/connect/__tests__/locations-error.test.tsx`)          | ne                                                               |
| `/procurement`                                                          | `page.tsx:332,429`                                                         | `page.tsx:122,135`; `lib/procurementMessages.ts:15` zadržava `err.message`                    | da (`procurement/__tests__/reorder-error.test.tsx`)                  | ne                                                               |
| `/prvo-pokretanje`                                                      | nema `QueryErrorNotice`                                                    | `page.tsx:42-47,69` zadržava `err.message`                                                    | ne                                                                   | ne                                                               |
| `/reports`                                                              | `page.tsx:449,536`                                                         | izvoz: `page.tsx:285` (GET `getBlob`, bez pre-flight, poruka sa servera)                      | ne                                                                   | nema pisanja                                                     |

Ljuska i stanja, sa testovima:

- Traka po stanju: `components/__tests__/LicenceBanner.test.tsx`, `lib/__tests__/licenceContractMatrix.test.ts`, `licenceWarningMatrix.test.ts`.
- Potpuna blokada skriva stranicu, `/pretplata` ostaje: `components/__tests__/DashboardShellBlock.test.tsx`.
- Stanje u nivo zaključavanja: `hooks/__tests__/useLicenceStatus.level.test.tsx`, `lib/__tests__/licenceLockLevel.test.ts`.
- Pre-flight poruka po razlogu: `api/__tests__/clientLicenceReasonPath.test.ts`, `lib/__tests__/licenceLockReason.test.ts`.
- Vizuelno (Playwright, `/pretplata` i početna, sva stanja): `e2e/tests/licence-lock-states.spec.ts`.

## Brojke

19 ekrana (3 van ljuske, 16 u ljusci). Čitanje 402 pokriveno testom na 6 ekrana plus `/pretplata`. Pisanje po stanju pokriveno testom na 3 ekrana (items, units-of-measure, staff) i na zajedničkoj poruci grupa modifikatora.

## Šta ostaje (stvarne praznine)

- Pisanje po stanju nije testirano na `/catalog`, `/magacin`, `/tables`, `/settings`, `/locations`, `/locations/connect`, `/procurement`, `/prvo-pokretanje`. Svi pozivaju istu `assertWritable` (`api/client.ts:56`) i prikazuju `err.message`; razlika u odnosu na testirane ekrane je samo forma.
- Čitanje 402 nije testirano na `/catalog`, `/magacin`, `/inventory`, `/tables`, `/staff`, `/locations`, `/reports`, `/`.
- `/uredjaj` ima direktan `fetch` (`app/uredjaj/page.tsx:119`): javni tok parovanja, ne prolazi kroz licencu. Poznato, status se ne menja.
- Dugme "Sačuvaj" u formama nije onemogućeno pod zaključavanjem (odbija se klikom, uz poruku). Poznato, status se ne menja.
- NONE se ne razlikuje od otkazane pretplate na klijentu (nema `parentNone` u `GET /licence/status`).
