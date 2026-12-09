# Guest Requests ("Pozovi konobara" / "Zatraži račun") Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Use the capitalized tools (`Read`, `Grep`, `Edit`, `Write`, `PowerShell`/`Bash`); lowercase tool names do not exist.

**Goal:** A guest at a table taps "Pozovi konobara" or "Zatraži račun" in the QR menu; every POS till of that location shows a toast, a chime and a pulsing badge on the table within about a second; one waiter taps "Preuzeto"; the badge disappears on every till and the guest sees „Konobar dolazi“.

**Architecture:** cloud-api gets a `guest_requests` table and a new `guest-requests` module (service + in-process event emitter + a guest controller and a staff controller). The guest's table comes from a new `guestTableId` claim that `GuestService` puts in the guest access token. `KdsGateway` (`/ws/kds`) gets a third independent subscription, `guest-requests:subscribe`, fed by the new emitter. guest-web polls its own requests. pos-web keeps an open-request store fed by WS pushes and a 15 s REST refresh, and renders a toast with a „Preuzeto“ action, a badge on `FloorPlan` tables, and a header counter with a panel.

**Tech Stack:** NestJS 10 + Drizzle (node-postgres), Jest (unit) + Postgres tier (PGlite locally / real PG16), `ws` via Nest `WsAdapter`; React 18 + Vite + Zustand 4 + Vitest 1.6 (pos-web, guest-web); Playwright for the Docker screenshots.

**Spec:** `docs/superpowers/specs/2026-09-26-guest-requests-design.md`

## Global Constraints

- Serbian for every user-facing string, English for code comments; comment the why, not the what.
- Migration is hand-written: `0031_guest_requests.sql`, opens with a `--` comment, `IF NOT EXISTS` guards, `--> statement-breakpoint` separators, plus journal entry `{ "idx": 31, "version": "7", "when": 1788090000000, "tag": "0031_guest_requests", "breakpoints": true }`. Never run `drizzle-kit generate`.
- Tenant-scope every query on `request.tenantId` (set by `JwtAuthGuard`). A client-supplied `locationId` is not authorization; check that it belongs to the tenant.
- Claim, don't check-then-write: acknowledge is one conditional `UPDATE ... WHERE id AND tenant_id AND status='open' RETURNING`.
- The guest's tenant, location and table come from the token, never from the body.
- Types: `type ∈ {'call_waiter','request_bill'}`, `status ∈ {'open','acknowledged'}`; at most one open request per (tenant, table, type).
- Throttle `POST /guest/requests` at 5 per minute. Guest status refreshes every 10 s while a request is open. POS REST refresh runs every 15 s.
- Copy: toast „{Sto} — traži račun“ / „{Sto} — poziva konobara“; 409 message „Zahtev je već preuzet“; guest error „Nije uspelo — pokušajte ponovo“; acknowledged „Konobar dolazi“.
- UI: touch targets ≥ 48px, only the existing CSS tokens (`--color-*`, `--radius-*`, `--font-size-*`), pulse via `transform`/`opacity` only, and no animation under `prefers-reduced-motion: reduce`.
- Before running cloud-api tests, build `packages/module-registry`, `packages/contracts` and `packages/entitlement-contracts` (`npm run build --prefix packages/<name>`).
- Every commit ends with the trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Rulings on spec gaps (made while planning; flag in review if you disagree)

1. **The guest token does not carry the table today.** `AuthTokenService.issueAccessToken` signs only `{employeeId, tenantId, tokenType, jti}` (`apps/cloud-api/src/modules/auth/auth-token.service.ts:38-58`). `JwtAuthGuard` sets only `employeeId/tenantId/authMethod/jti` (`common/guards/jwt-auth.guard.ts:51-54`). Ruling: add an optional `guestTableId` claim. Only `GuestService.redeemTableToken` sets it. `verifyAccessToken` passes it through and `JwtAuthGuard` sets `request.guestTableId`. The location is derived from the table in the database and never trusted from the client.
2. **The staff principal carries no location.** The JWT carries tenant plus employee only. pos-web picks its location client-side with `useCartStore.resolveLocationId()` (the first active location). Ruling: `GET /guest-requests?locationId=` takes it from the query and is validated against the tenant (same as `KdsService.assertLocationBelongsToTenant`). Acknowledge is scoped by id + tenant only.
3. **The guest token is a real tenant access token** for the `QR-GUEST` employee, so it would pass staff endpoints and the WS gateway. Ruling: the staff endpoints return 403 when `request.guestTableId` is set. `POST /auth/ws-ticket` returns 403 for a guest principal. The gateway ignores `guest-requests:subscribe` from a guest access token.
4. **Throttle is "per token" in the spec.** The global throttler tracks by IP (no custom `getTracker` in the codebase). Ruling: `@Throttle({ default: { limit: 5, ttl: 60_000 } })`, which is per IP. The idempotent create already makes repeat taps harmless.
5. **Status text for the bill button.** The spec gives „Konobar je pozvan ✓“ for "after a tap". Ruling: the bill button says „Račun je zatražen ✓“ so the two buttons can be told apart. Both say „Konobar dolazi“ once acknowledged, and both become tappable again then.
6. **Mute setting:** none exists in pos-web (no `mute`/`sound` anywhere in `src`), so the chime always plays, best-effort via WebAudio. No new setting is added.
7. **Badge confirm:** tapping a table badge or the header counter opens `GuestRequestsPanel`, which is the confirmation step and has one „Preuzeto“ per request. The toast's own „Preuzeto“ button is itself the confirm action.
8. **Refresh-discovered requests are announced too** (toast + chime), exactly once per id per till, so a dropped socket never silences a request.

## Review Focus

1. **A guest token calling the staff API** (the guest is a real employee of the tenant) → 403, never a list of the location's requests. Pinned by Task 2 `guest-requests-staff.controller.spec.ts` "rejects a guest principal".
2. **Two phones at one table tapping the same button at once** → one open row, both callers get the same id, first 201, second 200. Pinned by Task 1 Postgres test "second create returns the same open request" and the partial-index test.
3. **Two waiters tapping „Preuzeto“ at the same instant** → exactly one wins and the other gets 409 „Zahtev je već preuzet“. Pinned by Task 2 Postgres concurrency test.
4. **A refresh response in flight while a WS push lands** → it must neither resurrect an acknowledged badge nor drop a just-pushed request. Pinned by Task 5 store tests "snapshot does not resurrect" and "snapshot keeps a request pushed after the refresh started".
5. **A staff caller passing another tenant's locationId** → 400, no rows. Pinned by Task 1 Postgres test "listOpenForLocation rejects a foreign location".

---

## File map

cloud-api (`apps/cloud-api/`)

- Create `src/database/migrations/0031_guest_requests.sql`; modify `src/database/migrations/meta/_journal.json` (append idx 31).
- Modify `src/database/schema/index.ts` (append `guestRequests` at the end of the file).
- Modify `src/modules/auth/auth-token.service.ts` (optional `guestTableId` claim), `src/common/guards/jwt-auth.guard.ts:51-54` (`request.guestTableId`), `src/modules/guest/guest.service.ts:83-87` (pass the claim), `src/modules/auth/auth.controller.ts:148-153` (ws-ticket refuses a guest).
- Create `src/modules/guest-requests/`: `guest-requests.types.ts`, `guest-requests-events.service.ts`, `guest-requests.service.ts`, `guest-requests-guest.controller.ts`, `guest-requests-staff.controller.ts`, `guest-requests.module.ts`, plus specs.
- Modify `src/app.module.ts:83` (register the module), `src/modules/kds/kds.module.ts` (import it), `src/modules/kds/kds.gateway.ts` (new subscription + broadcasts).
- Create `test/postgres/guest-requests.postgres.spec.ts`.

guest-web (`apps/guest-web/`)

- Modify `package.json` (vitest + jsdom + `test` script); create `vitest.config.ts`.
- Create `src/stores/guestRequests.ts` (+ `.test.ts`) and `src/components/GuestRequestBar.tsx`; modify `src/components/index.ts`, `src/routes/MenuPage.tsx` and `src/styles/index.css`.

pos-web (`apps/pos-web/`)

- Create `src/stores/guestRequests.ts` (+ `.test.ts`), `src/utils/chime.ts`, `src/hooks/useGuestRequestsRefresh.ts`, `src/components/GuestRequestsPanel.tsx` and `src/components/FloorPlan.test.tsx`.
- Modify `src/stores/notifications.ts` (+ test; toast action + key), `src/components/OrderReadyToast.tsx`, `src/hooks/useOrderReadyNotifications.ts`, `src/App.tsx:77-83`, `src/components/FloorPlan.tsx`, `src/components/index.ts`, `src/routes/TablesPage.tsx` and `src/styles/index.css`.

---

### Task 1: Table, token claim, service create / idempotent / list

**Files:**

- Create: `apps/cloud-api/src/database/migrations/0031_guest_requests.sql`
- Modify: `apps/cloud-api/src/database/migrations/meta/_journal.json` (after the idx 30 entry)
- Modify: `apps/cloud-api/src/database/schema/index.ts` (append at end)
- Modify: `apps/cloud-api/src/modules/auth/auth-token.service.ts:9-15,38-58,60-76`
- Modify: `apps/cloud-api/src/common/guards/jwt-auth.guard.ts:51-54`
- Modify: `apps/cloud-api/src/modules/guest/guest.service.ts:83-87`
- Create: `apps/cloud-api/src/modules/guest-requests/guest-requests.types.ts`, `guest-requests-events.service.ts`, `guest-requests.service.ts`
- Test: `apps/cloud-api/src/modules/auth/auth-token.guest-claim.spec.ts`, `apps/cloud-api/test/postgres/guest-requests.postgres.spec.ts`

**Interfaces:**

- Produces: `GuestRequestType = 'call_waiter' | 'request_bill'`, `GUEST_REQUEST_TYPES`, `GuestRequestView { id; locationId; tableId; tableLabel; type; status: 'open'|'acknowledged'; createdAt: Date; acknowledgedAt: Date|null; acknowledgedBy: string|null }`.
- Produces: `GuestRequestsEventsService.emitCreated/onCreated/emitAcknowledged/onAcknowledged(event: GuestRequestEvent { tenantId: string; request: GuestRequestView })`.
- Produces: `GuestRequestsService.createForTable({tenantId, tableId, type}) → {request, created}`, `listForTable(tenantId, tableId) → GuestRequestView[]`, `listOpenForLocation(tenantId, locationId) → GuestRequestView[]`. Task 2 adds `acknowledge`.
- Produces: `AccessTokenPayload.guestTableId?: string`; `issueAccessToken(employeeId, tenantId, ttl?, claims?: { guestTableId?: string })`; `request.guestTableId`.

- [ ] **Step 1: Write the failing token-claim test**

`apps/cloud-api/src/modules/auth/auth-token.guest-claim.spec.ts`:

```ts
import { JwtService } from '@nestjs/jwt';
import { AuthTokenService } from './auth-token.service';

describe('AuthTokenService guest table claim', () => {
  const service = new AuthTokenService(new JwtService({ secret: 'guest-claim-test' }));

  it('round-trips guestTableId through verifyAccessToken', () => {
    const { token } = service.issueAccessToken('emp-guest', 'tenant-1', 600, {
      guestTableId: 'table-7',
    });
    expect(service.verifyAccessToken(token)?.guestTableId).toBe('table-7');
  });

  it('leaves staff tokens without a guestTableId', () => {
    const { token } = service.issueAccessToken('emp-1', 'tenant-1');
    const decoded = service.verifyAccessToken(token);
    expect(decoded).not.toBeNull();
    expect(decoded).not.toHaveProperty('guestTableId');
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run (from `apps/cloud-api`, after building the three packages): `npx jest src/modules/auth/auth-token.guest-claim.spec.ts`
Expected: FAIL. Either TS2554 (expected 1-3 arguments) or `guestTableId` is `undefined`.

- [ ] **Step 3: Implement the claim**

In `auth-token.service.ts`, extend the payload interface and `RawTenantTokenPayload`:

```ts
export interface AccessTokenPayload {
  employeeId: string;
  tenantId: string;
  tokenType: 'access';
  jti: string;
  legacy?: boolean;
  // Present only on QR-guest session tokens (GuestService.redeemTableToken): the one table
  // this guest is sitting at. Guest-request routes read the table from here and never from
  // the request body, and staff routes refuse any token that carries it.
  guestTableId?: string;
}
```

```ts
type RawTenantTokenPayload = Omit<AccessTokenPayload, 'tokenType' | 'jti' | 'legacy'> & {
  tokenType?: 'access' | 'ws-ticket' | 'mfa-pending';
  jti?: string;
};
```

(unchanged; `guestTableId?` now flows in through the `Omit`).

Replace `issueAccessToken` (lines 38-58):

```ts
  issueAccessToken(
    employeeId: string,
    tenantId: string,
    ttlSecondsOverride?: number,
    claims?: { guestTableId?: string }
  ): { token: string; expiresIn: number } {
    // Override exists for QR-guest sessions (guest.service.ts), whose realistic lifetime is
    // "one dining visit," not the short staff-shift TTL JWT_ACCESS_TTL_SECONDS is tuned for --
    // every other caller is unaffected since the param is optional and env behaviour unchanged.
    const expiresIn =
      ttlSecondsOverride ?? Number(process.env.JWT_ACCESS_TTL_SECONDS ?? DEFAULT_ACCESS_TTL_SECONDS);
    const payload: AccessTokenPayload = {
      employeeId,
      tenantId,
      tokenType: 'access',
      jti: randomUUID(),
      ...(claims?.guestTableId ? { guestTableId: claims.guestTableId } : {}),
    };
    const token = this.jwtService.sign(payload, { expiresIn });
    return { token, expiresIn };
  }
```

In `verifyAccessToken`, add the pass-through to the returned object (after the `legacy` spread):

```ts
        ...(decoded.tokenType === undefined ? { legacy: true } : {}),
        ...(typeof decoded.guestTableId === 'string' ? { guestTableId: decoded.guestTableId } : {}),
```

In `jwt-auth.guard.ts` after line 54 (`request.jti = decoded.jti;`):

```ts
// Undefined for every staff token; set only for a QR-guest session (see AccessTokenPayload).
request.guestTableId = decoded.guestTableId;
```

In `guest.service.ts` replace lines 83-87:

```ts
const { token: accessToken, expiresIn } = this.authTokens.issueAccessToken(
  guestEmployeeId,
  row.tenantId,
  GUEST_SESSION_TTL_SECONDS,
  { guestTableId: row.tableId }
);
```

- [ ] **Step 4: Run the token test and the existing guest/auth specs**

Run: `npx jest src/modules/auth src/modules/guest src/common/guards`
Expected: PASS (the new spec plus all existing ones).

- [ ] **Step 5: Write the migration, the journal entry and the schema**

`apps/cloud-api/src/database/migrations/0031_guest_requests.sql`:

```sql
-- Guest requests (feature #4): a guest at a table taps "Pozovi konobara" or
-- "Zatraži račun" in the QR menu and every POS till of the location is told.
-- The partial unique index is the idempotency guarantee: at most ONE open
-- request per table and type, so a guest mashing the button (or two phones at
-- the same table) cannot flood the tills. The last CHECK keeps a row from ever
-- claiming to be both open and acknowledged.

CREATE TABLE IF NOT EXISTS "guest_requests" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id") ON DELETE cascade,
  "location_id" uuid NOT NULL REFERENCES "locations"("id") ON DELETE cascade,
  "table_id" uuid NOT NULL REFERENCES "tables"("id") ON DELETE cascade,
  "type" text NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "acknowledged_at" timestamp with time zone,
  "acknowledged_by" uuid REFERENCES "employees"("id") ON DELETE set null,
  CONSTRAINT "guest_requests_type_check" CHECK ("type" IN ('call_waiter', 'request_bill')),
  CONSTRAINT "guest_requests_status_check" CHECK ("status" IN ('open', 'acknowledged')),
  CONSTRAINT "guest_requests_ack_consistent_check" CHECK (("status" = 'open') = ("acknowledged_at" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "guest_requests_open_unique_idx"
  ON "guest_requests" ("tenant_id", "table_id", "type") WHERE "status" = 'open';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "guest_requests_location_status_idx"
  ON "guest_requests" ("tenant_id", "location_id", "status", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "guest_requests_table_created_idx"
  ON "guest_requests" ("tenant_id", "table_id", "created_at");
```

Append to `meta/_journal.json` `entries` (after the `0030_employee_hourly_rate` object, with a comma after its `}`):

```json
{
  "idx": 31,
  "version": "7",
  "when": 1788090000000,
  "tag": "0031_guest_requests",
  "breakpoints": true
}
```

Append to the end of `src/database/schema/index.ts` (`sql`, `index`, `uniqueIndex`, `text` are already imported on lines 1-15; `employees` is defined earlier in the file):

```ts
// Guest requests from the QR menu (migration 0031). `type`/`status` are text + CHECK in SQL,
// narrowed here with $type so the service cannot write a value the CHECK would reject.
export const guestRequests = pgTable(
  'guest_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    locationId: uuid('location_id')
      .notNull()
      .references(() => locations.id, { onDelete: 'cascade' }),
    tableId: uuid('table_id')
      .notNull()
      .references(() => tables.id, { onDelete: 'cascade' }),
    type: text('type').$type<'call_waiter' | 'request_bill'>().notNull(),
    status: text('status').$type<'open' | 'acknowledged'>().notNull().default('open'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
    acknowledgedBy: uuid('acknowledged_by').references(() => employees.id, {
      onDelete: 'set null',
    }),
  },
  (table) => ({
    openUniqueIdx: uniqueIndex('guest_requests_open_unique_idx')
      .on(table.tenantId, table.tableId, table.type)
      .where(sql`${table.status} = 'open'`),
    locationStatusIdx: index('guest_requests_location_status_idx').on(
      table.tenantId,
      table.locationId,
      table.status,
      table.createdAt
    ),
    tableCreatedIdx: index('guest_requests_table_created_idx').on(
      table.tenantId,
      table.tableId,
      table.createdAt
    ),
  })
);
```

- [ ] **Step 6: Run the migration-integrity spec**

Run: `npx jest src/database/migration-integrity.spec.ts`
Expected: PASS. A failure here means the journal entry or the opening `--` comment is wrong.

- [ ] **Step 7: Write the types, the events service and the failing Postgres-tier spec**

`src/modules/guest-requests/guest-requests.types.ts`:

```ts
export type GuestRequestType = 'call_waiter' | 'request_bill';
export type GuestRequestStatus = 'open' | 'acknowledged';

export const GUEST_REQUEST_TYPES: readonly GuestRequestType[] = ['call_waiter', 'request_bill'];

/** Wire shape for both REST responses and WS pushes -- never carries tenantId. */
export interface GuestRequestView {
  id: string;
  locationId: string;
  tableId: string;
  tableLabel: string;
  type: GuestRequestType;
  status: GuestRequestStatus;
  createdAt: Date;
  acknowledgedAt: Date | null;
  acknowledgedBy: string | null;
}

export interface GuestRequestEvent {
  tenantId: string;
  request: GuestRequestView;
}
```

`src/modules/guest-requests/guest-requests-events.service.ts`:

```ts
import { Injectable } from '@nestjs/common';
import { EventEmitter } from 'events';
import type { GuestRequestEvent } from './guest-requests.types';

const CREATED = 'guest-request.created';
const ACKNOWLEDGED = 'guest-request.acknowledged';

/**
 * Same decoupling as KdsEventsService: the service emits after its write has
 * committed and KdsGateway (which owns the /ws/kds sockets) listens. That keeps
 * GuestRequestsModule free of any dependency on KdsModule, so KdsModule can
 * import this one without a cycle.
 */
@Injectable()
export class GuestRequestsEventsService {
  private readonly emitter = new EventEmitter();

  emitCreated(event: GuestRequestEvent): void {
    this.emitter.emit(CREATED, event);
  }

  onCreated(listener: (event: GuestRequestEvent) => void): void {
    this.emitter.on(CREATED, listener);
  }

  emitAcknowledged(event: GuestRequestEvent): void {
    this.emitter.emit(ACKNOWLEDGED, event);
  }

  onAcknowledged(listener: (event: GuestRequestEvent) => void): void {
    this.emitter.on(ACKNOWLEDGED, listener);
  }
}
```

`apps/cloud-api/test/postgres/guest-requests.postgres.spec.ts` (Task 2 extends this file):

```ts
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { GuestRequestsService } from '../../src/modules/guest-requests/guest-requests.service';
import { GuestRequestsEventsService } from '../../src/modules/guest-requests/guest-requests-events.service';
import type { GuestRequestEvent } from '../../src/modules/guest-requests/guest-requests.types';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Real-SQL proof for guest requests: the partial unique index, tenant/location
 * scoping and table-from-token creation. A mocked Drizzle chain cannot evaluate
 * a partial index or a WHERE predicate (see CLAUDE.md "Testing traps"), so these
 * live here rather than in a unit spec.
 */
describe('GuestRequestsService (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let events: GuestRequestsEventsService;
  let service: GuestRequestsService;
  const created: GuestRequestEvent[] = [];

  beforeAll(async () => {
    db = await getPostgresTestDb();
    events = new GuestRequestsEventsService();
    events.onCreated((e) => created.push(e));
    service = new GuestRequestsService(db as any, events);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function seedVenue(label = 'v') {
    const suffix = `${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Tenant ${suffix}`, slug: `tenant-${suffix}` })
      .returning();
    const [legalEntity] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [location] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenant.id,
        legalEntityId: legalEntity.id,
        name: `L ${suffix}`,
        code: `l-${suffix}`,
      })
      .returning();
    const [area] = await db
      .insert(schema.areas)
      .values({ locationId: location.id, name: 'Sala', code: `a-${suffix}` })
      .returning();
    const [table4] = await db
      .insert(schema.tables)
      .values({ areaId: area.id, number: 4 })
      .returning();
    const [table5] = await db
      .insert(schema.tables)
      .values({ areaId: area.id, number: 5, name: 'Separe' })
      .returning();
    const [employee] = await db
      .insert(schema.employees)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        firstName: 'Konobar',
        lastName: suffix,
        email: `k-${suffix}@example.test`,
        employeeCode: `k-${suffix}`,
      })
      .returning();
    return {
      tenantId: tenant.id,
      locationId: location.id,
      table4: table4.id,
      table5: table5.id,
      employeeId: employee.id,
    };
  }

  it('creates an open request whose location comes from the table, labelled "Sto 4"', async () => {
    const v = await seedVenue();
    const { request, created: isNew } = await service.createForTable({
      tenantId: v.tenantId,
      tableId: v.table4,
      type: 'request_bill',
    });
    expect(isNew).toBe(true);
    expect(request).toMatchObject({
      locationId: v.locationId,
      tableId: v.table4,
      tableLabel: 'Sto 4',
      type: 'request_bill',
      status: 'open',
      acknowledgedAt: null,
    });
    expect(created.some((e) => e.request.id === request.id && e.tenantId === v.tenantId)).toBe(
      true
    );
  });

  it('second create returns the same open request and emits nothing new', async () => {
    const v = await seedVenue();
    const first = await service.createForTable({
      tenantId: v.tenantId,
      tableId: v.table4,
      type: 'call_waiter',
    });
    const emittedBefore = created.length;
    const second = await service.createForTable({
      tenantId: v.tenantId,
      tableId: v.table4,
      type: 'call_waiter',
    });
    expect(second.created).toBe(false);
    expect(second.request.id).toBe(first.request.id);
    expect(created.length).toBe(emittedBefore);
  });

  it('different types on one table are independent', async () => {
    const v = await seedVenue();
    const a = await service.createForTable({
      tenantId: v.tenantId,
      tableId: v.table4,
      type: 'call_waiter',
    });
    const b = await service.createForTable({
      tenantId: v.tenantId,
      tableId: v.table4,
      type: 'request_bill',
    });
    expect(b.created).toBe(true);
    expect(b.request.id).not.toBe(a.request.id);
  });

  it('the partial unique index itself rejects a second open row for (tenant, table, type)', async () => {
    const v = await seedVenue();
    const row = {
      tenantId: v.tenantId,
      locationId: v.locationId,
      tableId: v.table4,
      type: 'call_waiter' as const,
    };
    await db.insert(schema.guestRequests).values(row);
    await expect(db.insert(schema.guestRequests).values(row)).rejects.toThrow();
  });

  it('the index allows a new open row once the previous one is acknowledged', async () => {
    const v = await seedVenue();
    const row = {
      tenantId: v.tenantId,
      locationId: v.locationId,
      tableId: v.table4,
      type: 'call_waiter' as const,
    };
    const [first] = await db.insert(schema.guestRequests).values(row).returning();
    await db
      .update(schema.guestRequests)
      .set({ status: 'acknowledged', acknowledgedAt: new Date() })
      .where(eq(schema.guestRequests.id, first.id));
    await expect(db.insert(schema.guestRequests).values(row)).resolves.toBeDefined();
  });

  it('the CHECK refuses an acknowledged row without acknowledged_at', async () => {
    const v = await seedVenue();
    await expect(
      db.insert(schema.guestRequests).values({
        tenantId: v.tenantId,
        locationId: v.locationId,
        tableId: v.table4,
        type: 'call_waiter',
        status: 'acknowledged',
      })
    ).rejects.toThrow();
  });

  it('createForTable refuses a table of another tenant (token tenant wins)', async () => {
    const mine = await seedVenue('mine');
    const theirs = await seedVenue('theirs');
    await expect(
      service.createForTable({
        tenantId: mine.tenantId,
        tableId: theirs.table4,
        type: 'call_waiter',
      })
    ).rejects.toBeInstanceOf(NotFoundException);
    const rows = await db
      .select()
      .from(schema.guestRequests)
      .where(eq(schema.guestRequests.tableId, theirs.table4));
    expect(rows).toHaveLength(0);
  });

  it('listForTable returns only this table, newest first, uses the table name as label', async () => {
    const v = await seedVenue();
    await service.createForTable({ tenantId: v.tenantId, tableId: v.table5, type: 'call_waiter' });
    await service.createForTable({ tenantId: v.tenantId, tableId: v.table5, type: 'request_bill' });
    await service.createForTable({ tenantId: v.tenantId, tableId: v.table4, type: 'call_waiter' });
    const list = await service.listForTable(v.tenantId, v.table5);
    expect(list.map((r) => r.tableId)).toEqual([v.table5, v.table5]);
    expect(list[0].tableLabel).toBe('Separe');
    expect(list[0].createdAt.getTime()).toBeGreaterThanOrEqual(list[1].createdAt.getTime());
  });

  it('listForTable hides requests older than 2 hours', async () => {
    const v = await seedVenue();
    await db.insert(schema.guestRequests).values({
      tenantId: v.tenantId,
      locationId: v.locationId,
      tableId: v.table4,
      type: 'call_waiter',
      status: 'acknowledged',
      createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
      acknowledgedAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
    });
    expect(await service.listForTable(v.tenantId, v.table4)).toEqual([]);
  });

  it('listOpenForLocation returns open requests oldest first, never acknowledged ones', async () => {
    const v = await seedVenue();
    const a = await service.createForTable({
      tenantId: v.tenantId,
      tableId: v.table4,
      type: 'call_waiter',
    });
    const b = await service.createForTable({
      tenantId: v.tenantId,
      tableId: v.table5,
      type: 'request_bill',
    });
    await db
      .update(schema.guestRequests)
      .set({ status: 'acknowledged', acknowledgedAt: new Date() })
      .where(and(eq(schema.guestRequests.id, a.request.id)));
    const list = await service.listOpenForLocation(v.tenantId, v.locationId);
    expect(list.map((r) => r.id)).toEqual([b.request.id]);
    expect(list[0].tableLabel).toBe('Separe');
  });

  it('listOpenForLocation rejects a foreign location', async () => {
    const mine = await seedVenue('mine');
    const theirs = await seedVenue('theirs');
    await service.createForTable({
      tenantId: theirs.tenantId,
      tableId: theirs.table4,
      type: 'call_waiter',
    });
    await expect(
      service.listOpenForLocation(mine.tenantId, theirs.locationId)
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
```

- [ ] **Step 8: Run it and confirm it fails**

Run (from `apps/cloud-api`): `node ./test/postgres/run-tier.js --config ./test/jest-postgres.config.js --runInBand guest-requests`
Expected: FAIL with "Cannot find module '../../src/modules/guest-requests/guest-requests.service'".

- [ ] **Step 9: Implement the service**

`src/modules/guest-requests/guest-requests.service.ts`:

```ts
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, desc, eq, gte } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';
import { GuestRequestsEventsService } from './guest-requests-events.service';
import type { GuestRequestType, GuestRequestView } from './guest-requests.types';

/** How far back a guest sees its own requests: one dining visit, not the whole day. */
const GUEST_HISTORY_MS = 2 * 60 * 60 * 1000;

type GuestRequestRow = typeof schema.guestRequests.$inferSelect;

function labelOf(table: { number: number; name: string | null }): string {
  // Same rule as GuestService.redeemTableToken and pos-web's FloorPlan.
  return table.name?.trim() || `Sto ${table.number}`;
}

function toView(row: GuestRequestRow, tableLabel: string): GuestRequestView {
  return {
    id: row.id,
    locationId: row.locationId,
    tableId: row.tableId,
    tableLabel,
    type: row.type,
    status: row.status,
    createdAt: row.createdAt,
    acknowledgedAt: row.acknowledgedAt ?? null,
    acknowledgedBy: row.acknowledgedBy ?? null,
  };
}

@Injectable()
export class GuestRequestsService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>,
    private readonly events: GuestRequestsEventsService
  ) {}

  /**
   * Idempotent per (table, type): the partial unique index on open rows is the
   * guard, not a prior SELECT. A losing insert (someone else's open row already
   * exists) falls through to reading that row. If that row was acknowledged in
   * the gap between our conflict and our read, the next attempt inserts a fresh
   * one, so two attempts always settle.
   */
  async createForTable(input: {
    tenantId: string;
    tableId: string;
    type: GuestRequestType;
  }): Promise<{ request: GuestRequestView; created: boolean }> {
    const table = await this.resolveTable(input.tenantId, input.tableId);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const [inserted] = await this.db
        .insert(schema.guestRequests)
        .values({
          tenantId: input.tenantId,
          locationId: table.locationId,
          tableId: input.tableId,
          type: input.type,
        })
        .onConflictDoNothing()
        .returning();
      if (inserted) {
        const request = toView(inserted, table.label);
        this.events.emitCreated({ tenantId: input.tenantId, request });
        return { request, created: true };
      }

      const [existing] = await this.db
        .select()
        .from(schema.guestRequests)
        .where(
          and(
            eq(schema.guestRequests.tenantId, input.tenantId),
            eq(schema.guestRequests.tableId, input.tableId),
            eq(schema.guestRequests.type, input.type),
            eq(schema.guestRequests.status, 'open')
          )
        )
        .limit(1);
      if (existing) return { request: toView(existing, table.label), created: false };
    }
    throw new ConflictException('Zahtev trenutno nije moguće zabeležiti, pokušajte ponovo.');
  }

  async listForTable(tenantId: string, tableId: string): Promise<GuestRequestView[]> {
    const table = await this.resolveTable(tenantId, tableId);
    const rows = await this.db
      .select()
      .from(schema.guestRequests)
      .where(
        and(
          eq(schema.guestRequests.tenantId, tenantId),
          eq(schema.guestRequests.tableId, tableId),
          gte(schema.guestRequests.createdAt, new Date(Date.now() - GUEST_HISTORY_MS))
        )
      )
      .orderBy(desc(schema.guestRequests.createdAt));
    return rows.map((row) => toView(row, table.label));
  }

  async listOpenForLocation(tenantId: string, locationId: string): Promise<GuestRequestView[]> {
    await this.assertLocationBelongsToTenant(locationId, tenantId);
    const rows = await this.db
      .select({
        request: schema.guestRequests,
        tableNumber: schema.tables.number,
        tableName: schema.tables.name,
      })
      .from(schema.guestRequests)
      .innerJoin(schema.tables, eq(schema.guestRequests.tableId, schema.tables.id))
      .where(
        and(
          eq(schema.guestRequests.tenantId, tenantId),
          eq(schema.guestRequests.locationId, locationId),
          eq(schema.guestRequests.status, 'open')
        )
      )
      .orderBy(asc(schema.guestRequests.createdAt));
    return rows.map((r) =>
      toView(r.request, labelOf({ number: r.tableNumber, name: r.tableName }))
    );
  }

  /** Table -> area -> location, filtered on the TOKEN's tenant: a foreign table is a 404. */
  private async resolveTable(
    tenantId: string,
    tableId: string
  ): Promise<{ locationId: string; label: string }> {
    const [row] = await this.db
      .select({
        number: schema.tables.number,
        name: schema.tables.name,
        locationId: schema.locations.id,
      })
      .from(schema.tables)
      .innerJoin(schema.areas, eq(schema.tables.areaId, schema.areas.id))
      .innerJoin(schema.locations, eq(schema.areas.locationId, schema.locations.id))
      .where(and(eq(schema.tables.id, tableId), eq(schema.locations.tenantId, tenantId)))
      .limit(1);
    if (!row) throw new NotFoundException('Sto nije pronađen.');
    return { locationId: row.locationId, label: labelOf(row) };
  }

  private async assertLocationBelongsToTenant(locationId: string, tenantId: string) {
    const [location] = await this.db
      .select({ id: schema.locations.id })
      .from(schema.locations)
      .where(and(eq(schema.locations.id, locationId), eq(schema.locations.tenantId, tenantId)))
      .limit(1);
    if (!location) throw new BadRequestException('Lokacija ne pripada ovom tenantu');
  }
}
```

- [ ] **Step 10: Run the Postgres tier and confirm it passes**

Run: `node ./test/postgres/run-tier.js --config ./test/jest-postgres.config.js --runInBand guest-requests`
Expected: PASS on PGlite (11 tests). Also run `node ./test/postgres/run-tier.js --config ./test/jest-postgres.config.js --runInBand migrations` and expect PASS, which proves 0031 re-applies cleanly.

- [ ] **Step 11: Mutation checks (revert each one after it fails)**

- Remove `eq(schema.locations.tenantId, tenantId)` from `resolveTable`. Expect "createForTable refuses a table of another tenant" to FAIL.
- Remove `eq(schema.guestRequests.status, 'open')` from `listOpenForLocation`. Expect "never acknowledged ones" to FAIL.
- Delete the `CREATE UNIQUE INDEX` statement from the SQL and re-run. Expect "partial unique index itself rejects" and "second create returns the same open request" to FAIL.

- [ ] **Step 12: Commit**

```bash
git add apps/cloud-api/src/database/migrations/0031_guest_requests.sql apps/cloud-api/src/database/migrations/meta/_journal.json apps/cloud-api/src/database/schema/index.ts apps/cloud-api/src/modules/auth/auth-token.service.ts apps/cloud-api/src/modules/auth/auth-token.guest-claim.spec.ts apps/cloud-api/src/common/guards/jwt-auth.guard.ts apps/cloud-api/src/modules/guest/guest.service.ts apps/cloud-api/src/modules/guest-requests apps/cloud-api/test/postgres/guest-requests.postgres.spec.ts
git commit -m "Add guest_requests table and idempotent table-scoped create

The guest token now carries the table it was minted for, so a guest request
can never name another table. One open request per table and type is enforced
by a partial unique index rather than a read-then-insert.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: HTTP endpoints, acknowledge claim, concurrency proof

**Files:**

- Modify: `apps/cloud-api/src/modules/guest-requests/guest-requests.service.ts` (add `acknowledge`)
- Create: `apps/cloud-api/src/modules/guest-requests/guest-requests-guest.controller.ts`, `guest-requests-staff.controller.ts`, `guest-requests.module.ts`
- Modify: `apps/cloud-api/src/app.module.ts:83` (import `GuestRequestsModule`)
- Test: `apps/cloud-api/src/modules/guest-requests/guest-requests-guest.controller.spec.ts`, `guest-requests-staff.controller.spec.ts`, and extend `apps/cloud-api/test/postgres/guest-requests.postgres.spec.ts`

**Interfaces:**

- Consumes: everything Task 1 produces.
- Produces: `GuestRequestsService.acknowledge(tenantId: string, id: string, employeeId: string): Promise<GuestRequestView>` (404 unknown/foreign, 409 „Zahtev je već preuzet“).
- Produces routes: `POST /guest/requests {type}` → 201 new / 200 existing; `GET /guest/requests`; `GET /guest-requests?locationId=&status=open`; `POST /guest-requests/:id/acknowledge` → 200.
- Produces: `GuestRequestsModule` exporting `GuestRequestsEventsService` (Task 3 imports it).

- [ ] **Step 1: Write the failing controller specs**

`guest-requests-guest.controller.spec.ts`:

```ts
import { ForbiddenException } from '@nestjs/common';
import { GuestRequestsGuestController } from './guest-requests-guest.controller';

describe('GuestRequestsGuestController', () => {
  const view = { id: 'r1', tableId: 'table-token' } as any;
  let service: any;
  let controller: GuestRequestsGuestController;
  const res = () => ({ status: jest.fn() });

  beforeEach(() => {
    service = {
      createForTable: jest.fn().mockResolvedValue({ request: view, created: true }),
      listForTable: jest.fn().mockResolvedValue([view]),
    };
    controller = new GuestRequestsGuestController(service);
  });

  it('takes tenant and table from the token, never from the body', async () => {
    const body = { type: 'call_waiter', tableId: 'table-evil', tenantId: 'tenant-evil' } as any;
    await controller.create(body, { tenantId: 't1', guestTableId: 'table-token' }, res() as any);
    expect(service.createForTable).toHaveBeenCalledWith({
      tenantId: 't1',
      tableId: 'table-token',
      type: 'call_waiter',
    });
  });

  it('answers 201 for a new request and 200 for the existing open one', async () => {
    const r1 = res();
    await controller.create(
      { type: 'call_waiter' } as any,
      { tenantId: 't1', guestTableId: 'x' },
      r1 as any
    );
    expect(r1.status).toHaveBeenCalledWith(201);
    service.createForTable.mockResolvedValueOnce({ request: view, created: false });
    const r2 = res();
    await controller.create(
      { type: 'call_waiter' } as any,
      { tenantId: 't1', guestTableId: 'x' },
      r2 as any
    );
    expect(r2.status).toHaveBeenCalledWith(200);
  });

  it('rejects a staff token (no guestTableId)', async () => {
    await expect(
      controller.create({ type: 'call_waiter' } as any, { tenantId: 't1' }, res() as any)
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(controller.list({ tenantId: 't1' })).rejects.toBeInstanceOf(ForbiddenException);
  });
});
```

`guest-requests-staff.controller.spec.ts`:

```ts
import { ForbiddenException } from '@nestjs/common';
import { GuestRequestsStaffController } from './guest-requests-staff.controller';

describe('GuestRequestsStaffController', () => {
  let service: any;
  let controller: GuestRequestsStaffController;

  beforeEach(() => {
    service = {
      listOpenForLocation: jest.fn().mockResolvedValue([]),
      acknowledge: jest.fn().mockResolvedValue({ id: 'r1' }),
    };
    controller = new GuestRequestsStaffController(service);
  });

  it('lists with the authenticated tenant and the queried location', async () => {
    await controller.list({ locationId: 'loc-1' } as any, { tenantId: 't1', employeeId: 'e1' });
    expect(service.listOpenForLocation).toHaveBeenCalledWith('t1', 'loc-1');
  });

  it('acknowledges as the authenticated employee', async () => {
    await controller.acknowledge('r1', { tenantId: 't1', employeeId: 'e1' });
    expect(service.acknowledge).toHaveBeenCalledWith('t1', 'r1', 'e1');
  });

  it('rejects a guest principal on both routes', async () => {
    const guest = { tenantId: 't1', employeeId: 'qr-guest', guestTableId: 'table-1' };
    await expect(controller.list({ locationId: 'loc-1' } as any, guest)).rejects.toBeInstanceOf(
      ForbiddenException
    );
    await expect(controller.acknowledge('r1', guest)).rejects.toBeInstanceOf(ForbiddenException);
    expect(service.listOpenForLocation).not.toHaveBeenCalled();
    expect(service.acknowledge).not.toHaveBeenCalled();
  });
});
```

Append to `test/postgres/guest-requests.postgres.spec.ts`, inside the outer `describe`. Add `ConflictException` to the `@nestjs/common` import and `import { requireRealConcurrency } from './concurrency-guard';` at the top.

```ts
describe('acknowledge', () => {
  const acked: GuestRequestEvent[] = [];
  beforeAll(() => events.onAcknowledged((e) => acked.push(e)));

  it('claims the open request, stamps who and when, emits once', async () => {
    const v = await seedVenue();
    const { request } = await service.createForTable({
      tenantId: v.tenantId,
      tableId: v.table4,
      type: 'call_waiter',
    });
    const result = await service.acknowledge(v.tenantId, request.id, v.employeeId);
    expect(result).toMatchObject({
      id: request.id,
      status: 'acknowledged',
      acknowledgedBy: v.employeeId,
      tableLabel: 'Sto 4',
    });
    expect(result.acknowledgedAt).toBeInstanceOf(Date);
    expect(acked.filter((e) => e.request.id === request.id)).toHaveLength(1);
  });

  it('a second acknowledge gets 409 "Zahtev je već preuzet"', async () => {
    const v = await seedVenue();
    const { request } = await service.createForTable({
      tenantId: v.tenantId,
      tableId: v.table4,
      type: 'call_waiter',
    });
    await service.acknowledge(v.tenantId, request.id, v.employeeId);
    await expect(service.acknowledge(v.tenantId, request.id, v.employeeId)).rejects.toThrow(
      'Zahtev je već preuzet'
    );
  });

  it("another tenant's id is a 404 and the row stays open", async () => {
    const mine = await seedVenue('mine');
    const theirs = await seedVenue('theirs');
    const { request } = await service.createForTable({
      tenantId: theirs.tenantId,
      tableId: theirs.table4,
      type: 'call_waiter',
    });
    await expect(
      service.acknowledge(mine.tenantId, request.id, mine.employeeId)
    ).rejects.toBeInstanceOf(NotFoundException);
    const [row] = await db
      .select()
      .from(schema.guestRequests)
      .where(eq(schema.guestRequests.id, request.id));
    expect(row.status).toBe('open');
  });
});

describe('acknowledge under real concurrency', () => {
  beforeAll(() => {
    requireRealConcurrency();
  });

  it('exactly one of two simultaneous acknowledges wins; the loser gets 409', async () => {
    const v = await seedVenue();
    const { request } = await service.createForTable({
      tenantId: v.tenantId,
      tableId: v.table4,
      type: 'request_bill',
    });
    const results = await Promise.allSettled([
      service.acknowledge(v.tenantId, request.id, v.employeeId),
      service.acknowledge(v.tenantId, request.id, v.employeeId),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(ConflictException);
  });

  it('two simultaneous creates for one table and type leave exactly one open row', async () => {
    const v = await seedVenue();
    const results = await Promise.all([
      service.createForTable({ tenantId: v.tenantId, tableId: v.table4, type: 'call_waiter' }),
      service.createForTable({ tenantId: v.tenantId, tableId: v.table4, type: 'call_waiter' }),
    ]);
    expect(new Set(results.map((r) => r.request.id)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
  });
});
```

- [ ] **Step 2: Run and confirm failure**

Run: `npx jest src/modules/guest-requests` → FAIL (controllers do not exist).
Run: `node ./test/postgres/run-tier.js --config ./test/jest-postgres.config.js --runInBand guest-requests` → FAIL (`service.acknowledge is not a function`). The concurrency `describe` throws from `requireRealConcurrency()` on PGlite, which is by design.

- [ ] **Step 3: Implement acknowledge**

Add to `GuestRequestsService` (below `listOpenForLocation`):

```ts
  /**
   * The UPDATE is the claim: conditional on status='open' and on the caller's
   * tenant, with the returned row checked. Two waiters racing both run it, and
   * Postgres row locking lets exactly one match. The loser sees zero rows and is
   * told why with one follow-up read (404 when the id is not this tenant's, 409
   * when someone else already took it). No read-then-write status check.
   */
  async acknowledge(tenantId: string, id: string, employeeId: string): Promise<GuestRequestView> {
    const [claimed] = await this.db
      .update(schema.guestRequests)
      .set({ status: 'acknowledged', acknowledgedAt: new Date(), acknowledgedBy: employeeId })
      .where(
        and(
          eq(schema.guestRequests.id, id),
          eq(schema.guestRequests.tenantId, tenantId),
          eq(schema.guestRequests.status, 'open')
        )
      )
      .returning();

    if (!claimed) {
      const [existing] = await this.db
        .select({ id: schema.guestRequests.id })
        .from(schema.guestRequests)
        .where(and(eq(schema.guestRequests.id, id), eq(schema.guestRequests.tenantId, tenantId)))
        .limit(1);
      if (!existing) throw new NotFoundException('Zahtev nije pronađen.');
      throw new ConflictException('Zahtev je već preuzet');
    }

    const table = await this.resolveTable(tenantId, claimed.tableId);
    const request = toView(claimed, table.label);
    this.events.emitAcknowledged({ tenantId, request });
    return request;
  }
```

- [ ] **Step 4: Implement the controllers and the module**

`guest-requests-guest.controller.ts`:

```ts
import { Body, Controller, ForbiddenException, Get, Post, Req, Res } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsIn } from 'class-validator';
import type { Response } from 'express';
import { GuestRequestsService } from './guest-requests.service';
import { GUEST_REQUEST_TYPES, GuestRequestType } from './guest-requests.types';

class CreateGuestRequestDto {
  @IsIn(GUEST_REQUEST_TYPES as unknown as string[])
  type!: GuestRequestType;
}

/**
 * Guest side. Runs the normal JwtAuthGuard -> TenancyGuard chain with the guest
 * session token. The table is the token's `guestTableId` claim, so the body
 * carries only the request type. The DTO has no table/tenant field at all.
 */
@ApiTags('guest')
@Controller('guest/requests')
export class GuestRequestsGuestController {
  constructor(private readonly service: GuestRequestsService) {}

  private tableOf(request: { tenantId?: string; guestTableId?: string }) {
    if (!request?.tenantId || !request.guestTableId) {
      throw new ForbiddenException('Zahtev može poslati samo gost za stolom.');
    }
    return { tenantId: request.tenantId, tableId: request.guestTableId };
  }

  @Post()
  // A person tapping a button, not a script: 5/min is plenty, and the idempotent
  // create already makes the extra taps free.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Guest calls the waiter or asks for the bill' })
  @ApiResponse({ status: 201, description: 'New open request' })
  @ApiResponse({ status: 200, description: 'An open request of this type already existed' })
  async create(
    @Body() body: CreateGuestRequestDto,
    @Req() request: { tenantId?: string; guestTableId?: string },
    @Res({ passthrough: true }) res: Response
  ) {
    const { tenantId, tableId } = this.tableOf(request);
    const result = await this.service.createForTable({ tenantId, tableId, type: body.type });
    res.status(result.created ? 201 : 200);
    return result.request;
  }

  @Get()
  @ApiOperation({ summary: "This table's requests from the last 2 hours" })
  async list(@Req() request: { tenantId?: string; guestTableId?: string }) {
    const { tenantId, tableId } = this.tableOf(request);
    return this.service.listForTable(tenantId, tableId);
  }
}
```

`guest-requests-staff.controller.ts`:

```ts
import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID } from 'class-validator';
import { GuestRequestsService } from './guest-requests.service';

class ListGuestRequestsQueryDto {
  @IsUUID()
  locationId!: string;

  // Only open requests are listed; the param is accepted so the documented
  // `?status=open` URL validates.
  @IsOptional()
  @IsIn(['open'])
  status?: 'open';
}

type StaffRequest = { tenantId?: string; employeeId?: string; guestTableId?: string };

@ApiTags('guest-requests')
@Controller('guest-requests')
export class GuestRequestsStaffController {
  constructor(private readonly service: GuestRequestsService) {}

  /**
   * The QR guest is a real employee of the tenant ("QR-GUEST"), so its token
   * passes every tenant guard. The guestTableId claim is what tells it apart.
   * Without this check a guest could list and acknowledge every table's requests.
   */
  private staffOf(request: StaffRequest) {
    if (request?.guestTableId) {
      throw new ForbiddenException('Gost nema pristup zahtevima osoblja.');
    }
    if (!request?.tenantId || !request.employeeId) {
      throw new BadRequestException('Nedostaje tenant u zahtevu.');
    }
    return { tenantId: request.tenantId, employeeId: request.employeeId };
  }

  @Get()
  @ApiOperation({ summary: 'Open guest requests at a location, oldest first' })
  async list(@Query() query: ListGuestRequestsQueryDto, @Req() request: StaffRequest) {
    const { tenantId } = this.staffOf(request);
    return this.service.listOpenForLocation(tenantId, query.locationId);
  }

  @Post(':id/acknowledge')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Take a guest request (single winner)' })
  @ApiResponse({ status: 409, description: 'Zahtev je već preuzet' })
  async acknowledge(@Param('id', ParseUUIDPipe) id: string, @Req() request: StaffRequest) {
    const { tenantId, employeeId } = this.staffOf(request);
    return this.service.acknowledge(tenantId, id, employeeId);
  }
}
```

`guest-requests.module.ts`:

```ts
import { Module } from '@nestjs/common';
import { GuestRequestsService } from './guest-requests.service';
import { GuestRequestsEventsService } from './guest-requests-events.service';
import { GuestRequestsGuestController } from './guest-requests-guest.controller';
import { GuestRequestsStaffController } from './guest-requests-staff.controller';

// Imports nothing: KdsModule imports THIS module for the events service, so the
// dependency runs one way only.
@Module({
  controllers: [GuestRequestsGuestController, GuestRequestsStaffController],
  providers: [GuestRequestsService, GuestRequestsEventsService],
  exports: [GuestRequestsEventsService],
})
export class GuestRequestsModule {}
```

In `src/app.module.ts`, add `import { GuestRequestsModule } from './modules/guest-requests/guest-requests.module';` next to the `GuestModule` import (line 15), and `GuestRequestsModule,` after `GuestModule,` (line 83).

- [ ] **Step 5: Run the tests**

Run: `npx jest src/modules/guest-requests` → PASS (6 tests).
Run: `node ./test/postgres/run-tier.js --config ./test/jest-postgres.config.js --runInBand guest-requests` → PASS on PGlite, except the "acknowledge under real concurrency" block, which errors in `beforeAll` by design.
Run the concurrency block against the real local server (CLAUDE.md "What this machine can and cannot do"). First apply 0031 to the migrated database: `psql "postgres://postgres:postgres@localhost:5432/<migrated-db>" -f src/database/migrations/0031_guest_requests.sql`. Then:
`$env:DATABASE_URL="postgres://postgres:postgres@localhost:5432/<migrated-db>"; node ./test/postgres/run-tier.js --config ./test/jest-postgres.config.js --runInBand guest-requests`
`<migrated-db>` is the database used to prove the tier on 2026-09-22. List it with `psql -U postgres -l`, and ask the user if it is not obvious.
Expected: all PASS. If the real server is unavailable, report the concurrency tests as **written, not run**. Never claim they passed.

- [ ] **Step 6: Mutation checks**

- Remove `eq(schema.guestRequests.status, 'open')` from the `acknowledge` UPDATE. Expect "a second acknowledge gets 409" and the concurrency test to FAIL.
- Remove the `if (request?.guestTableId)` throw in `staffOf`. Expect "rejects a guest principal on both routes" to FAIL.
- Replace `tableId: request.guestTableId` with `tableId: (body as any).tableId ?? request.guestTableId` in `create`. Expect "takes tenant and table from the token" to FAIL. Revert.

- [ ] **Step 7: Run the whole cloud-api unit suite and the scoping hook controls**

Run: `npx jest` → PASS.
Run from the repo root: `node .claude/hooks/run-cases.mjs .claude/hooks/check-tenant-scoping.mjs .claude/hooks/check-tenant-scoping.cases.json` → all cases pass.

- [ ] **Step 8: Commit**

```bash
git add apps/cloud-api/src/modules/guest-requests apps/cloud-api/src/app.module.ts apps/cloud-api/test/postgres/guest-requests.postgres.spec.ts
git commit -m "Add guest and staff guest-request endpoints with single-winner acknowledge

Acknowledge is a conditional UPDATE, so two waiters racing get exactly one
winner and a 409 for the other. Staff routes refuse the QR-guest token, which
is otherwise a valid tenant token.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: WS push — `guest-requests:subscribe`, created/acknowledged broadcasts

**Files:**

- Modify: `apps/cloud-api/src/modules/kds/kds.gateway.ts:5-7,33-46,109-123,152,254,276-280` (plus the new method at the end)
- Modify: `apps/cloud-api/src/modules/kds/kds.module.ts:14`
- Modify: `apps/cloud-api/src/modules/auth/auth.controller.ts:148-153` (ws-ticket refuses a guest)
- Test: `apps/cloud-api/src/modules/kds/kds.gateway.guest-requests.spec.ts`, `apps/cloud-api/src/modules/auth/auth.ws-ticket-guest.spec.ts`

**Interfaces:**

- Consumes: `GuestRequestsEventsService.onCreated/onAcknowledged`, `GuestRequestEvent`.
- Produces WS protocol: client → `{ type: 'guest-requests:subscribe', payload: { locationId } }`; server → `{ type: 'guest-request:created' | 'guest-request:acknowledged', payload: GuestRequestView }` (Dates serialize to ISO strings).

- [ ] **Step 1: Write the failing gateway spec**

`src/modules/kds/kds.gateway.guest-requests.spec.ts`:

```ts
import { KdsGateway } from './kds.gateway';
import { KdsEventsService } from './kds-events.service';
import { GuestRequestsEventsService } from '../guest-requests/guest-requests-events.service';

function fakeSocket() {
  return { readyState: 1, send: jest.fn(), close: jest.fn(), on: jest.fn() } as any;
}

describe('KdsGateway guest-request push', () => {
  let gateway: KdsGateway;
  let guestEvents: GuestRequestsEventsService;
  const view = {
    id: 'r1',
    locationId: 'loc-1',
    tableId: 'tb-4',
    tableLabel: 'Sto 4',
    type: 'request_bill',
    status: 'open',
    createdAt: new Date('2026-09-26T10:00:00Z'),
    acknowledgedAt: null,
    acknowledgedBy: null,
  } as const;

  beforeEach(() => {
    guestEvents = new GuestRequestsEventsService();
    gateway = new KdsGateway(
      { verifyAccessToken: jest.fn(), verifyWsTicket: jest.fn() } as any,
      {} as any,
      new KdsEventsService(),
      {} as any,
      guestEvents
    );
    gateway.onModuleInit();
  });

  function connect(state: Record<string, unknown>) {
    const socket = fakeSocket();
    (gateway as any).clients.set(socket, state);
    return socket;
  }

  async function subscribe(socket: any, locationId: string) {
    await (gateway as any).onMessage(
      socket,
      JSON.stringify({ type: 'guest-requests:subscribe', payload: { locationId } })
    );
  }

  it('pushes created and acknowledged to subscribers of that tenant + location only', async () => {
    const mine = connect({ tenantId: 't1', employeeId: 'e1', isGuest: false });
    const otherLocation = connect({ tenantId: 't1', employeeId: 'e2', isGuest: false });
    const otherTenant = connect({ tenantId: 't2', employeeId: 'e3', isGuest: false });
    const notSubscribed = connect({ tenantId: 't1', employeeId: 'e4', isGuest: false });
    await subscribe(mine, 'loc-1');
    await subscribe(otherLocation, 'loc-2');
    await subscribe(otherTenant, 'loc-1');

    guestEvents.emitCreated({ tenantId: 't1', request: view as any });
    guestEvents.emitAcknowledged({
      tenantId: 't1',
      request: { ...view, status: 'acknowledged' } as any,
    });

    const sent = mine.send.mock.calls.map((c: any[]) => JSON.parse(c[0]));
    expect(sent.map((m: any) => m.type)).toEqual([
      'guest-request:created',
      'guest-request:acknowledged',
    ]);
    expect(sent[0].payload).toMatchObject({ id: 'r1', tableLabel: 'Sto 4', type: 'request_bill' });
    expect(sent[0].payload).not.toHaveProperty('tenantId');
    expect(otherLocation.send).not.toHaveBeenCalled();
    expect(otherTenant.send).not.toHaveBeenCalled();
    expect(notSubscribed.send).not.toHaveBeenCalled();
  });

  it('ignores guest-requests:subscribe from a QR-guest socket', async () => {
    const guest = connect({ tenantId: 't1', employeeId: 'qr', isGuest: true });
    await subscribe(guest, 'loc-1');
    guestEvents.emitCreated({ tenantId: 't1', request: view as any });
    expect(guest.send).not.toHaveBeenCalled();
  });

  it('marks a socket authenticated with a guest token as a guest', async () => {
    const auth = (gateway as any).authTokenService;
    auth.verifyAccessToken.mockReturnValue({
      employeeId: 'qr',
      tenantId: 't1',
      tokenType: 'access',
      jti: 'j',
      guestTableId: 'tb-4',
    });
    const socket = fakeSocket();
    (gateway as any).pending.set(
      socket,
      setTimeout(() => undefined, 10_000)
    );
    await (gateway as any).onMessage(
      socket,
      JSON.stringify({ type: 'auth', payload: { token: 'guest-token' } })
    );
    expect((gateway as any).clients.get(socket)).toMatchObject({ isGuest: true });
  });
});
```

`src/modules/auth/auth.ws-ticket-guest.spec.ts`:

```ts
import { ForbiddenException } from '@nestjs/common';
import { AuthController } from './auth.controller';

describe('POST /auth/ws-ticket for a QR guest', () => {
  it('refuses a guest principal and never issues a ticket', async () => {
    const tokens = { issueWsTicket: jest.fn() };
    const controller = Object.create(AuthController.prototype) as AuthController;
    (controller as any).authTokenService = tokens;
    await expect(
      controller.issueWsTicket({ employeeId: 'qr', tenantId: 't1', guestTableId: 'tb-4' })
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(tokens.issueWsTicket).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run and confirm failure**

Run: `npx jest src/modules/kds/kds.gateway.guest-requests.spec.ts src/modules/auth/auth.ws-ticket-guest.spec.ts`
Expected: FAIL. The gateway constructor takes 4 arguments and no push is sent. The ws-ticket call resolves instead of rejecting.

- [ ] **Step 3: Implement the gateway changes**

Imports (after line 7):

```ts
import { GuestRequestsEventsService } from '../guest-requests/guest-requests-events.service';
import type { GuestRequestEvent } from '../guest-requests/guest-requests.types';
import type { AccessTokenPayload, WsTicketPayload } from '../auth/auth-token.service';
```

Add to `ClientState` (after `orderReadyLocationId?: string;`):

```ts
  /**
   * Set by `guest-requests:subscribe` — a POS till that wants "guest calls the
   * waiter / asks for the bill" pushes for its location. Independent of the two
   * subscriptions above.
   */
  guestRequestsLocationId?: string;
  /**
   * True when the socket authenticated with a QR-guest session token (it carries
   * guestTableId). A guest is a real employee of the tenant, so without this flag
   * it could subscribe to every table's requests at the location.
   */
  isGuest: boolean;
```

Add `guest-requests:subscribe` and the two server messages to the protocol doc comment below the `order-ready` lines (≈ line 67):

```ts
 *   client -> server: { type: 'guest-requests:subscribe', payload: { locationId } }   (staff only)
 *   server -> client: { type: 'guest-request:created' | 'guest-request:acknowledged', payload: <GuestRequestView> }
```

Constructor (lines 109-114) gains a fifth parameter, and `onModuleInit` gains two listeners:

```ts
  constructor(
    private readonly authTokenService: AuthTokenService,
    private readonly kdsService: KdsService,
    private readonly kdsEvents: KdsEventsService,
    private readonly proxyIdentity: ProxyIdentityService,
    private readonly guestRequestEvents: GuestRequestsEventsService
  ) {}

  onModuleInit(): void {
    this.kdsEvents.onBoardChanged((event) => {
      void this.broadcastBoardChanged(event);
    });
    this.kdsEvents.onOrderReady((event) => {
      this.broadcastOrderReady(event);
    });
    this.guestRequestEvents.onCreated((event) => {
      this.broadcastGuestRequest('guest-request:created', event);
    });
    this.guestRequestEvents.onAcknowledged((event) => {
      this.broadcastGuestRequest('guest-request:acknowledged', event);
    });
  }
```

Add a private helper (next to `sendTo`) and use it at line 152 and line 254 instead of the two inline `{ tenantId, employeeId }` literals:

```ts
  private stateFor(decoded: AccessTokenPayload | WsTicketPayload): ClientState {
    return {
      tenantId: decoded.tenantId,
      employeeId: decoded.employeeId,
      isGuest: 'guestTableId' in decoded && typeof decoded.guestTableId === 'string',
    };
  }
```

Line 152 becomes `this.clients.set(client, this.stateFor(decoded));`. Line 254 becomes `this.clients.set(client, this.stateFor(decoded));`.

Replace the `order-ready:subscribe` block (lines 276-280) with:

```ts
if (msg.type === 'order-ready:subscribe') {
  const payload = (msg.payload ?? {}) as { locationId?: unknown };
  if (typeof payload.locationId !== 'string') return;
  state.orderReadyLocationId = payload.locationId;
  return;
}

if (msg.type === 'guest-requests:subscribe') {
  // Staff only. The locationId is client-chosen, but broadcasts also match on
  // the token's tenantId, so naming another tenant's location yields nothing.
  if (state.isGuest) return;
  const payload = (msg.payload ?? {}) as { locationId?: unknown };
  if (typeof payload.locationId !== 'string') return;
  state.guestRequestsLocationId = payload.locationId;
}
```

Append the broadcast method before the class's closing brace:

```ts
  /**
   * Push a guest request change to every staff socket subscribed to its tenant +
   * location. Best-effort like broadcastOrderReady. pos-web also re-reads
   * GET /guest-requests every 15 s, so a push lost to a dropped socket is
   * recovered within that interval.
   */
  broadcastGuestRequest(
    type: 'guest-request:created' | 'guest-request:acknowledged',
    event: GuestRequestEvent
  ): void {
    for (const [client, state] of this.clients.entries()) {
      if (
        !state.isGuest &&
        state.tenantId === event.tenantId &&
        state.guestRequestsLocationId === event.request.locationId
      ) {
        this.sendTo(client, type, event.request);
      }
    }
  }
```

`kds.module.ts`: add `import { GuestRequestsModule } from '../guest-requests/guest-requests.module';` and change line 14 to `imports: [AuthModule, NotificationsModule, GuestRequestsModule],`.

`auth.controller.ts` lines 148-153: add `ForbiddenException` to its `@nestjs/common` import, then:

```ts
  @Post('ws-ticket')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async issueWsTicket(@Req() request: any) {
    // A ticket carries only employee + tenant, so exchanging a QR-guest token for
    // one would launder away the guestTableId claim and let the guest pass as staff
    // on /ws/kds. Guests have no WebSocket use at all (they poll).
    if (request.guestTableId) {
      throw new ForbiddenException('Gost ne može otvoriti vezu osoblja.');
    }
    return this.authTokenService.issueWsTicket(request.employeeId, request.tenantId);
  }
```

- [ ] **Step 4: Run the new specs plus the existing gateway e2e spec**

Run: `npx jest src/modules/kds src/modules/auth` → PASS.
Run: `npx jest --config ./test/jest-e2e.json kds.gateway` → PASS. This proves the constructor change did not break the real-WS spec. If that spec builds the gateway through a testing module that lacks `GuestRequestsEventsService`, add `GuestRequestsEventsService` to its `providers` array.

- [ ] **Step 5: Mutation checks**

- Drop `state.tenantId === event.tenantId &&` from `broadcastGuestRequest`. Expect the "other tenant" assertion to FAIL.
- Drop `if (state.isGuest) return;`. Expect "ignores guest-requests:subscribe from a QR-guest socket" to FAIL.
- Drop the ws-ticket guest check. Expect `auth.ws-ticket-guest.spec.ts` to FAIL.

- [ ] **Step 6: Commit**

```bash
git add apps/cloud-api/src/modules/kds/kds.gateway.ts apps/cloud-api/src/modules/kds/kds.module.ts apps/cloud-api/src/modules/kds/kds.gateway.guest-requests.spec.ts apps/cloud-api/src/modules/auth/auth.controller.ts apps/cloud-api/src/modules/auth/auth.ws-ticket-guest.spec.ts apps/cloud-api/test
git commit -m "Push guest requests to subscribed POS tills over /ws/kds

A third independent subscription on the existing gateway. Guest sockets can
neither subscribe nor obtain a staff ws-ticket.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: guest-web — the two buttons, status and retry

**Files:**

- Modify: `apps/guest-web/package.json` (scripts + devDependencies)
- Create: `apps/guest-web/vitest.config.ts`
- Create: `apps/guest-web/src/stores/guestRequests.ts`, `apps/guest-web/src/stores/guestRequests.test.ts`
- Create: `apps/guest-web/src/components/GuestRequestBar.tsx`; modify `apps/guest-web/src/components/index.ts`
- Modify: `apps/guest-web/src/routes/MenuPage.tsx:3,137,311` (import + render the bar)
- Modify: `apps/guest-web/src/styles/index.css` (append)

**Interfaces:**

- Consumes: `POST /guest/requests {type}` and `GET /guest/requests` (Task 2) through `apiClient` (`src/api/client.ts`, which sets the Bearer header).
- Produces: `useGuestRequestStore`, `phaseOf(state, type)`, `buttonLabel(type, phase)`, `hasOpenRequest(state)`, `GUEST_REQUEST_ERROR`.

- [ ] **Step 1: Add the test runner**

In `apps/guest-web/package.json` add the script `"test": "vitest run"`, and add these devDependencies: `"jsdom": "^24.1.1"`, `"vitest": "^1.6.0"` (the versions pos-web uses). Then run `pnpm install` from the repo root. Do not pass `--force` (see CLAUDE.local.md).

`apps/guest-web/vitest.config.ts`:

```ts
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@': path.resolve(__dirname, './src') } },
  test: { environment: 'jsdom', globals: false, css: false },
});
```

- [ ] **Step 2: Write the failing store test**

`apps/guest-web/src/stores/guestRequests.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';

vi.mock('@/api/client', () => ({ apiClient: { get: vi.fn(), post: vi.fn() } }));

import { apiClient } from '@/api/client';
import { useSessionStore } from '@/stores/session';
import {
  GUEST_REQUEST_ERROR,
  buttonLabel,
  hasOpenRequest,
  phaseOf,
  useGuestRequestStore,
} from './guestRequests';

const post = apiClient.post as unknown as ReturnType<typeof vi.fn>;
const get = apiClient.get as unknown as ReturnType<typeof vi.fn>;

function httpError(status: number) {
  return new AxiosError('x', 'ERR', undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: {},
  });
}

const row = (over: Record<string, unknown>) => ({
  id: 'r1',
  type: 'call_waiter',
  status: 'open',
  createdAt: '2026-09-26T10:00:00Z',
  acknowledgedAt: null,
  ...over,
});

describe('guest request store', () => {
  beforeEach(() => {
    useGuestRequestStore.getState().reset();
    post.mockReset();
    get.mockReset();
  });

  it('idle -> open after a successful tap, with the per-type labels', async () => {
    post.mockResolvedValue(row({}));
    expect(
      buttonLabel('call_waiter', phaseOf(useGuestRequestStore.getState(), 'call_waiter'))
    ).toBe('🔔 Pozovi konobara');
    await useGuestRequestStore.getState().send('call_waiter');
    const s = useGuestRequestStore.getState();
    expect(post).toHaveBeenCalledWith('/guest/requests', { type: 'call_waiter' });
    expect(phaseOf(s, 'call_waiter')).toBe('open');
    expect(buttonLabel('call_waiter', 'open')).toBe('Konobar je pozvan ✓');
    expect(buttonLabel('request_bill', 'open')).toBe('Račun je zatražen ✓');
    expect(phaseOf(s, 'request_bill')).toBe('idle');
    expect(hasOpenRequest(s)).toBe(true);
  });

  it('refresh picks the newest row per type and shows "Konobar dolazi" when acknowledged', async () => {
    get.mockResolvedValue([
      row({
        id: 'new',
        status: 'acknowledged',
        acknowledgedAt: '2026-09-26T10:05:00Z',
        createdAt: '2026-09-26T10:04:00Z',
      }),
      row({
        id: 'old',
        status: 'acknowledged',
        createdAt: '2026-09-26T09:00:00Z',
        acknowledgedAt: '2026-09-26T09:01:00Z',
      }),
    ]);
    await useGuestRequestStore.getState().refresh();
    const s = useGuestRequestStore.getState();
    expect(s.latest.call_waiter?.id).toBe('new');
    expect(phaseOf(s, 'call_waiter')).toBe('acknowledged');
    expect(buttonLabel('call_waiter', 'acknowledged')).toBe('Konobar dolazi');
    expect(hasOpenRequest(s)).toBe(false);
  });

  it('a network or 5xx failure shows the retry message and leaves the button usable', async () => {
    post.mockRejectedValueOnce(httpError(503));
    await useGuestRequestStore.getState().send('request_bill');
    const s = useGuestRequestStore.getState();
    expect(s.errors.request_bill).toBe(GUEST_REQUEST_ERROR);
    expect(phaseOf(s, 'request_bill')).toBe('idle');

    post.mockResolvedValueOnce(row({ type: 'request_bill' }));
    await useGuestRequestStore.getState().send('request_bill');
    expect(useGuestRequestStore.getState().errors.request_bill).toBeUndefined();
  });

  it('an expired guest token (401) clears the session so the re-scan screen shows', async () => {
    useSessionStore.getState().setSession({ accessToken: 'x' } as any);
    post.mockRejectedValueOnce(httpError(401));
    await useGuestRequestStore.getState().send('call_waiter');
    expect(useSessionStore.getState().session).toBeNull();
  });

  it('a failed refresh keeps the last known state', async () => {
    post.mockResolvedValue(row({}));
    await useGuestRequestStore.getState().send('call_waiter');
    get.mockRejectedValueOnce(httpError(502));
    await useGuestRequestStore.getState().refresh();
    expect(phaseOf(useGuestRequestStore.getState(), 'call_waiter')).toBe('open');
  });
});
```

- [ ] **Step 3: Run and confirm failure**

Run (from `apps/guest-web`): `npx vitest run src/stores/guestRequests.test.ts`
Expected: FAIL, "Failed to resolve import './guestRequests'".

- [ ] **Step 4: Implement the store**

`apps/guest-web/src/stores/guestRequests.ts`:

```ts
import { create } from 'zustand';
import axios from 'axios';
import { apiClient } from '@/api/client';
import { useSessionStore } from '@/stores/session';

export type GuestRequestType = 'call_waiter' | 'request_bill';
export type ButtonPhase = 'idle' | 'sending' | 'open' | 'acknowledged';

export interface GuestRequestRow {
  id: string;
  type: GuestRequestType;
  status: 'open' | 'acknowledged';
  createdAt: string;
  acknowledgedAt: string | null;
}

export const GUEST_REQUEST_ERROR = 'Nije uspelo — pokušajte ponovo';

interface GuestRequestState {
  latest: Partial<Record<GuestRequestType, GuestRequestRow>>;
  sending: Partial<Record<GuestRequestType, boolean>>;
  errors: Partial<Record<GuestRequestType, string>>;
  send: (type: GuestRequestType) => Promise<void>;
  refresh: () => Promise<void>;
  reset: () => void;
}

function isUnauthorized(err: unknown): boolean {
  return axios.isAxiosError(err) && err.response?.status === 401;
}

export const useGuestRequestStore = create<GuestRequestState>((set, get) => ({
  latest: {},
  sending: {},
  errors: {},

  send: async (type) => {
    if (get().sending[type]) return;
    set({
      sending: { ...get().sending, [type]: true },
      errors: { ...get().errors, [type]: undefined },
    });
    try {
      const row = await apiClient.post<GuestRequestRow>('/guest/requests', { type });
      set({ latest: { ...get().latest, [type]: row } });
    } catch (err) {
      // An expired session goes back through the same re-scan screen as every other guest
      // call (MenuPage redirects to "/" once the session is gone). Anything else, whether
      // offline, a timeout or a 5xx, is retryable from the same button.
      if (isUnauthorized(err)) useSessionStore.getState().clearSession();
      else set({ errors: { ...get().errors, [type]: GUEST_REQUEST_ERROR } });
    } finally {
      set({ sending: { ...get().sending, [type]: false } });
    }
  },

  refresh: async () => {
    try {
      // Server orders newest first, so the first row of each type is the current one.
      const rows = await apiClient.get<GuestRequestRow[]>('/guest/requests');
      const latest: Partial<Record<GuestRequestType, GuestRequestRow>> = {};
      for (const row of rows) if (!latest[row.type]) latest[row.type] = row;
      set({ latest });
    } catch (err) {
      // A missed poll must not flip "pozvan" back to idle; the next one retries.
      if (isUnauthorized(err)) useSessionStore.getState().clearSession();
    }
  },

  reset: () => set({ latest: {}, sending: {}, errors: {} }),
}));

export function phaseOf(
  state: Pick<GuestRequestState, 'latest' | 'sending'>,
  type: GuestRequestType
): ButtonPhase {
  if (state.sending[type]) return 'sending';
  const row = state.latest[type];
  if (!row) return 'idle';
  return row.status === 'open' ? 'open' : 'acknowledged';
}

export function hasOpenRequest(state: Pick<GuestRequestState, 'latest'>): boolean {
  return Object.values(state.latest).some((row) => row?.status === 'open');
}

export function buttonLabel(type: GuestRequestType, phase: ButtonPhase): string {
  if (phase === 'sending') return 'Šaljem…';
  if (phase === 'open')
    return type === 'call_waiter' ? 'Konobar je pozvan ✓' : 'Račun je zatražen ✓';
  if (phase === 'acknowledged') return 'Konobar dolazi';
  return type === 'call_waiter' ? '🔔 Pozovi konobara' : '🧾 Zatraži račun';
}
```

- [ ] **Step 5: Run the store test**

Run: `npx vitest run src/stores/guestRequests.test.ts` → PASS (5 tests).

- [ ] **Step 6: Mutation checks**

- In `refresh`, replace `if (!latest[row.type])` with an unconditional assignment. Expect "picks the newest row per type" to FAIL.
- Remove the `else` on the error branch (always set the error, even on 401). The 401 test still passes, so this mutation is not caught. Instead, remove `useSessionStore.getState().clearSession()` from `send`. Expect "expired guest token (401)" to FAIL.

- [ ] **Step 7: The bar component, wiring and styles**

`apps/guest-web/src/components/GuestRequestBar.tsx`:

```tsx
import { useEffect } from 'react';
import {
  buttonLabel,
  hasOpenRequest,
  phaseOf,
  useGuestRequestStore,
  type GuestRequestType,
} from '@/stores/guestRequests';

const TYPES: GuestRequestType[] = ['call_waiter', 'request_bill'];
const POLL_MS = 10_000;

/**
 * Sticky footer with the two guest-request buttons. Guests have no WebSocket, so
 * status comes from polling, and only while a request is open, which is the
 * only time the answer can change without the guest doing anything.
 */
export function GuestRequestBar() {
  const state = useGuestRequestStore();
  const anyOpen = hasOpenRequest(state);

  useEffect(() => {
    void useGuestRequestStore.getState().refresh();
  }, []);

  useEffect(() => {
    if (!anyOpen) return;
    const timer = setInterval(() => void useGuestRequestStore.getState().refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [anyOpen]);

  return (
    <div className="guest-request-bar" role="group" aria-label="Pozovite osoblje">
      {TYPES.map((type) => {
        const phase = phaseOf(state, type);
        const error = state.errors[type];
        return (
          <div key={type} className="guest-request-slot">
            <button
              type="button"
              className={`guest-request-button guest-request-button--${phase}`}
              disabled={phase === 'sending' || phase === 'open'}
              onClick={() => void state.send(type)}
              aria-live="polite"
            >
              {buttonLabel(type, phase)}
            </button>
            {error && (
              <p className="guest-request-error" role="alert">
                {error}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}
```

`apps/guest-web/src/components/index.ts`: add `export { GuestRequestBar } from './GuestRequestBar';`.

`MenuPage.tsx`: change line 3 to `import { CategoryIcon, GuestRequestBar, Logo } from '@/components';`. Change line 137 to `<div className="guest-screen guest-screen--with-requests">`. Insert `<GuestRequestBar />` right before the closing `</div>` of `.guest-screen` (line 311, after the `{cartOpen && ...}` block).

Append to `apps/guest-web/src/styles/index.css`:

```css
/* ── Guest requests: sticky footer (feature #4) ─────────────────────────── */
.guest-request-bar {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 20;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--spacing-sm);
  padding: var(--spacing-sm) var(--spacing-md) calc(var(--spacing-sm) + env(safe-area-inset-bottom));
  background: var(--color-bg-secondary);
  border-top: 1px solid var(--color-border);
}

.guest-request-slot {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
}

.guest-request-button {
  min-height: 48px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--color-border-strong);
  background: var(--color-bg-primary);
  color: var(--color-text-primary);
  font: 600 var(--font-size-sm) var(--font-family);
  transition:
    transform var(--duration-press) var(--ease-out),
    background-color var(--duration-fast) var(--ease-out);
}

.guest-request-button:active:not(:disabled) {
  transform: scale(0.97);
}

.guest-request-button--open,
.guest-request-button--sending {
  background: var(--color-accent-soft);
  border-color: var(--color-accent);
  color: var(--color-accent-fill);
}

.guest-request-button--acknowledged {
  background: var(--color-accent-fill);
  border-color: var(--color-accent-fill);
  color: #fff;
}

.guest-request-error {
  margin: 0;
  font-size: var(--font-size-xs);
  color: var(--color-danger);
  text-align: center;
}

/* Lift the floating cart pill and the scroll padding above the footer. */
.guest-screen--with-requests {
  padding-bottom: calc(var(--spacing-2xl) + 110px + 72px);
}

.guest-screen--with-requests .cart-pill {
  bottom: calc(var(--spacing-lg) + 72px);
}

@media (prefers-reduced-motion: reduce) {
  .guest-request-button {
    transition: none;
  }
  .guest-request-button:active:not(:disabled) {
    transform: none;
  }
}
```

- [ ] **Step 8: Typecheck and test**

Run (from `apps/guest-web`): `npx tsc --noEmit` → no errors; `npx vitest run` → PASS.

- [ ] **Step 9: Commit**

```bash
git add apps/guest-web/package.json apps/guest-web/vitest.config.ts apps/guest-web/src/stores/guestRequests.ts apps/guest-web/src/stores/guestRequests.test.ts apps/guest-web/src/components/GuestRequestBar.tsx apps/guest-web/src/components/index.ts apps/guest-web/src/routes/MenuPage.tsx apps/guest-web/src/styles/index.css pnpm-lock.yaml
git commit -m "Add call-waiter and request-bill buttons to the guest menu

Status is polled every 10 s only while a request is open. A failed tap is
retryable in place, and an expired session falls back to the re-scan flow.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: pos-web — open-request store, WS feed, 15 s refresh

**Files:**

- Create: `apps/pos-web/src/stores/guestRequests.ts`, `apps/pos-web/src/stores/guestRequests.test.ts`
- Modify: `apps/pos-web/src/stores/notifications.ts` (+ `notifications.test.ts`): toast action + key
- Create: `apps/pos-web/src/utils/chime.ts`, `apps/pos-web/src/hooks/useGuestRequestsRefresh.ts`
- Modify: `apps/pos-web/src/hooks/useOrderReadyNotifications.ts:47-64`
- Modify: `apps/pos-web/src/App.tsx:77-79`

**Interfaces:**

- Consumes: `GET /guest-requests?locationId=&status=open`, `POST /guest-requests/:id/acknowledge` (Task 2); WS messages from Task 3.
- Produces: `useGuestRequestsStore` with `open: Record<string, GuestRequest>`, `receiveCreated(r) → boolean`, `receiveAcknowledged(id)`, `applySnapshot(list, startedAt) → GuestRequest[]`, `refresh(locationId) → Promise<GuestRequest[]>`, `acknowledge(id) → Promise<AcknowledgeResult>`, `reset()`. Also `guestRequestMessage(r)`, `openRequestsSorted(open)`, `announceGuestRequest(r)` and `guestRequestToastKey(id)`.
- Produces: `addToast(message, options?: { key?: string; action?: ToastAction })`, `removeToastsByKey(key)`, `ToastAction { label: string; run: () => Promise<unknown> | void }`.

- [ ] **Step 1: Write the failing store tests**

`apps/pos-web/src/stores/guestRequests.test.ts`:

```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';

vi.mock('@/api/client', () => ({ apiClient: { get: vi.fn(), post: vi.fn() } }));

import { apiClient } from '@/api/client';
import {
  guestRequestMessage,
  openRequestsSorted,
  useGuestRequestsStore,
  type GuestRequest,
} from './guestRequests';

const get = apiClient.get as unknown as ReturnType<typeof vi.fn>;
const post = apiClient.post as unknown as ReturnType<typeof vi.fn>;

const req = (id: string, over: Partial<GuestRequest> = {}): GuestRequest => ({
  id,
  locationId: 'loc-1',
  tableId: `tb-${id}`,
  tableLabel: 'Sto 4',
  type: 'call_waiter',
  status: 'open',
  createdAt: '2026-09-26T10:00:00Z',
  ...over,
});

function httpError(status: number) {
  return new AxiosError('x', 'ERR', undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: {},
  });
}

describe('guest requests store (pos-web)', () => {
  beforeEach(() => {
    useGuestRequestsStore.getState().reset();
    get.mockReset();
    post.mockReset();
  });

  it('formats the toast text per type', () => {
    expect(guestRequestMessage(req('a', { type: 'request_bill' }))).toBe('Sto 4 — traži račun');
    expect(guestRequestMessage(req('a'))).toBe('Sto 4 — poziva konobara');
  });

  it('announces a pushed request once, even if pushed twice or seen again by refresh', () => {
    const s = useGuestRequestsStore.getState();
    expect(s.receiveCreated(req('a'))).toBe(true);
    expect(useGuestRequestsStore.getState().receiveCreated(req('a'))).toBe(false);
    expect(useGuestRequestsStore.getState().applySnapshot([req('a')], Date.now())).toEqual([]);
    expect(Object.keys(useGuestRequestsStore.getState().open)).toEqual(['a']);
  });

  it('refresh announces requests the socket missed and drops ones no longer open', () => {
    useGuestRequestsStore.getState().receiveCreated(req('gone'));
    const started = Date.now() + 1; // "gone" was received before this refresh started
    const fresh = useGuestRequestsStore.getState().applySnapshot([req('missed')], started);
    expect(fresh.map((r) => r.id)).toEqual(['missed']);
    expect(Object.keys(useGuestRequestsStore.getState().open)).toEqual(['missed']);
  });

  it('snapshot does not resurrect a request acknowledged while the refresh was in flight', () => {
    const started = Date.now();
    useGuestRequestsStore.getState().receiveCreated(req('a'));
    useGuestRequestsStore.getState().receiveAcknowledged('a');
    useGuestRequestsStore.getState().applySnapshot([req('a')], started);
    expect(useGuestRequestsStore.getState().open).toEqual({});
  });

  it('snapshot keeps a request pushed after the refresh started', () => {
    const started = Date.now() - 1;
    useGuestRequestsStore.getState().receiveCreated(req('late'));
    useGuestRequestsStore.getState().applySnapshot([], started);
    expect(Object.keys(useGuestRequestsStore.getState().open)).toEqual(['late']);
  });

  it('refresh() calls the location-scoped endpoint', async () => {
    get.mockResolvedValue([req('a')]);
    const fresh = await useGuestRequestsStore.getState().refresh('loc-1');
    expect(get).toHaveBeenCalledWith('/guest-requests', {
      params: { locationId: 'loc-1', status: 'open' },
    });
    expect(fresh.map((r) => r.id)).toEqual(['a']);
  });

  it('acknowledge success and 409 both drop the badge; other failures keep it', async () => {
    useGuestRequestsStore.getState().receiveCreated(req('a'));
    useGuestRequestsStore.getState().receiveCreated(req('b'));
    useGuestRequestsStore.getState().receiveCreated(req('c'));
    post.mockResolvedValueOnce({});
    expect(await useGuestRequestsStore.getState().acknowledge('a')).toBe('acknowledged');
    post.mockRejectedValueOnce(httpError(409));
    expect(await useGuestRequestsStore.getState().acknowledge('b')).toBe('already-taken');
    post.mockRejectedValueOnce(httpError(503));
    expect(await useGuestRequestsStore.getState().acknowledge('c')).toBe('failed');
    expect(Object.keys(useGuestRequestsStore.getState().open)).toEqual(['c']);
    expect(post).toHaveBeenCalledWith('/guest-requests/a/acknowledge');
  });

  it('openRequestsSorted lists oldest first', () => {
    const list = openRequestsSorted({
      n: req('n', { createdAt: '2026-09-26T10:05:00Z' }),
      o: req('o', { createdAt: '2026-09-26T10:01:00Z' }),
    });
    expect(list.map((r) => r.id)).toEqual(['o', 'n']);
  });
});
```

Append to `apps/pos-web/src/stores/notifications.test.ts` (inside the `describe`):

```ts
it('toast sa ključem i akcijom; removeToastsByKey uklanja samo taj ključ', () => {
  const run = vi.fn();
  useNotificationStore
    .getState()
    .addToast('Sto 4 — traži račun', { key: 'k1', action: { label: 'Preuzeto', run } });
  useNotificationStore.getState().addToast('Drugi');
  const [first] = useNotificationStore.getState().toasts;
  expect(first.action?.label).toBe('Preuzeto');
  useNotificationStore.getState().removeToastsByKey('k1');
  expect(useNotificationStore.getState().toasts.map((t) => t.message)).toEqual(['Drugi']);
});
```

- [ ] **Step 2: Run and confirm failure**

Run (from `apps/pos-web`): `npx vitest run src/stores/guestRequests.test.ts src/stores/notifications.test.ts`
Expected: FAIL (missing module; `addToast` takes one argument and `removeToastsByKey` is not a function).

- [ ] **Step 3: Implement the notification store change**

Replace `apps/pos-web/src/stores/notifications.ts` with:

```ts
import { create } from 'zustand';

export interface ToastAction {
  label: string;
  run: () => Promise<unknown> | void;
}

export interface Toast {
  id: string;
  message: string;
  /** Lets a later event (e.g. a guest request taken on another till) retract this toast. */
  key?: string;
  action?: ToastAction;
}

interface NotificationState {
  toasts: Toast[];
  addToast: (message: string, options?: { key?: string; action?: ToastAction }) => void;
  removeToast: (id: string) => void;
  removeToastsByKey: (key: string) => void;
}

/** How long a toast stays visible before it auto-dismisses. */
const AUTO_DISMISS_MS = 8000;

/**
 * Minimal toast store for non-blocking notifications: the KDS "order ready for
 * pickup" ping (useOrderReadyNotifications.ts) and guest requests
 * (stores/guestRequests.ts), which also carry a „Preuzeto“ action.
 */
export const useNotificationStore = create<NotificationState>((set, get) => ({
  toasts: [],

  addToast: (message, options) => {
    const id =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    set({ toasts: [...get().toasts, { id, message, key: options?.key, action: options?.action }] });
    setTimeout(() => get().removeToast(id), AUTO_DISMISS_MS);
  },

  removeToast: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),

  removeToastsByKey: (key) => set({ toasts: get().toasts.filter((t) => t.key !== key) }),
}));
```

- [ ] **Step 4: Implement the guest-requests store, the chime and the announce helper**

`apps/pos-web/src/utils/chime.ts`:

```ts
/**
 * Short two-note chime for a new guest request. Best-effort: browsers block
 * audio before the first user gesture, and a till always has had one (the PIN
 * login). Any failure is swallowed because the toast and badge still show.
 */
export function playChime(): void {
  try {
    const Ctx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const now = ctx.currentTime;
    [880, 1320].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, now + i * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.2, now + i * 0.14 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.14 + 0.25);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now + i * 0.14);
      osc.stop(now + i * 0.14 + 0.3);
    });
    setTimeout(() => void ctx.close(), 800);
  } catch {
    // No audio is acceptable; the visual cues carry the notification.
  }
}
```

`apps/pos-web/src/stores/guestRequests.ts`:

```ts
import { create } from 'zustand';
import axios from 'axios';
import { apiClient } from '@/api/client';
import { useNotificationStore } from '@/stores/notifications';
import { playChime } from '@/utils/chime';

export type GuestRequestType = 'call_waiter' | 'request_bill';

export interface GuestRequest {
  id: string;
  locationId: string;
  tableId: string;
  tableLabel: string;
  type: GuestRequestType;
  status: 'open' | 'acknowledged';
  createdAt: string;
}

export type AcknowledgeResult = 'acknowledged' | 'already-taken' | 'failed';

interface GuestRequestsState {
  open: Record<string, GuestRequest>;
  /** Ids already announced on this till: a request toasts once, whichever path saw it first. */
  announced: Record<string, true>;
  /** Ids known to be taken: a refresh that was in flight when they closed must not resurrect them. */
  closed: Record<string, true>;
  /** Local receive time per open id, so a snapshot older than the push does not drop it. */
  receivedAt: Record<string, number>;
  receiveCreated: (request: GuestRequest) => boolean;
  receiveAcknowledged: (id: string) => void;
  applySnapshot: (list: GuestRequest[], startedAt: number) => GuestRequest[];
  refresh: (locationId: string) => Promise<GuestRequest[]>;
  acknowledge: (id: string) => Promise<AcknowledgeResult>;
  reset: () => void;
}

export function guestRequestMessage(r: Pick<GuestRequest, 'tableLabel' | 'type'>): string {
  return r.type === 'request_bill'
    ? `${r.tableLabel} — traži račun`
    : `${r.tableLabel} — poziva konobara`;
}

export function guestRequestToastKey(id: string): string {
  return `guest-request:${id}`;
}

export function openRequestsSorted(open: Record<string, GuestRequest>): GuestRequest[] {
  return Object.values(open).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

export const useGuestRequestsStore = create<GuestRequestsState>((set, get) => ({
  open: {},
  announced: {},
  closed: {},
  receivedAt: {},

  receiveCreated: (request) => {
    const s = get();
    if (s.closed[request.id]) return false;
    const isNew = !s.announced[request.id];
    set({
      open: { ...s.open, [request.id]: request },
      announced: { ...s.announced, [request.id]: true },
      receivedAt: { ...s.receivedAt, [request.id]: Date.now() },
    });
    return isNew;
  },

  receiveAcknowledged: (id) => {
    const { [id]: _removed, ...open } = get().open;
    set({ open, closed: { ...get().closed, [id]: true } });
  },

  /**
   * The REST list is authoritative for what was open when the request was sent,
   * with two exceptions: anything closed locally since then stays closed, and
   * anything pushed over WS after the refresh started stays open.
   */
  applySnapshot: (list, startedAt) => {
    const s = get();
    const open: Record<string, GuestRequest> = {};
    const announced = { ...s.announced };
    const receivedAt = { ...s.receivedAt };
    const fresh: GuestRequest[] = [];
    for (const r of list) {
      if (s.closed[r.id]) continue;
      open[r.id] = r;
      if (!announced[r.id]) {
        announced[r.id] = true;
        receivedAt[r.id] = Date.now();
        fresh.push(r);
      }
    }
    for (const [id, r] of Object.entries(s.open)) {
      if (!open[id] && !s.closed[id] && (s.receivedAt[id] ?? 0) >= startedAt) open[id] = r;
    }
    set({ open, announced, receivedAt });
    return fresh;
  },

  refresh: async (locationId) => {
    const startedAt = Date.now();
    const list = await apiClient.get<GuestRequest[]>('/guest-requests', {
      params: { locationId, status: 'open' },
    });
    return get().applySnapshot(list, startedAt);
  },

  acknowledge: async (id) => {
    try {
      await apiClient.post(`/guest-requests/${id}/acknowledge`);
      get().receiveAcknowledged(id);
      return 'acknowledged';
    } catch (err) {
      const status = axios.isAxiosError(err) ? err.response?.status : undefined;
      // 409: another waiter took it first. 404: it is not ours to show. Either way the
      // badge must go. Anything else keeps it so the waiter can retry.
      if (status === 409 || status === 404) {
        get().receiveAcknowledged(id);
        return 'already-taken';
      }
      return 'failed';
    }
  },

  reset: () => set({ open: {}, announced: {}, closed: {}, receivedAt: {} }),
}));

/** Toast + chime for a newly seen request. The toast's action is the confirm step. */
export function announceGuestRequest(request: GuestRequest): void {
  playChime();
  useNotificationStore.getState().addToast(guestRequestMessage(request), {
    key: guestRequestToastKey(request.id),
    action: {
      label: 'Preuzeto',
      run: async () => {
        await useGuestRequestsStore.getState().acknowledge(request.id);
        useNotificationStore.getState().removeToastsByKey(guestRequestToastKey(request.id));
      },
    },
  });
}

/** Called for a WS "acknowledged" push and after a local acknowledge. */
export function retractGuestRequest(id: string): void {
  useGuestRequestsStore.getState().receiveAcknowledged(id);
  useNotificationStore.getState().removeToastsByKey(guestRequestToastKey(id));
}
```

- [ ] **Step 5: Run the store tests**

Run: `npx vitest run src/stores` → PASS.

- [ ] **Step 6: Mutation checks**

- In `applySnapshot`, remove `if (s.closed[r.id]) continue;`. Expect "does not resurrect" to FAIL.
- Remove the `for (const [id, r] of Object.entries(s.open))` keep-loop. Expect "keeps a request pushed after the refresh started" to FAIL.
- Change `status === 409 || status === 404` to `status === 404`. Expect the acknowledge test (the `b` id stays open) to FAIL.

- [ ] **Step 7: Wire WS and refresh**

In `useOrderReadyNotifications.ts`, add these imports:

```ts
import {
  announceGuestRequest,
  retractGuestRequest,
  useGuestRequestsStore,
  type GuestRequest,
} from '@/stores/guestRequests';
```

Replace `ws.onopen`/`ws.onmessage` (lines 47-64) with:

```ts
ws.onopen = () => {
  ws.send(buildAuthMessage(ticket));
  ws.send(JSON.stringify({ type: 'order-ready:subscribe', payload: { locationId } }));
  // Same socket, independent subscription (KdsGateway ClientState).
  ws.send(JSON.stringify({ type: 'guest-requests:subscribe', payload: { locationId } }));
};
ws.onmessage = (event) => {
  try {
    const message = JSON.parse(event.data as string) as {
      type?: string;
      payload?: unknown;
    };
    if (message.type === 'guest-request:created') {
      const request = message.payload as GuestRequest;
      if (useGuestRequestsStore.getState().receiveCreated(request)) {
        announceGuestRequest(request);
      }
      return;
    }
    if (message.type === 'guest-request:acknowledged') {
      retractGuestRequest((message.payload as GuestRequest).id);
      return;
    }
    if (message.type !== 'order:ready') return;
    const payload = (message.payload ?? {}) as Partial<OrderReadyPayload>;
    const where = payload.tableDisplayName ? `${payload.tableDisplayName} — ` : '';
    addToast(`${where}Porudžbina #${payload.orderNumber ?? ''} spremna za preuzimanje`);
  } catch {
    // Ignore malformed server frames.
  }
};
```

`apps/pos-web/src/hooks/useGuestRequestsRefresh.ts`:

```ts
import { useEffect } from 'react';
import { useAuthStore } from '@/stores';
import { useCartStore } from '@/stores/cart';
import { announceGuestRequest, useGuestRequestsStore } from '@/stores/guestRequests';

const REFRESH_MS = 15_000;

/**
 * Safety net under the WS push: re-reads the location's open requests every
 * 15 s, so a dropped socket never loses a guest request. Requests first seen
 * here are announced exactly like pushed ones.
 */
export function useGuestRequestsRefresh(): void {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const resolveLocationId = useCartStore((s) => s.resolveLocationId);

  useEffect(() => {
    if (!isAuthenticated) {
      useGuestRequestsStore.getState().reset();
      return;
    }
    let stopped = false;
    const tick = async () => {
      try {
        const locationId = await resolveLocationId();
        if (stopped) return;
        const fresh = await useGuestRequestsStore.getState().refresh(locationId);
        if (!stopped) fresh.forEach(announceGuestRequest);
      } catch {
        // Next tick retries; the existing list stays on screen meanwhile.
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), REFRESH_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [isAuthenticated, resolveLocationId]);
}
```

`App.tsx` lines 77-79: add `import { useGuestRequestsRefresh } from '@/hooks/useGuestRequestsRefresh';` to the imports and call it:

```tsx
// KDS "order ready for pickup" toast (FAZA 3 §56) and guest-request pushes share
// one socket; both no-op until authenticated.
useOrderReadyNotifications();
// 15 s REST safety net for guest requests (feature #4).
useGuestRequestsRefresh();
```

- [ ] **Step 8: Typecheck and test**

Run (from `apps/pos-web`): `npx tsc --noEmit` and `npx vitest run` → both clean.

- [ ] **Step 9: Commit**

```bash
git add apps/pos-web/src/stores/guestRequests.ts apps/pos-web/src/stores/guestRequests.test.ts apps/pos-web/src/stores/notifications.ts apps/pos-web/src/stores/notifications.test.ts apps/pos-web/src/utils/chime.ts apps/pos-web/src/hooks/useGuestRequestsRefresh.ts apps/pos-web/src/hooks/useOrderReadyNotifications.ts apps/pos-web/src/App.tsx
git commit -m "Track open guest requests on the POS from WS pushes and a 15 s refresh

The refresh is the safety net for a dropped socket. Merging never resurrects a
taken request or drops one pushed mid-refresh, and each request is announced
exactly once per till.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: pos-web UI — toast action, table badge, header counter + panel

**Files:**

- Modify: `apps/pos-web/src/components/OrderReadyToast.tsx`
- Modify: `apps/pos-web/src/components/FloorPlan.tsx:1,22-32,46-51,79-96`
- Create: `apps/pos-web/src/components/GuestRequestsPanel.tsx`; modify `apps/pos-web/src/components/index.ts`
- Modify: `apps/pos-web/src/routes/TablesPage.tsx:1-6,35,131-139,216-230`
- Modify: `apps/pos-web/src/styles/index.css` (append)
- Test: `apps/pos-web/src/components/FloorPlan.test.tsx`

**Interfaces:**

- Consumes: `useGuestRequestsStore`, `openRequestsSorted`, `retractGuestRequest`, `GuestRequestType`, `ToastAction` (Task 5).
- Produces: `FloorPlan` props `requestTypesByTable?: Record<string, GuestRequestType[]>`, `onRequestsTap?: (tableId: string) => void`; `GuestRequestsPanel({ tableId, onClose })`.

- [ ] **Step 1: Write the failing FloorPlan test**

`apps/pos-web/src/components/FloorPlan.test.tsx`:

```tsx
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { FloorPlan } from './FloorPlan';
import type { VenueTable } from '@/stores';

const table = (id: string, number: number): VenueTable => ({
  id,
  areaId: 'a',
  number,
  name: null,
  capacity: 4,
  status: 'occupied',
  position: { x: number * 10, y: 0 },
  isActive: true,
});

describe('FloorPlan guest-request badge', () => {
  it('renders a labelled badge button only on tables with open requests', () => {
    const html = renderToStaticMarkup(
      <FloorPlan
        tables={[table('t4', 4), table('t5', 5)]}
        onSelect={() => undefined}
        requestTypesByTable={{ t4: ['request_bill', 'call_waiter'] }}
        onRequestsTap={() => undefined}
      />
    );
    expect(html.match(/class="floor-table-request"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Sto 4: traži račun, poziva konobara"');
    // The badge is its own button, so it stays tappable on an occupied (disabled) table.
    expect(html).toMatch(/<button type="button" class="floor-table-request"[^>]*>/);
    expect(html).not.toMatch(/class="floor-table-request"[^>]*disabled/);
  });

  it('renders no badge when there are no requests', () => {
    const html = renderToStaticMarkup(
      <FloorPlan tables={[table('t4', 4)]} onSelect={() => undefined} />
    );
    expect(html).not.toContain('floor-table-request');
  });
});
```

- [ ] **Step 2: Run and confirm failure**

Run: `npx vitest run src/components/FloorPlan.test.tsx` → FAIL (TS: unknown prop, or no badge markup).

- [ ] **Step 3: Implement the FloorPlan badge**

`FloorPlan.tsx`: change line 1 to

```ts
import type { VenueTable } from '@/stores';
import type { GuestRequestType } from '@/stores/guestRequests';

const REQUEST_TEXT: Record<GuestRequestType, string> = {
  call_waiter: 'poziva konobara',
  request_bill: 'traži račun',
};
const REQUEST_ICON: Record<GuestRequestType, string> = { call_waiter: '🔔', request_bill: '🧾' };
```

Add to `FloorPlanProps`:

```ts
  // Open guest requests per table id (feature #4). A table with any gets a pulsing badge
  // that is its own button, because the table button itself is disabled when occupied.
  requestTypesByTable?: Record<string, GuestRequestType[]>;
  onRequestsTap?: (tableId: string) => void;
```

Destructure `requestTypesByTable = {}, onRequestsTap` in the signature (lines 46-51). Inside the map, after `const dimmed = ...`, add `const requestTypes = requestTypesByTable[table.id] ?? [];`. After the `<span className="floor-table-label">` line (95), add:

```tsx
{
  requestTypes.length > 0 && (
    <button
      type="button"
      className="floor-table-request"
      onClick={() => onRequestsTap?.(table.id)}
      aria-label={`${label}: ${requestTypes.map((t) => REQUEST_TEXT[t]).join(', ')}`}
    >
      {requestTypes.map((t) => (
        <span key={t} aria-hidden="true">
          {REQUEST_ICON[t]}
        </span>
      ))}
    </button>
  );
}
```

- [ ] **Step 4: Run the FloorPlan test**

Run: `npx vitest run src/components/FloorPlan.test.tsx` → PASS.
Mutation check: render the badge for every table (drop the `requestTypes.length > 0 &&` guard, using `requestTypesByTable[table.id] ?? ['call_waiter']`). Expect "only on tables with open requests" to FAIL. Revert.

- [ ] **Step 5: Toast action, panel and counter**

Replace `OrderReadyToast.tsx`:

```tsx
import { useState } from 'react';
import { useNotificationStore, type Toast } from '@/stores/notifications';

function ToastItem({ toast, onDismiss }: { toast: Toast; onDismiss: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <div
      className={`order-ready-toast${toast.action ? ' order-ready-toast--action' : ''}`}
      onClick={onDismiss}
    >
      <span className="order-ready-toast-message">{toast.message}</span>
      {toast.action && (
        <button
          type="button"
          className="order-ready-toast-action"
          disabled={busy}
          onClick={async (event) => {
            // The toast body dismisses on tap; the action must not also dismiss before it runs.
            event.stopPropagation();
            setBusy(true);
            try {
              await toast.action!.run();
            } finally {
              setBusy(false);
            }
          }}
        >
          {toast.action.label}
        </button>
      )}
    </div>
  );
}

/**
 * Non-blocking banners: "order ready for pickup" (FAZA 3 §56) and guest requests,
 * which carry a „Preuzeto“ action that acknowledges straight from the toast.
 */
export function OrderReadyToast() {
  const toasts = useNotificationStore((s) => s.toasts);
  const removeToast = useNotificationStore((s) => s.removeToast);

  if (toasts.length === 0) return null;

  return (
    <div className="order-ready-toasts" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} onDismiss={() => removeToast(toast.id)} />
      ))}
    </div>
  );
}
```

`apps/pos-web/src/components/GuestRequestsPanel.tsx`:

```tsx
import { useEffect, useState } from 'react';
import {
  guestRequestMessage,
  openRequestsSorted,
  retractGuestRequest,
  useGuestRequestsStore,
} from '@/stores/guestRequests';
import { TouchButton } from './TouchButton';

const timeFormat = new Intl.DateTimeFormat('sr-Latn-RS', { hour: '2-digit', minute: '2-digit' });

interface GuestRequestsPanelProps {
  /** Only this table's requests (opened from a table badge), or every open one when null. */
  tableId: string | null;
  onClose: () => void;
}

/** The confirm step for „Preuzeto“: one button per open request, oldest first. */
export function GuestRequestsPanel({ tableId, onClose }: GuestRequestsPanelProps) {
  const open = useGuestRequestsStore((s) => s.open);
  const acknowledge = useGuestRequestsStore((s) => s.acknowledge);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [failedId, setFailedId] = useState<string | null>(null);

  const list = openRequestsSorted(open).filter((r) => tableId === null || r.tableId === tableId);

  // Taken everywhere (here or on another till): nothing left to confirm.
  useEffect(() => {
    if (list.length === 0) onClose();
  }, [list.length, onClose]);

  async function take(id: string) {
    setBusyId(id);
    setFailedId(null);
    const result = await acknowledge(id);
    if (result === 'failed') setFailedId(id);
    else retractGuestRequest(id);
    setBusyId(null);
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="guest-requests-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Zahtevi gostiju"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="guest-requests-panel-title">Zahtevi gostiju</h2>
        <ul className="guest-requests-list">
          {list.map((r) => (
            <li key={r.id} className="guest-requests-item">
              <span className="guest-requests-item-icon" aria-hidden="true">
                {r.type === 'request_bill' ? '🧾' : '🔔'}
              </span>
              <span className="guest-requests-item-text">
                {guestRequestMessage(r)}
                <span className="guest-requests-item-time">
                  {timeFormat.format(new Date(r.createdAt))}
                </span>
                {failedId === r.id && (
                  <span className="guest-requests-item-error" role="alert">
                    Nije uspelo — pokušajte ponovo
                  </span>
                )}
              </span>
              <TouchButton
                variant="primary"
                disabled={busyId === r.id}
                onClick={() => void take(r.id)}
              >
                Preuzeto
              </TouchButton>
            </li>
          ))}
        </ul>
        <TouchButton variant="secondary" onClick={onClose}>
          Zatvori
        </TouchButton>
      </div>
    </div>
  );
}
```

Check `TouchButton`'s props before using it: `Grep "export function TouchButton" apps/pos-web/src/components` and confirm it accepts `variant`, `size?`, `disabled`, `onClick`. If `disabled` is not forwarded, use a plain `<button className="touch-button touch-button--primary">` with the same classes TouchButton renders. Also confirm `.modal-backdrop` exists: `Grep "\.modal-backdrop" apps/pos-web/src/styles/index.css`. If it does not, use the class that `TableQrModal.tsx` uses for its backdrop.

`components/index.ts`: add `export { GuestRequestsPanel } from './GuestRequestsPanel';`.

`TablesPage.tsx`:

- Imports: add `GuestRequestsPanel` to the `@/components` import, and add `import { useGuestRequestsStore, type GuestRequestType } from '@/stores/guestRequests';`.
- After line 46 (`const now = useNow(60_000);`):

```tsx
const openRequests = useGuestRequestsStore((s) => s.open);
// undefined = panel closed; null = all requests; string = one table's requests.
const [requestsPanel, setRequestsPanel] = useState<string | null | undefined>(undefined);
const requestCount = Object.keys(openRequests).length;
const requestTypesByTable = useMemo(() => {
  const map: Record<string, GuestRequestType[]> = {};
  for (const r of Object.values(openRequests)) (map[r.tableId] ??= []).push(r.type);
  return map;
}, [openRequests]);
```

- In `.pos-header-actions`, before `<ThemeToggle />` (line 139):

```tsx
{
  requestCount > 0 && (
    <button
      type="button"
      className="guest-requests-counter"
      onClick={() => setRequestsPanel(null)}
      aria-label={`Zahtevi gostiju: ${requestCount}`}
    >
      <span aria-hidden="true">🔔</span>
      <span className="guest-requests-counter-count" aria-live="polite">
        {requestCount}
      </span>
    </button>
  );
}
```

- On `<FloorPlan ... />` add `requestTypesByTable={requestTypesByTable}` and `onRequestsTap={(tableId) => setRequestsPanel(tableId)}`.
- Before the `{qrTable && (` block:

```tsx
{
  requestsPanel !== undefined && (
    <GuestRequestsPanel tableId={requestsPanel} onClose={() => setRequestsPanel(undefined)} />
  );
}
```

`onClose` identity: wrap it in `useCallback(() => setRequestsPanel(undefined), [])`, because the panel's effect depends on it.

- [ ] **Step 6: Styles (append to `apps/pos-web/src/styles/index.css`)**

```css
/* ── Guest requests (feature #4) ─────────────────────────────────────────── */
.floor-table-request {
  position: absolute;
  top: -18px;
  right: -18px;
  min-width: 48px;
  min-height: 48px;
  padding: 0 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  border-radius: 999px;
  border: 2px solid var(--color-bg-primary);
  background: var(--color-warning-fill);
  color: var(--color-on-warning);
  font-size: var(--font-size-lg);
  line-height: 1;
  cursor: pointer;
  z-index: 2;
  animation: guest-request-pulse 1.6s ease-in-out infinite;
}

.floor-table-request:focus-visible,
.guest-requests-counter:focus-visible,
.order-ready-toast-action:focus-visible {
  outline: 3px solid var(--color-accent);
  outline-offset: 2px;
}

@keyframes guest-request-pulse {
  0%,
  100% {
    transform: scale(1);
    opacity: 1;
  }
  50% {
    transform: scale(1.12);
    opacity: 0.85;
  }
}

.guest-requests-counter {
  min-width: 48px;
  min-height: 48px;
  padding: 0 14px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--color-warning-fill);
  background: var(--color-warning-fill);
  color: var(--color-on-warning);
  font-weight: 700;
  font-size: var(--font-size-md);
  cursor: pointer;
}

.order-ready-toast--action {
  display: flex;
  align-items: center;
  gap: 12px;
}

.order-ready-toast-message {
  flex: 1;
}

.order-ready-toast-action {
  min-height: 48px;
  min-width: 96px;
  padding: 0 16px;
  border-radius: var(--radius-md);
  border: none;
  background: var(--color-success-fill);
  color: #fff;
  font-weight: 700;
  font-size: var(--font-size-md);
  cursor: pointer;
}

.order-ready-toast-action:hover {
  background: var(--color-success-fill-hover);
}

.guest-requests-panel {
  width: min(560px, calc(100vw - 32px));
  max-height: calc(100vh - 64px);
  overflow: auto;
  padding: 20px;
  border-radius: var(--radius-xl);
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-border);
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.guest-requests-panel-title {
  margin: 0;
  font-size: var(--font-size-xl);
}

.guest-requests-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.guest-requests-item {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 64px;
  padding: 8px 12px;
  border-radius: var(--radius-lg);
  background: var(--color-bg-tertiary);
}

.guest-requests-item-icon {
  font-size: var(--font-size-xl);
}

.guest-requests-item-text {
  flex: 1;
  display: flex;
  flex-direction: column;
  font-size: var(--font-size-md);
  font-weight: 600;
}

.guest-requests-item-time {
  font-size: var(--font-size-sm);
  font-weight: 400;
  color: var(--color-text-muted);
}

.guest-requests-item-error {
  font-size: var(--font-size-sm);
  color: var(--color-danger);
}

@media (prefers-reduced-motion: reduce) {
  .floor-table-request {
    animation: none;
  }
}
```

Confirm `.floor-table-wrap` is `position: absolute` (line 1260). If it is, the badge's absolute offset anchors to it. If not, add `.floor-table-wrap { position: absolute; }` only if its existing rule lacks positioning.

- [ ] **Step 7: Typecheck, tests, browser check**

Run: `npx tsc --noEmit`, `npx vitest run` → clean.
Run `npm run dev` in `apps/pos-web` with cloud-api running. Seed one request with `POST /api/v1/guest/requests` using a guest token (from `POST /api/v1/guest/session` with a table QR token). Confirm the badge pulses and the counter shows 1. Confirm that tapping the badge opens the panel and that „Preuzeto“ clears both. Emulate `prefers-reduced-motion: reduce` in devtools and confirm the pulse stops.

- [ ] **Step 8: Commit**

```bash
git add apps/pos-web/src/components/OrderReadyToast.tsx apps/pos-web/src/components/FloorPlan.tsx apps/pos-web/src/components/FloorPlan.test.tsx apps/pos-web/src/components/GuestRequestsPanel.tsx apps/pos-web/src/components/index.ts apps/pos-web/src/routes/TablesPage.tsx apps/pos-web/src/styles/index.css
git commit -m "Show guest requests on the POS: toast action, table badge, header counter

Badge and actions are 48px targets built from existing tokens. The pulse is
transform/opacity only and switches off under prefers-reduced-motion.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: Docker end to end with screenshots

**Files:**

- Modify (outside the repo, not committed): `D:\Claude\Ugostiteljski POS\materijali\src\snimanje-ekrana.cjs` (new `requests` section)
- No repo files change unless a defect is found. A defect goes back to its owning task, with its own test.

**Interfaces:**

- Consumes: the whole feature; stack from `infrastructure/docker/docker-compose.yml` (services `cloud-api`, `guest-web`, `pos-web`, `postgres`); POS at `http://localhost:18081`, guest at `http://localhost:13005`; env in `infrastructure/docker/.env`.

- [ ] **Step 1: Rebuild and start the stack**

Start Docker Desktop from the Start menu first (CLAUDE.md), then from `infrastructure/docker`:
`docker compose build cloud-api guest-web pos-web` then `docker compose up -d`.
Check the migration: `docker compose exec postgres psql -U $POSTGRES_USER -d $POSTGRES_DB -c "\d guest_requests"`. Take the user and database names from `infrastructure/docker/.env`. If the table is missing, apply it: `docker compose exec -T postgres psql -U <user> -d <db> -f - < ../../apps/cloud-api/src/database/migrations/0031_guest_requests.sql`. Say plainly in the report which path was taken.

- [ ] **Step 2: Add the capture section**

In `snimanje-ekrana.cjs`, insert this block after the `guest` section (after line 232). It needs `guestUrl` from the `qr` section, so run with `pos qr requests`.

```js
// ─── Guest requests round trip (feature #4) ─────────────────────────
if (want('requests') && guestUrl) {
  const posCtx = await mk({ width: 1440, height: 900 }, 'dark');
  const dev = await pairDevice(posCtx, 'Zahtevi gostiju');
  await posCtx.addInitScript(
    ([d]) => {
      localStorage.setItem('gateway_device_id', d.deviceId);
      localStorage.setItem('gateway_device_credential', d.credential);
      localStorage.setItem('theme', 'dark');
    },
    [dev]
  );
  const pos = await posCtx.newPage();
  await pos.goto(POS + '/');
  const login = await post(pos, '/api/backend/employees/verify-pin', {
    tenantId: TENANT,
    employeeCode: 'EMP001',
    pin: '1234',
  });
  if (!login.verified) throw new Error('PIN login failed');
  await pos.goto(POS + '/tables');
  await pos.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
  await pos.waitForTimeout(1500); // let the WS subscribe

  const guestCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2.5,
    isMobile: true,
    hasTouch: true,
    locale: 'sr-RS',
  });
  const guest = await guestCtx.newPage();
  await guest.goto(guestUrl);
  await guest.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
  await shot(guest, 'guest-requests-idle', { wait: 800 });
  await guest.getByRole('button', { name: /Zatraži račun/ }).click();
  await guest.getByRole('button', { name: 'Račun je zatražen ✓' }).waitFor({ timeout: 5000 });
  await shot(guest, 'guest-requests-sent', { wait: 300 });

  const t0 = Date.now();
  await pos
    .getByText(/— traži račun$/)
    .first()
    .waitFor({ timeout: 5000 });
  console.log('POS toast latency ms', Date.now() - t0);
  await shot(pos, 'pos-guest-request-toast', { wait: 300 });
  await pos.locator('.order-ready-toasts').evaluate((el) => {
    el.style.display = 'none';
  });
  await shot(pos, 'pos-guest-request-badge', { wait: 300 });
  await pos.locator('.order-ready-toasts').evaluate((el) => {
    el.style.display = '';
  });

  await pos.locator('.floor-table-request').first().click();
  await pos.getByRole('dialog', { name: 'Zahtevi gostiju' }).waitFor();
  await shot(pos, 'pos-guest-request-panel', { wait: 400 });
  await pos.getByRole('button', { name: 'Preuzeto' }).first().click();
  await pos.locator('.floor-table-request').waitFor({ state: 'detached', timeout: 5000 });
  await shot(pos, 'pos-guest-request-cleared', { wait: 500 });

  await guest.getByRole('button', { name: 'Konobar dolazi' }).waitFor({ timeout: 15000 });
  await shot(guest, 'guest-requests-acknowledged', { wait: 300 });
  await guestCtx.close();
  await posCtx.close();
}
```

- [ ] **Step 3: Run it**

Run: `node "D:\Claude\Ugostiteljski POS\materijali\src\snimanje-ekrana.cjs" pos qr requests`
Expected console: `shot guest-requests-idle`, `guest-requests-sent`, `POS toast latency ms <n>` (should be ~1000 or less), `pos-guest-request-toast`, `pos-guest-request-badge`, `pos-guest-request-panel`, `pos-guest-request-cleared`, `guest-requests-acknowledged`. The PNGs land in `D:\Claude\Ugostiteljski POS\materijali\screenshots`. Open each one with `Read` and check it visually: the badge sits on "Sala — sto 4", the toast text is „Sto 4 — traži račun“ (or the table's name), and the badge is gone in `-cleared`.

- [ ] **Step 4: Second-till check (the "every till" claim)**

Duplicate the `posCtx` setup as `posCtx2`, logged in the same way, before the guest taps. Assert that the toast appears on both pages. After „Preuzeto“ on the first, assert `posCtx2`'s `.floor-table-request` detaches within 5 s. That proves the `acknowledged` push reaches the other till. Report the result.

- [ ] **Step 5: Report**

No repo commit for this task unless a defect was fixed (commit that fix under its owning task's files with its own test). Report the screenshot list, the measured latency, and whether the migration was applied by the container or by hand.

---

## Self-review (done while writing)

- **Spec coverage:** table + partial index (T1); guest endpoint from the token, idempotent, throttle, GET 2 h (T1/T2); staff list with `tableLabel`, acknowledge claim + 409 (T2); push + subscribe (T3); guest buttons, status text, 10 s poll, error + retry, expired token (T4); POS store, WS + 15 s refresh, toast + sound, 409 treated as done (T5); badge, counter, confirm, reduced motion (T6); Docker screenshots (T7). Every §5 test item has a named test. The throttle and "per token" wording are covered by ruling 4.
- **Placeholders:** the only open values are `<migrated-db>` (T2 step 5) and the Docker DB user/name (T7 step 1). Both are read from the machine at run time and say exactly where. They are machine facts, not design gaps.
- **Type consistency:** `GuestRequestView` (server) and `GuestRequest` (pos-web) share field names, with `createdAt` as a string on the client because JSON serializes Dates. `acknowledge(tenantId, id, employeeId)` is the same in the service, the controller spec and the Postgres spec. `receiveCreated/receiveAcknowledged/applySnapshot/refresh/acknowledge/reset`, `announceGuestRequest` and `retractGuestRequest` are the same in T5 and T6.
- **Review Focus:** each of the 5 lines names its pinning test in its owning task.
