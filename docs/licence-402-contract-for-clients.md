# Licenca: ugovor za klijente (kasa, kuhinja, vlasnik)

Važi od 2026-12-22. Odluka vlasnika: samo pravi istek licence sme da omogući pregled posle isteka
(to radi odvojeni PR). Suspendovana, opozvana i otkazana licenca zaključavaju sve.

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
