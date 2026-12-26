# Owner-mobile: licence endpoint

owner-mobile and admin-web use the same contract. The route exists in cloud-api (PR #231,
`apps/cloud-api/src/modules/licence/licence-status.controller.ts`, `@SkipLicence()`), so the owner-mobile
screen only waits for the flag `EXPO_PUBLIC_FEATURE_LICENSE=true` (default off).

`GET /api/v1/licence/status`

- Tenant comes from the verified session token. No tenant id in path, query or body.
- Answers while the licence is EXPIRED or hard-locked (no 402 from the licence guard). Any signed-in
  employee of the tenant may read it.
- Response (`LicenceStatusService.getStatus`):

```json
{
  "state": "VALID | GRACE | EXPIRED | NONE",
  "currentPeriodEnd": "2026-12-31T23:59:59.000Z",
  "graceUntil": "2027-01-07T23:59:59.000Z",
  "modules": ["orders", "kds"],
  "limits": { "locations": 3, "devices": null, "users": 10 },
  "usage": { "locations": 2, "devices": 4, "users": 6 }
}
```

- There is no separate suspended state. The route returns EXPIRED for every stored status except
  an active one (a suspended licence included), and NONE when there is no row or the parent says
  none. owner-mobile therefore shows EXPIRED as the neutral "Licenca nije aktivna" (it cannot tell
  expired from suspended); a state it does not know is
  shown as "Stanje licence trenutno nije poznato", never as active.
- Backend need: add a reason field to the response (for example `reason: expired | suspended | none`) so
  the app can say which one it is. Chat 9 works on `licence_blocked` in #302/#321; until a reason exists
  the app does not claim "istekla" for EXPIRED. It says "istekla" only for a GRACE whose `graceUntil`
  has passed.
- EXPIRED and NONE carry empty `modules` and `limits`; the screen hides the limits section for them.
- `currentPeriodEnd` and `graceUntil` are ISO strings or null. `usage` always has `locations`,
  `devices` and `users`; limits keys are free-form, `null` is unlimited.
- `modules` are keys only. owner-mobile shows the key as sent.

While a licence lock (402) is active, the app asks this route once when it returns to the
foreground and every 10 minutes, and lifts the banner on a VALID or GRACE answer. It does not poll
when no lock is active. The poll does not depend on the licence-screen flag `EXPO_PUBLIC_FEATURE_LICENSE`: it runs only while a lock is active, flag on or off. Only the licence screen stays behind the flag.

If the call fails or the body is empty, owner-mobile shows "Podaci o licenci nisu dostupni." and no
numbers, and caches nothing.

## Known limit: the status poll runs only with the flag on

The poll above is mounted by `useLicenceStatusPoll(config.features.license)` in `MainNavigator`. With
`EXPO_PUBLIC_FEATURE_LICENSE` off (the production default today) nothing polls. After a 402 the lock
banner is lifted only by a 2xx mutation or by opening the licence screen, which is hidden when the
flag is off. So an owner who has renewed sees the banner until a write succeeds or the app restarts.

Proposal for a separate PR, not part of this one: run a light `GET /licence/status` poll outside the
flag, but only while a lock is active (`getLicenceLock() !== null`): once on return to the foreground
and every 10 minutes, lifting the banner on VALID or GRACE as today. With no lock there is no
request, so flag-off installs make no extra traffic. The change is to pass `true` to
`useLicenceStatusPoll`, or drop its `enabled` argument; `startLicenceStatusPoll` already skips
polling when no lock is active. Needs its own test that the poll starts with the flag off.
