# Owner-mobile: licence endpoint

owner-mobile and admin-web (PR #208) use the same contract. The endpoint is NOT in cloud-api yet
(checked on master 56a7fb36 and later: no `licence/status` route), so the owner-mobile screen is
behind `EXPO_PUBLIC_FEATURE_LICENSE=true` and defaults to off.

`GET /api/v1/licence/status`

- Tenant comes from the session. No tenant id in path, query or body.
- Must keep answering when the licence is EXPIRED or hard-locked (no 402/403 from the licence
  guard on this route). The apps show it exactly then.
- Response:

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

- `limits` keys are free-form. `null` is unlimited, an absent key is unknown.
- `usage` is optional per key. A bar or "3 od 5" appears only where `usage` has a same-named field.
- `modules` are keys only. owner-mobile shows the key as sent, including keys it does not know.
- Cache-Control: no-store.

If the call fails, owner-mobile shows "Podaci o licenci nisu dostupni." and no numbers.
