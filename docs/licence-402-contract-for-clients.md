# Licenca: ugovor za klijente (kasa, kuhinja, vlasnik)

Važi od 2026-12-22. Odluka vlasnika: samo pravi istek licence sme da omogući pregled posle isteka
(to radi odvojeni PR). Suspendovana, opozvana i otkazana licenca zaključavaju sve.

## 402 telo za zaključanu rutu

```json
{ "statusCode": 402, "message": "...", "code": "<code>", "reason": "<reason>" }
```

| Situacija                           | `code`                 | `reason`                               |
| ----------------------------------- | ---------------------- | -------------------------------------- |
| Pravi istek (period i grace prošli) | `subscription_expired` | `expired`                              |
| Suspendovano, opozvano, otkazano    | `licence_blocked`      | `suspended`, `revoked` ili `cancelled` |
| Nikad licencirano ili nema reda     | `no_entitlement`       | nema polja                             |

Nepoznat status roditelja i aktivna licenca bez `graceUntil` tretiraju se kao blokada
(`licence_blocked`, `reason: suspended`): ne znamo da je istekla, pa ne obećavamo pregled.
Klijent koji ne poznaje `code` tretira ga kao blokadu, bez obećanja da pregled radi.

## GET /licence/status

Radi uvek, i pod zaključavanjem. `state` ostaje jedan od `VALID`, `GRACE`, `EXPIRED`, `NONE`
(suspendovano je i dalje `EXPIRED`). Novo polje `reason` je `expired`, `suspended`, `revoked`,
`cancelled` ili `null` (za `VALID`, `GRACE` i `NONE`). `currentPeriodEnd` i `graceUntil` su
popunjeni samo za pravi istek, a za blokadu su `null`.
