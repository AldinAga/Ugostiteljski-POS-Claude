# Licenca: ugovor za klijente (kasa, kuhinja, vlasnik)

Važi od 2026-12-22. Odluke vlasnika:

- Samo pravi istek licence (`reason: expired`) sme da omogući pregled i završetak posle isteka.
- Suspendovana, opozvana i otkazana licenca (`licence_blocked`) zaključavaju sve, osim što kasa i
  dalje sme da vidi, naplati i zatvori već otvoren račun (spisak ruta niže). Nove narudžbe, nove
  stavke i cela kuhinja ostaju zaključani.
- `no_entitlement` (nikad licencirano, nema reda, ili roditeljski `none`) zaključava sve, bez
  izuzetka za kasu.

Spisak ruta ispod je izvučen iz koda (`@AllowBlockedLicence()` i `@AllowLapsedLicence()`), a
proverava ga test `licence-route-matrix.spec.ts`. Ruta koja nije na spisku je zaključana.

## Šta radi pod kojom licencom

| Licenca                                        | Kasa                                           | Kuhinja i ostalo                    |
| ---------------------------------------------- | ---------------------------------------------- | ----------------------------------- |
| `VALID`, `GRACE`                               | sve                                            | sve                                 |
| Pravi istek (`expired`)                        | spisak kase, plus spisak isteka                | spisak isteka (pregled i završetak) |
| `suspended`, `revoked`, `cancelled`, `unknown` | samo spisak kase (otvoren račun)               | zaključano                          |
| `none` ili nema reda                           | zaključano                                     | zaključano                          |
| uvek, u svakom stanju                          | `GET /licence/status`, `GET /auth/me`, prijava | `POST /sync/events` (sam proverava) |

### Spisak kase (blokirana licenca: vidi, naplati, zatvori otvoren račun)

Čitanje: `GET /locations`, `GET /locations/:id`, `GET /areas`, `GET /areas/:id`, `GET /tables`,
`GET /tables/:id`, `GET /catalog/categories`, `GET /catalog/modifier-groups`,
`GET /catalog/products`, `GET /catalog/products/:id`, `GET /catalog/tax-profiles`,
`GET /orders`, `GET /orders/:id`, `GET /orders/:id/item-balances`, `GET /payments`,
`GET /payments/:id`, `GET /payments/methods`, `GET /payments/cash-sessions`,
`GET /payments/cash-sessions/:id/movements`, `GET /payments/cash-sessions/:id/summary`.

Završetak: `POST /payments` (naplata), `POST /orders/:id/close` (zatvaranje računa),
`POST /payments/cash-sessions` (otvaranje smene kase), `POST /payments/cash-sessions/:id/close`,
`POST /payments/cash-sessions/:id/reconcile`.

Naplata i zatvaranje rade samo nad računom koji je već otvoren: slanje stavki u kuhinju, nove
stavke i nove narudžbe nisu na spisku.

### Spisak isteka (samo pravi istek, uz spisak kase)

`GET /kds/board`, `GET /kds/expo`, `GET /kds/items`, `GET /kds/stations`,
`PATCH /kds/items/:itemId/bump`, `PATCH /orders/:id/status`, `GET /guest/orders/:id/status`,
`GET /guest/requests`, `POST /auth/ws-ticket`.

## 402 telo za zaključanu rutu

```json
{ "statusCode": 402, "message": "...", "code": "<code>", "reason": "<reason>" }
```

Telo prolazi kroz globalni `ErrorFilter`, koji prosleđuje `reason` samo ako je jedna od vrednosti
ispod. Pored toga telo nosi uobičajena polja (`error`, `correlationId`, `timestamp`, `path`).

| Situacija                             | `code`                 | `reason`                                         |
| ------------------------------------- | ---------------------- | ------------------------------------------------ |
| Pravi istek (period i grace prošli)   | `subscription_expired` | `expired`                                        |
| Suspendovano, opozvano, otkazano      | `licence_blocked`      | `suspended`, `revoked` ili `cancelled`           |
| (isto, ali ruta sa spiska kase)       | nema 402               | kasa prolazi, vidi „Spisak kase“ niže            |
| Nepoznat status ili nema `graceUntil` | `licence_blocked`      | `unknown` (zaključano kao blokada, bez pregleda) |
| Nikad licencirano ili nema reda       | `no_entitlement`       | nema polja                                       |

Central Admin otkazanu pretplatu šalje kao `status: none` (bez `subscriptionStatus`), što je
`no_entitlement`: zaključava sve, bez pregleda. `expired` i `suspended` stižu bez
`subscriptionStatus`; `revoked` ne postoji među statusima pretplate. Grane `cancelled` i `revoked`
(iz `subscription_status` uz `expired`, ili uz `active`) su odbrambene, za slučaj da roditelj
jednom pošalje te vrednosti. `reason: expired` se vraća samo za `subscription_status` koji je
prazan, `trial`, `active` ili `past_due`. Klijent koji ne poznaje
`code` ili `reason` tretira ga kao blokadu, bez obećanja da pregled radi. Klijenti ne granaju po
tekstu `message`.

## GET /licence/status

Radi uvek, i pod zaključavanjem. `state` ostaje jedan od `VALID`, `GRACE`, `EXPIRED`, `NONE`
(suspendovano je i dalje `EXPIRED`). Novo polje `reason` je `expired`, `suspended`, `revoked`,
`cancelled`, `unknown` ili `null` (za `VALID`, `GRACE` i `NONE`). `currentPeriodEnd` i `graceUntil`
su popunjeni samo za pravi istek, a za blokadu su `null`.

## expiry_mode i probni period (odluka 28.12.)

- cloud-api ne čita `expiry_mode` (ni `hard_lock`) iz odgovora Centralnog Admina: posle pravog isteka čitanje i završetak postojećeg rade uvek, a šta kasa sme da radi odlučuje gateway. Ako se to ikad promeni, to je svesna izmena i testovi u `licence-state.service.spec.ts` i `parent-link.client.spec.ts` to javljaju.
- Probna pretplata (`trial`, `trialing`) je obična licenca u svom roku: VALID u plaćenom periodu, GRACE do `graceUntil`, posle toga pravi istek (čitanje i završetak rade). Pokriveno testovima u `licence-state.service.spec.ts` i `licence-route-matrix.spec.ts`.
