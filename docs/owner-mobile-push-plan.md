# Owner Mobile: push obaveštenja za novu porudžbinu i zatvaranje smene (plan i procena)

Datum: 2026-12-18. Samo plan, bez izmene koda. Svi putevi su relativni u odnosu na koren repoa.

Oznake: [PROVERENO] znači da sam pročitao kod ili dokument. [PRETPOSTAVKA] znači da nisam proverio i da se to mora potvrditi pre rada.

## 1. Sažetak

Cevovod za push je skoro ceo napravljen i ima iskren neuspeh. Nedostaju tri stvari: (a) proizvođač događaja "nova porudžbina", (b) događaj "smena/kasa zatvorena" uvek, a ne samo kad ima razlike, (c) dodirom na obaveštenje se ne otvara pravi ekran. Pored toga nema podešavanja Expo/EAS i FCM/APNs naloga, pa danas nijedan push ne stiže do telefona. To radi vlasnik van koda (odeljak 5).

## 2. Šta već postoji [PROVERENO]

Backend, `apps/cloud-api/src/modules/notifications/`:

- `notifications.service.ts`: `raiseEvent(event)` je ulaz za proizvođače (pravilo, pa dispatch). Tokeni: `registerPushToken`, `revokePushToken`, `listPushTokens`. Preferencije: `listPreferences`, `setPreference`.
- `notification-rule-engine.service.ts`: `DEFAULT_RULE_CATALOG` se lazy upisuje po tenantu preko `ensureRule`. Već postoje `cash.difference_above_limit` (in_app+push), `work_shift.opened` i `work_shift.closed` (samo in_app), `guest.request_created` i `sales.daily_summary` (in_app+push). Dedup preko `dedupKey` i `cooldownSeconds`. Zaključana pravila (`isLocked`) zaobilaze preferencije.
- `notification-dispatch.service.ts`: za svakog primaoca i kanal upisuje red u `notification_deliveries`, pa za push čita `push_tokens` (filter po `tenantId` i `employeeId`, bez opozvanih). Bez tokena odmah upisuje `failed` sa porukom. Bez Redisa koristi `NoopNotificationQueueProvider`, što daje `failed`, ne lažni uspeh.
- `notifications.controller.ts`: `POST/GET/DELETE /notifications/push-tokens`, `GET/POST /notification-preferences`, `GET /notification-rules`, `PATCH /notification-rules/:ruleId`. Ceo modul je pod `@RequireModule('notifications')` (Starter i više), a tokeni i preferencije traže dozvolu `notifications.manage_preferences`.
- `owner-recipients.service.ts`: `resolve(tenantId)` vraća samo aktivne zaposlene sa sistemskom ulogom owner/admin, filtrirano po `tenantId`.
- Šema, `apps/cloud-api/src/database/schema/index.ts` (oko reda 2579 i dalje): `notification_rules`, `notification_events`, `notification_deliveries`, `notification_preferences` (po zaposlenom, tipu događaja i kanalu, `enabled`, `minSeverity`), `push_tokens` (jedinstven par `tenantId`+`token`). Pomoćna kolona `locations.timezone` (default `Europe/Belgrade`, red 116).

Proizvođači koji već postoje:

- `apps/cloud-api/src/modules/payments/payment.service.ts`, `closeCashSession` (red 523) poziva `raiseCashDifferenceEvent` posle commit-a, u try/catch. Okida SAMO kad je `varianceMinor !== 0`.
- `apps/cloud-api/src/modules/shifts/shift.service.ts`, `clockOut` poziva `raiseShiftEvent('work_shift.closed')`. Primaoci nisu zadati, pa idu svi aktivni zaposleni. Kanal je samo in_app.
- `apps/cloud-api/src/modules/guest-requests/guest-requests.service.ts`, `notifyCreated` je dobar uzorak: primaoci iz `OwnerRecipientsService`, prazna lista znači izlazak (da dispatch ne bi poslao svima), greška samo u `warn`.

Worker, `apps/cloud-worker/src/`:

- `notifications/push-delivery.service.ts`: idempotencija (već `sent`/`delivered` se preskače), ponovno čitanje tokena u trenutku slanja, opoziv mrtvih tokena, `sent` tek kad Expo prihvati, tiket se čuva za kasniju proveru.
- `notifications/expo-push.provider.ts`: pravi provider, `POST https://exp.host/--/api/v2/push/send`, serije od 100, klasifikacija grešaka (`DeviceNotRegistered` je mrtav token, 429 i 5xx se ponavljaju).
- `notifications/noop-push.provider.ts`: podrazumevani provider (`PUSH_PROVIDER=noop`), uvek `permanent_failure` sa tekstom `PUSH_NOT_CONFIGURED_ERROR`. To je tačno traženo ponašanje "iskren neuspeh".
- `notifications/expo-receipts.provider.ts`, `receipt-reconciliation.service.ts`, `workers/NotificationReceiptWorker.ts`: provera priznanica posle 15 min, prelaz u `delivered`.
- `config/index.ts` (redovi 38-62): `PUSH_PROVIDER` (`noop` ili `expo`), `EXPO_ACCESS_TOKEN` (opciono), `EXPO_PUSH_API_URL`, vremena za priznanice.
- `workers/NotificationWorker.ts` troši red `notification`. Testovi postoje (`NotificationWorker.test.ts`, `expo-push.provider.test.ts`, `push-receipt-handoff.test.ts` i drugi).

Owner Mobile, `apps/owner-mobile/`:

- `app.config.ts`: `expo-notifications` plugin sa ikonom, `scheme: 'pos-owner'`, `bundleIdentifier` i `package` su `rs.ugostiteljski.owner`, iOS `UIBackgroundModes: remote-notification`. `extra.eas.projectId` se ubacuje samo ako je zadat `EXPO_PUBLIC_EAS_PROJECT_ID`. Nema `googleServicesFile` za Android.
- `src/push/pushRegistration.ts` i `expoPushDeps.ts`: registracija posle prijave (`AuthContext.tsx` red 54), dozvola, Expo token, `POST /notifications/push-tokens`, brisanje pri odjavi. Bez `projectId` vraća `unavailable: EAS projectId nije podešen` i ne traži token. Android kanal `default` sa `MAX` važnošću. Testovi: `pushRegistration.test.ts`.
- `src/App.tsx` (red 29): `setNotificationHandler` prikazuje obaveštenja i u prvom planu.
- `src/components/DeepLinkHandler.tsx`: sluša dodir na obaveštenje i čita `content.data.url`, pa ide na ekran `alert`, `order`, `settings` itd.
- `eas.json`: profili `development`, `preview`, `production`. `submit.production` je prazan.
- `src/stores/PushStatusContext.tsx` i Podešavanja prikazuju status registracije samo za čitanje.

Dizajn dokumenti: `docs/superpowers/specs/2026-09-28-owner-mobile-phase-0-1-design.md` (P0.3 Push, tabela događaja), `docs/superpowers/plans/2026-09-28-owner-mobile-phase-0-1.md`, `docs/adr/ADR-0007-owner-mobile-stack.md` (odeljak Push), `docs/adr/ADR-0013-background-jobs.md`. Nisam našao poseban dokument o tihim satima ili o događaju nove porudžbine.

## 3. Šta fali [PROVERENO osim gde piše drugačije]

1. Nema proizvođača za novu porudžbinu. `OrderService.create` (`apps/cloud-api/src/modules/orders/order.service.ts`, red 124) i `sendItemsToKitchen` (red 540) ne zovu `NotificationsService`. `orders.module.ts` ne uvozi `NotificationsModule` (grep nije našao uvoz).
2. Nema pravila `order.created` u `DEFAULT_RULE_CATALOG`. Bez unosa u katalogu `ensureRule` vraća `undefined` i događaj se ne obrađuje.
3. Zatvaranje kase ne obaveštava kad je razlika nula (`varianceMinor === 0` izlazi iz `raiseCashDifferenceEvent`). Zatvaranje radne smene (`work_shift.closed`) je samo in_app i ide svim zaposlenima, ne vlasniku. Treba odlučiti šta je "smena (kasa)" (odeljak 9, pitanje 1).
4. Dodir na push ne otvara ekran. `DeepLinkHandler.tsx` čita `data.url`, a `notification-dispatch.service.ts` šalje `data` kao `{ eventType, severity, ...payload }` bez `url` polja (proveren red `data:` u `deliverOne`). Zato dodir samo otvara aplikaciju.
5. Nema tihih sati. Pretraga za "quiet/tihi" u `cloud-api`, `cloud-worker` i `owner-mobile` ne vraća ništa vezano za obaveštenja.
6. Nema ekrana za preferencije po tipu u Owner Mobile. Podešavanja imaju samo status. API za preferencije postoji (`POST /notification-preferences`), ali ga aplikacija ne zove [PRETPOSTAVKA: nisam pregledao sve ekrane, proveriti grep po `notification-preferences` u `apps/owner-mobile/src/api/notificationsApi.ts`].
7. Spoljna podešavanja ne postoje: nema Expo projekta, `google-services.json`, APNs ključa (odeljak 5). Staging/produkcija ne postavljaju `PUSH_PROVIDER=expo`; u `infrastructure` i `scripts` nisam našao ni `PUSH_PROVIDER` ni `EXPO_ACCESS_TOKEN` [PROVERENO samo pretragom tih foldera, `.github` i compose fajlove nisam čitao].
8. Redis mora biti uključen u cloud-api, inače je red `Noop` i svaki push završi kao `failed` (to je ispravno, ali treba znati).

## 4. Tok događaja

```
OrderService.sendItemsToKitchen (prva stavka)   PaymentService.closeCashSession
        |  posle commit-a, try/catch                |  posle commit-a, try/catch
        v                                           v
NotificationsService.raiseEvent(event + recipientEmployeeIds iz OwnerRecipientsService)
        v
NotificationRuleEngineService.evaluateEvent  (pravilo po tenantu, dedupKey, cooldown, conditions)
        v
NotificationDispatchService.dispatch  (preferencije po zaposlenom, red u notification_deliveries)
        v
BullMQ red "notification" (BullMqNotificationQueueProvider; bez Redisa Noop = failed)
        v
cloud-worker NotificationWorker -> PushDeliveryService -> ExpoPushProvider | NoopPushProvider (failed)
        v
Expo push servis -> FCM (Android) / APNs (iOS) -> telefon
        v
dodir -> DeepLinkHandler (data.url) -> ekran
        (posle 15 min: NotificationReceiptWorker -> delivered ili opoziv tokena)
```

Predlog za proizvođače (nova izmena, ništa od ovoga još ne postoji):

- Nova porudžbina: događaj `order.created`, pravilo `order.created` (kategorija `orders`, severity `info`, kanali `in_app`+`push`, cooldown 0), `dedupKey = order.created:<orderId>`, primaoci samo vlasnici. Okidač: PRVO slanje stavki u kuhinju (`sendItemsToKitchen`), jer tada porudžbina ima sadržaj i iznos. Okidač na `create` bi slao push za praznu porudžbinu sa iznosom 0 (u `create` je `totalMinor: 0`). Telo: broj porudžbine, sto, iznos, npr. `Porudžbina #42, sto 5: 1.840 RSD`. Mora da bude jednokratno po porudžbini (offline sinhronizacija ponavlja `order.sent_to_kitchen.offline`, kod to već pominje u komentaru reda 537), pa dedup po `orderId` ostaje presudan.
- Zatvaranje kase: novo pravilo `cash.session_closed` (kategorija `cash`, `info`, `in_app`+`push`), `dedupKey = cash.session_closed:<sessionId>`, pozvano iz `closeCashSession` pored postojećeg `raiseCashDifferenceEvent`. Telo sadrži promet i razliku (manjak/višak). Razlika različita od nule i dalje ide kao `cash.difference_above_limit`; za nju treba izbeći dvostruki push za isto zatvaranje (pogledati odeljak 6, tačka 4).
- Zatvaranje radne smene (`work_shift.closed`): ostaje in_app, osim ako vlasnik odluči drugačije.

## 5. Šta mora da uradi vlasnik van koda

1. Expo nalog i EAS projekat: `eas init` u `apps/owner-mobile`, uzeti `projectId`, postaviti `EXPO_PUBLIC_EAS_PROJECT_ID` u okruženje buildova (EAS secret ili `eas.json` env). Bez toga `registerPush` vraća `unavailable`.
2. Google/Firebase: napraviti Firebase projekat, dodati Android aplikaciju `rs.ugostiteljski.owner`, preuzeti `google-services.json`, otpremiti FCM V1 service account ključ u Expo (`eas credentials`). Bez FCM akreditiva Expo odbija Android poruke (tiket `InvalidCredentials`, kod to tretira kao `permanent_failure`). `google-services.json` se NE komituje u repo (osetljiv); u `app.config.ts` ide putanja iz EAS file secret-a.
3. Apple: Apple Developer nalog (99 USD godišnje), App ID za `rs.ugostiteljski.owner` sa uključenim Push Notifications, APNs ključ (.p8) koji EAS generiše ili preuzima kroz `eas credentials`. Za TestFlight i App Store treba i App Store Connect zapis.
4. Google Play Console nalog (25 USD jednokratno) za distribuciju Android bundle-a. Za interno testiranje dovoljan je `preview` APK.
5. Domen: Expo push ne traži domen. Domen `api.ugostiteljskipos.com` koji `eas.json` već navodi mora da radi sa važećim TLS-om da bi telefon pozvao `POST /notifications/push-tokens` (memorija projekta kaže da plan 2 uređaja čeka domen [PRETPOSTAVKA da isti domen važi i ovde]).
6. Okruženje servera: u cloud-worker postaviti `PUSH_PROVIDER=expo`, a `EXPO_ACCESS_TOKEN` samo ako se u Expo projektu uključi "enhanced push security" (preporuka: uključiti, token napraviti u Expo nalogu). Cloud-api mora imati Redis (`REDIS_URL`). Vlasnik radi to na NAS stagingu; stavke treba upisati u `.env` unutar stack-a, ne u repo.
7. Fizički telefon za test. Push ne radi u emulatoru (`Constants.isDevice` mora biti tačno, vidi `pushRegistration.ts`), a Expo Go ne podržava push na Androidu od SDK 53, što ovde nije bitno jer je SDK 51, ali development build ili preview APK je pouzdan put [PRETPOSTAVKA za verziju SDK ponašanja].

## 6. Preferencije i tihi sati

Šta već radi: uključi/isključi po tipu događaja i kanalu preko `notification_preferences` (`eventType` ili `*`, `enabled`, `minSeverity`), proverava se u `isChannelAllowed` (`notification-dispatch.service.ts`). Zaključana pravila (fiskalizacija) se ne mogu ugasiti.

Šta dodati:

1. Ekran "Obaveštenja" u Podešavanjima Owner Mobile: prekidač za Nova porudžbina, Zatvorena kasa, Razlika u kasi, Zahtev gosta, Dnevni promet. Zove postojeći `POST /notification-preferences` sa `channel: 'push'`. Nema novog API-ja i nema migracije. Sistemski zaključani tipovi se prikazuju kao uvek uključeni.
2. Tihi sati: nova tabela ili kolone po zaposlenom (npr. `quiet_hours_start`, `quiet_hours_end`, vremenska zona iz `locations.timezone` ili iz telefona). Potrebna je migracija (`/create-migration`). Ponašanje: u tihim satima push se NE šalje, a `in_app` red ostaje, tako da vlasnik ujutru vidi sve u listi. Zaključana i `critical` obaveštenja prolaze kroz tihe sate. Odluka o telu: red u `notification_deliveries` dobija status `failed` sa porukom `quiet hours`? Ne. To bi bilo lažno kao neuspeh. Predlog: novi jasan razlog u koloni `error` je pogrešan, bolje je ne upisivati push red uopšte i upisati samo in_app (kao što `deliverWebhook` ne upisuje red kad nema endpointa). Odluku uskladiti sa revizorom `fake-success-auditor`.
3. Grupisanje: za nalet porudžbina (restoran sa 60 porudžbina na sat) pojedinačan push je buka. Predlog za prvi korak: preferencija `minSeverity` plus opcija "samo iznad iznosa X" kroz `notification_rules.conditions` (mehanizam već postoji, vidi komentar u `payment.service.ts` oko reda 586). Sažeti push na svakih N minuta je drugi korak i nije u procenu osnovnog posla.

## 7. Bezbednost i tenant izolacija

- Svaki upit u dispatch-u i tokenima već sadrži `tenantId` (proverio u `deliverOne`, `registerPushToken`, `revokePushToken`, `listPushTokens`, `OwnerRecipientsService.resolve`). Novi proizvođači MORAJU da prosleđuju `tenantId` iz porudžbine/kase, nikad iz tela zahteva.
- Primaoci se računaju na serveru iz `OwnerRecipientsService`, ne primaju se od klijenta. Prazna lista znači izlazak bez slanja (kao `guest-requests.service.ts`), jer bi prazna lista inače značila "svi zaposleni".
- Telo obaveštenja prolazi kroz Expo/Google/Apple servere. Zato u telo i `data` ne ide ništa osetljivo: bez imena gostiju, bez kartica, bez PIN-ova. Iznos i broj stola su prihvatljivi, ali o tome odlučuje vlasnik (pitanje 3 u odeljku 9).
- `data` ne sme da sadrži tuđi `tenantId` kao izvor istine za navigaciju; ekran koji se otvara dodirom mora ponovo da traži podatke sa API-ja pod trenutnom prijavom. Deep link (`url`) sadrži samo ruter i `id`.
- Token zaposlenog A na zajedničkom telefonu: `registerPushToken` pri `onConflictDoUpdate` prebacuje token na zaposlenog koji se poslednji prijavio i vraća `revokedAt: null`, što je ispravno. Odjava briše token (`unregisterPush`). Proveriti test da odjava stvarno opoziva na serveru.
- Jedan proizvođač ne sme da obori transakciju: ostaje obrazac posle commit-a plus try/catch (tako rade `payment.service.ts` i `shift.service.ts`).
- Pre svakog pusha koji dira `apps/cloud-api`: `ecc:security-review` i `ecc:code-review` (pravilo projekta), plus agent `tenant-isolation-reviewer`.
- Tajne (`EXPO_ACCESS_TOKEN`, FCM ključ, APNs .p8) ne idu u repo. `gitleaks` je instaliran, pustiti pre push-a.

## 8. Ponašanje kad provider nije podešen

Zadržati postojeće ponašanje i ne dodavati ništa novo:

- `PUSH_PROVIDER=noop` (podrazumevano): `NoopPushProvider` daje `permanent_failure`, `PushDeliveryService` upisuje `notification_deliveries.status='failed'` i `error = PUSH_NOT_CONFIGURED_ERROR`, a job završava kao neuspešan bez ponavljanja. In_app kanal za isti događaj ostaje `delivered`, pa vlasnik i dalje vidi događaj u listi.
- Nema Redisa: `NoopNotificationQueueProvider` daje `failed` na nivou cloud-api reda.
- Nema `projectId` u aplikaciji: `registerPush` vraća `unavailable`, token se ne šalje, Podešavanja to pišu na srpskom. Posledica: `push_tokens` je prazan, dispatch upisuje `failed: No active push token registered`.
- Novi proizvođači ne smeju da skrate ovu putanju (npr. da preskoče upis `failed` reda "da bude tiše"). Test mora da dokaže da `order.created` bez provajdera ostavlja `failed` red sa tačnim razlogom.
- Tihi sati su jedini slučaj gde se push red ne upisuje, i to treba eksplicitno dokumentovati i testirati (odeljak 6).
- Provera zdravlja: `apps/cloud-worker/src/health/index.ts` već pominje push konfiguraciju; dodati u izveštaj samo ako ne prikazuje `PUSH_PROVIDER` [PRETPOSTAVKA, nisam pročitao kako izgleda].

## 9. Otvorena pitanja za vlasnika

1. Šta je "zatvaranje smene (kasa)": zatvaranje kase (`closeCashSession`, uvek, ne samo pri razlici) ili zaposlenin odlazak (`clockOut`, `work_shift.closed`)? Plan podrazumeva kasu, a radnu smenu ostavlja kao in_app.
2. Nova porudžbina: jedan push po porudžbini pri prvom slanju u kuhinju (preporuka), ili pri otvaranju stola, ili pri plaćanju?
3. Sme li iznos porudžbine da stoji u telu obaveštenja (prolazi kroz Expo/Google/Apple)?
4. Koji paket: modul `notifications` je Starter i više. Free korisnici dobijaju `not_entitled`.
5. Vlasnik sa više lokacija: jedan push za sve ili filter po lokaciji (`notification_preferences.locationScope` postoji u šemi, ali ga dispatch ne čita [PROVERENO u `isChannelAllowed`: ne čita])?

## 10. Testovi

Svaki test mora da pada kad se proizvođač ukloni (pravilo `tdd-extras`: bez praznog ulaza, bez očekivanja izvedenog iz predmeta testa).

- `order.service` spec: `sendItemsToKitchen` prvi put zove `raiseEvent` jednom sa `tenantId` porudžbine i `recipientEmployeeIds` samo vlasnika; drugi poziv (ponavljanje offline događaja) ne šalje drugi push; pad `raiseEvent` ne obara slanje u kuhinju; prazna lista vlasnika znači nema poziva.
- `payment.service.spec`: `closeCashSession` sa razlikom nula ipak diže `cash.session_closed`; sa razlikom ne dobija dva push-a; pad notifikacija ne obara zatvaranje.
- Rule engine: `ensureRule` pravi `order.created` i `cash.session_closed` iz kataloga sa `channels` `['in_app','push']`.
- Tenant izolacija: događaj tenanta A nikad ne upisuje `notification_deliveries` ni ne čita `push_tokens` tenanta B; e2e u `notifications.e2e-spec.ts` stilu sa dva tenanta.
- Dispatch: bez tokena `failed` sa tekstom, sa Noop worker-om `failed` sa `PUSH_NOT_CONFIGURED_ERROR` (već pokriveno za drugi tip; dodati za novi događaj).
- Dispatch dodaje `data.url` (npr. `pos-owner://order/<id>`) i test proverava tačan oblik.
- Preferencije: isključen `order.created` push za zaposlenog A ne šalje njemu, a šalje zaposlenom B.
- Tihi sati: unutar prozora nema push reda, ima in_app; van prozora ima; prelazak preko ponoći; zaključano/critical prolazi; vremenska zona.
- Owner Mobile: `DeepLinkHandler` dodir sa `data.url` otvara pravi ekran (hladan start preko `getLastNotificationResponseAsync` takođe, vidi odeljak 11, korak 5); ekran preferencija zove `POST /notification-preferences` sa tačnim telom (`notificationsApi.test.ts` obrazac).
- Ručni test na pravom telefonu protiv stagingа (pravilo projekta: provere "radi" se rade na NAS stagingu): jedna porudžbina, jedno zatvaranje kase, status u `notification_deliveries` ide `queued, sent, delivered`.

## 11. Redosled PR-ova i procena (sati)

Procena je za jednog programera uz postojeći obrazac; ne uključuje čekanje na naloge (Apple verifikacija može trajati dane).

| PR                                | Sadržaj                                                                                                                         | Procena                                           |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| 0. Van koda (vlasnik)             | Expo/EAS, Firebase/FCM, Apple/APNs, `PUSH_PROVIDER=expo` na stagingu, telefon                                                   | 2-4 h vlasnikovog rada, 1-5 dana čekanja na Apple |
| 1. Backend: `order.created`       | Katalog, proizvođač u `order.service.ts` (+ uvoz `NotificationsModule`), `url` u `data`, testovi                                | 6-8 h                                             |
| 2. Backend: `cash.session_closed` | Katalog, proizvođač u `closeCashSession`, izbegavanje duplog pusha uz razliku, testovi                                          | 3-4 h                                             |
| 3. Mobilni: dodir otvara ekran    | `DeepLinkHandler` hladan start, rute za `order` i `cash`, testovi                                                               | 3-4 h                                             |
| 4. Preferencije u aplikaciji      | Ekran u Podešavanjima, `notificationsApi.ts`, testovi                                                                           | 5-7 h                                             |
| 5. Tihi sati                      | Migracija, dispatch, API, ekran, testovi (najveća izmena, uključuje `/create-migration`)                                        | 8-12 h                                            |
| 6. Build i test na uređaju        | `eas build` preview, `google-services.json` kroz EAS secret u `app.config.ts`, provera na staging-u, snimak ekrana za izveštaj  | 4-6 h                                             |
| 7. Pregledi                       | `ecc:security-review`, `ecc:code-review`, `tenant-isolation-reviewer`, `fake-success-auditor`, `test-vacuity-auditor`, ispravke | 4-6 h                                             |
| Ukupno kod i test                 | PR 1-7                                                                                                                          | oko 33-47 h                                       |

Preporučen redosled isporuke: PR 1 i 2 zajedno čine funkcionalnu vrednost (vlasnik dobija obe vrste obaveštenja), PR 3 ih čini upotrebljivim, PR 4 i 5 su podešavanja koja se mogu uvesti posle prve probe. Minimalni put do prvog pravog pusha: PR 0 + PR 1 + PR 2 + PR 3 + PR 6 (oko 20-26 h koda).

Nije u proceni: sažimanje naleta porudžbina u jedan push, filter po lokaciji (`locationScope`), iOS App Store prijava, localizacija na EN/DE.

## 12. Šta nisam proverio

- Nisam pokretao testove ni build, nisam čitao ceo `order.service.ts` (samo `create`, zaglavlje `sendItemsToKitchen`, `closeOrder`), pa tačno mesto okidača u `sendItemsToKitchen` treba odrediti pri radu.
- Nisam čitao `.github` workflow-e, docker compose fajlove ni `docs/architecture/deployment-topology.md`, pa ne znam da li staging već ima `PUSH_PROVIDER` ili Redis.
- Nisam pregledao sve ekrane Owner Mobile (stavka 6 u odeljku 3 i `notificationsApi.ts`).
- Verzije Expo SDK ponašanja za push (SDK 51 u `package.json`) nisam potvrdio u dokumentaciji.

## 13. Dopuna 2026-12-20: storno iznad praga i prodaja ispod očekivanja

Dopuna odeljaka 4 i 9 po zahtevu vlasnika. Samo plan, bez koda. Tihi sati iz odeljka 6 važe i za oba nova događaja.

### 13.1 Storno iznad praga

Vlasnik dobija push kad se uplata stornira na iznos iznad praga koji sam zadaje. Primer: `Storno 3.200 RSD, sto 7`. Ime konobara u telu je lični podatak koji prolazi kroz Expo, Google i Apple, pa ide pod isto pitanje kao iznos (odeljak 9, pitanje 3); bez odobrenja ide samo iznos i sto.

- Okidač [PROVERENO samo čitanjem]: `PaymentService.voidPayment` (`apps/cloud-api/src/modules/payments/payment.service.ts`, oko reda 1330) i otkazivanje porudžbine u `order.service.ts`. Offline sinhronizacija zove isti put (`order.payment_voided.offline`), pa dedup po `paymentId` sprečava dupli push kad se događaj ponovi.
- Pravilo: novi unos `payment.voided` u `DEFAULT_RULE_CATALOG` (kategorija `cash`, severity `warning`, kanali `in_app` i `push`, cooldown 0).
- Prag ne ide u kod. Rule engine već ima `conditions` (`RuleCondition`: `field`, `op`, `value`, operator `gte`). Događaj nosi `amountMinor`, pravilo `{ field: 'amountMinor', op: 'gte', value: prag }`, a vlasnik prag menja preko postojećeg `PATCH /notification-rules/:ruleId`. Nema migracije.
- Dok vlasnik ne zada prag, pravilo je isključeno, ne šalje svaki storno.
- Primaoci su samo vlasnici (`OwnerRecipientsService`), tenant iz uplate, nikad iz tela zahteva.
- Sažetak dana (`Danas 5 storna, ukupno 14.600 RSD`) ide u postojeći `sales.daily_summary`, ne u novi push.
- Testovi: ispod praga nema reda, na pragu ima, dupli događaj daje jedan push, pad notifikacije ne obara storno, tenant A ne vidi tenant B.
- Procena: 4-6 h.

### 13.2 Prodaja ispod očekivanja

Vlasnik dobija push kad je promet lokacije ispod očekivanog za isto doba dana. Primer: `Centar: do 14 h 18.400 RSD, očekivano oko 31.000 RSD`. Za ovo ne postoji nikakav temelj, pa je skuplje od storna.

- Postoji samo `sales.daily_summary` jednom dnevno u 23 h po lokaciji. Nema događaja u toku dana ni pojma "očekivano".
- Treba: (a) očekivani promet iste lokacije za isti deo dana i isti dan u nedelji, prosek poslednjih 4 do 8 nedelja iz postojeće analitike; (b) posao u `cloud-worker` koji u zadatim satima poredi dan do sada sa očekivanim; (c) pravilo `sales.below_expected` sa pragom u procentima (`percentOfExpected`, operator `lte`); (d) dedup po lokaciji, danu i satu da ne šalje na svakih 15 minuta.
- Bez najmanje 4 uporediva dana lokacija ne šalje ništa, a ne procenjuje iz ničeg. Praznici i sezonske promene daju lažne uzbune, pa prva verzija važi samo za radne dane sa dovoljno istorije.
- Poredi se isti deo dana sa istim delom dana. Poznat dug je da `percentChange` u `owner.service.ts` poredi delimičan dan sa celim prethodnim danom, i tu grešku ne smemo da ponovimo.
- Informativan događaj: u tihim satima nema pusha, in_app ostaje.
- Procena: 10-14 h. Ide tek posle PR 1 do 3 iz odeljka 11.

### 13.3 Pitanja vlasniku

1. Od kog iznosa u RSD želiš obaveštenje o stornu, jedan prag za sve lokale ili po lokaciji?
2. Sme li u telo storna broj stola i ime konobara?
3. Pri kom padu prodaje (npr. ispod 70% očekivanog) i u koje sate da proveravamo?
4. Je li dovoljan jedan push dnevno oko 15 h ili želiš više provera?

### 13.4 Uticaj na redosled

Storno ulazi kao PR 2b posle `cash.session_closed` (4-6 h), a prodaja ispod očekivanja kao PR 8 posle prve probe (10-14 h). Ukupno kod i test: oko 47-67 h. Minimalni put do prvog pravog pusha ostaje 20-26 h jer nijedna dopuna ne ulazi u njega.
