# Device Registry — Pairing / Registration / Revoke — Design

**Date:** 2026-08-17
**Status:** Approved for implementation (minimal viable increment)
**Relates to:** `UGOSTITELJSKI_POS_PHASE_1_PLATFORM_FOUNDATION.md` §34 (Device Registry field
list, device types); `UGOSTITELJSKI_POS_PHASE_0_TECHNICAL_BOOTSTRAP_ARCHITECTURE.md` §30
(Human/Device/Service identity separation), §32 (device identity), §33 (pairing flow), §34
(gateway↔cloud auth — per-device credential, rotation, revoke — explicitly deferred, see below)

## 1. Context

Prior investigation this session confirmed Device Registry is completely absent from
`apps/cloud-api`: no `devices` table, no device module. The only traces are an unused
`'device'` value in `actorTypeEnum` and an unused `devices` count in seed data. Meanwhile
`apps/cloud-api` recently gained real human/employee JWT auth
(`modules/auth/auth-token.service.ts`, `common/guards/jwt-auth.guard.ts`,
`common/guards/permissions.decorator.ts` + `permission.guard.ts`). Device identity is a
**separate identity class** from human identity (Phase 0 §30) and must not be conflated with
employee JWTs, but this round deliberately reuses the same _infrastructure patterns_
(`@RequirePermission`, `@SkipAuth`, Argon2/SHA-256 hashing conventions, Drizzle schema/module
shape) rather than inventing new ones.

## 2. Scope for this round

Implemented now:

1. `devices` table — persistent device identity records.
2. `device_pairing_codes` table — short-lived, single-use pairing codes.
3. Three endpoints:
   - `POST /devices/pairing-codes` (admin, `settings.manage`) — generate a one-time code.
   - `POST /devices/pairing-codes/redeem` (`@SkipAuth()`) — redeem a code, create the device,
     issue a device credential.
   - `POST /devices/:id/revoke` (admin, `settings.manage`) — revoke a device.
   - (bonus, trivial, same pattern as `LocationController`) `GET /devices` and
     `GET /devices/:id` for admin listing/lookup — not in the original 3 but needed for any
     admin UI to show device status and cost nothing extra to add.

Explicitly deferred (not built this round):

- **Device-to-device JWT auth for ongoing API calls** — i.e. a `DeviceAuthGuard` analogous to
  `JwtAuthGuard` that verifies the credential issued at redeem time on every subsequent
  request from a Site Gateway/POS/KDS. The credential is issued and stored (hashed) now, but
  nothing currently _verifies_ it on a protected route. This is explicitly called out in
  Phase 0 §34 as its own concern ("Gateway ↔ Cloud auth": per-device credential, rotation,
  revoke, possibly mTLS) and is a bigger, separate piece.
- Heartbeat / `last_seen_at` updates from a running device, fleet health dashboards.
- `capabilities` field and capability negotiation (Phase 1 §34 lists `capabilities` in the
  example shape; omitted here — nothing consumes it yet, and adding an untyped jsonb column
  with no reader is exactly the kind of unused-field debt this investigation was started to
  clean up).
- Certificate-based / mTLS device auth (Phase 0 §34 "Razmotriti mTLS").
- Credential rotation endpoint (revoke-and-reissue exists implicitly via revoke-then-repair,
  but no dedicated rotate flow).
- `last_ip` capture (listed in the Phase 1 §34 example; deferred with capabilities — no
  request path populates it yet).

If/when the device-to-device auth guard is built, it will consume the `credentialHash` +
`status` columns added now without a schema change.

## 3. Schema

Two new tables, matching existing `schema/index.ts` conventions exactly (uuid PK w/
`defaultRandom()`, `tenantId` FK cascade, `timestamp('...', { withTimezone: true })`,
`index`/`uniqueIndex` naming `<table>_<cols>_idx`).

```ts
export const deviceTypeEnum = pgEnum('device_type', [
  'pos',
  'kds',
  'site_gateway',
  'backoffice_terminal',
  'print_agent',
  'owner_mobile',
]);
export const deviceStatusEnum = pgEnum('device_status', ['active', 'revoked']);

export const devices = pgTable(
  'devices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id').references(() => locations.id, { onDelete: 'set null' }),
    deviceType: deviceTypeEnum('device_type').notNull(),
    name: varchar('name', { length: 150 }).notNull(),
    platform: varchar('platform', { length: 100 }),
    appVersion: varchar('app_version', { length: 50 }),
    stationId: varchar('station_id', { length: 100 }),
    credentialHash: varchar('credential_hash', { length: 128 }).notNull(),
    status: deviceStatusEnum('status').notNull().default('active'),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    registeredAt: timestamp('registered_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index('devices_tenant_idx').on(table.tenantId),
    locationIdx: index('devices_location_idx').on(table.locationId),
    statusIdx: index('devices_status_idx').on(table.tenantId, table.status),
  })
);

export const devicePairingCodes = pgTable(
  'device_pairing_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id').references(() => locations.id, { onDelete: 'set null' }),
    deviceType: deviceTypeEnum('device_type').notNull(),
    codeHash: varchar('code_hash', { length: 64 }).notNull(),
    createdByEmployeeId: uuid('created_by_employee_id').references(() => employees.id, {
      onDelete: 'set null',
    }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true }),
    redeemedDeviceId: uuid('redeemed_device_id').references(() => devices.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantIdx: index('device_pairing_codes_tenant_idx').on(table.tenantId),
    codeHashIdx: uniqueIndex('device_pairing_codes_code_hash_idx').on(table.codeHash),
    expiresIdx: index('device_pairing_codes_expires_idx').on(table.expiresAt),
  })
);
```

**Hashing choice:** the pairing code and the device credential are both hashed with
`crypto.createHash('sha256')` (hex digest), the same convention already used for
`idempotencyKeys.requestHash` and `entitlementSnapshots.snapshotHash` — a fast, deterministic
digest that supports exact-match indexed lookup (`WHERE code_hash = ?`). This is deliberately
**not** `PasswordHasherService` (Argon2id): Argon2 salts every hash independently, so a stored
Argon2 hash cannot be looked up by re-hashing the input — it only works for verify-against-a-
known-row (login), not find-the-row-by-secret (pairing code / bearer credential). Both the
pairing code and the device credential are high-entropy, randomly generated, single-use-or-
revocable secrets (not human-chosen passwords), so SHA-256 lookup hashing is the appropriate
and already-established pattern here, matching idempotency keys and entitlement snapshots.

## 4. Endpoints

### `POST /devices/pairing-codes` — generate

- Guard: `@RequirePermission('settings.manage')` (same decorator/guard chain as
  `LocationController`).
- Body: `{ tenantId: uuid, locationId?: uuid, deviceType: DeviceType }`.
- Validates `locationId` (if given) belongs to `tenantId` (same cross-tenant guard pattern as
  `CatalogService.createProduct`'s categoryId check).
- Generates a random 10-character human-typeable code (uppercase alphanumeric, ambiguous
  chars `0/O/1/I` excluded), hashes it, stores a `device_pairing_codes` row with
  `expiresAt = now + 10 minutes`.
- Returns the **plaintext code once**: `{ pairingCodeId, code, expiresAt }`.

### `POST /devices/pairing-codes/redeem` — redeem

- Guard: `@SkipAuth()` — the whole point of pairing is that the device has no identity yet.
  Protected purely by: code must hash-match a row, `redeemedAt IS NULL`, `expiresAt > now()`.
- Body: `{ code: string, name: string, platform?: string, appVersion?: string, stationId?: string }`.
- On success: creates a `devices` row (`status: 'active'`, `registeredAt: now()`,
  `tenantId`/`locationId`/`deviceType` copied from the pairing code row), generates a random
  32-byte credential, stores its SHA-256 hash on the device row, marks the pairing code
  `redeemedAt = now()` + `redeemedDeviceId`.
- Returns the **plaintext credential once**: `{ deviceId, credential, device: {...public fields} }`.
- Rejects (400) an already-redeemed or expired code without leaking which reason (avoids
  giving a brute-forcer a timing/existence oracle) — actually returns a distinguishing message
  for operability (`"code already used"` vs `"code expired"` vs `"invalid code"`) since pairing
  codes are short-lived, single-use edge deployments, not adversarial-facing secrets in the
  same sense as passwords; matches how the existing catalog/tenant modules favor precise
  400 messages over uniform generic errors.

### `POST /devices/:id/revoke` — revoke

- Guard: `@RequirePermission('settings.manage')`.
- Sets `status: 'revoked'`, `revokedAt: now()`. Idempotent (revoking an already-revoked device
  is a no-op 200, not an error) — consistent with `LocationService.delete`'s soft-delete style.

### `GET /devices`, `GET /devices/:id` (bonus)

- No special guard beyond the global chain (matches `LocationController.findAll`/`findById`,
  which are also unguarded reads). Never expose `credentialHash`.

## 5. What device auth (deferred) will need later

When the device-to-device guard is built, it will look like `JwtAuthGuard` but keyed off
`Authorization: Bearer <deviceCredential>`, hashing the presented credential and doing a
`devices` row lookup by `credentialHash` + `status = 'active'`, setting `request.deviceId`
(distinct from `request.employeeId`) — this is why `credentialHash`/`status` are on the table
now even though nothing reads them yet this round.
