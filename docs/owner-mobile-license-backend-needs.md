# Owner-mobile: licence endpoint needed from the backend

The owner-mobile "Licenca i pretplata" screen is read-only and needs one endpoint that
cloud-api does not have today.

## What exists, and why it is not enough

- `GET /auth/me` returns the employee, permissions and `tenant.isDemo`. No licence data.
- `GET /modules` (`TenantModuleController`) returns the effective state of every module, but it has
  no expiry date and no limits, and it needs `tenancy.modules.manage`, a settings permission.
- The licence itself lives in `tenant_licence_state` (`LicenceStateService`, `request.licence`:
  state, modules, limits; `currentPeriodEnd`, `graceUntil` on the row). Nothing returns it to a client.

## Contract requested

`GET /api/v1/licence/summary`

- Tenant comes from the session (`request.tenantId`). No tenant id in path, query or body.
- Permission: a read key for the owner (suggest a new `tenancy.licence.view`; the route must be
  listed in `require-permission-coverage.spec.ts`). It must still answer when the licence is
  EXPIRED, so it needs the same licence-guard exemption the login and `/auth/me` routes have.
- Response, no money fields:

```json
{
  "state": "VALID | GRACE | EXPIRED | NONE",
  "periodEnd": "2026-12-31T23:59:59.000Z",
  "modules": [{ "key": "orders", "name": "Narudžbine" }],
  "limits": [{ "key": "locations", "label": "Lokacije", "limit": 3, "used": 2 }]
}
```

- `periodEnd` is `currentPeriodEnd` as ISO-8601 UTC, or `null` if unknown.
- `limit: null` means unlimited. `used: null` means not counted.
- Not expired means the licence still shows its modules; for `EXPIRED` and `NONE` return empty
  `modules` and `limits`, as `resolveLicence` already does.
- `Cache-Control: no-store`.

## Client side

`apps/owner-mobile/src/api/licenseApi.ts` calls this path. The screen is registered and linked from
the profile only when `EXPO_PUBLIC_FEATURE_LICENSE=true`. If the call fails it shows
"Podaci o licenci nisu dostupni." and no numbers.
