# Demo Tenant Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Tool names are case-sensitive: use `Bash`, `PowerShell`, `Read`, `Grep`, `Glob`, `Write`, `Edit` exactly as written.

**Goal:** One click in central admin creates an isolated, realistic "restaurant mid-service" demo tenant; one more click resets it to the same fresh state relative to "now"; a real tenant can never be reset or deleted by this feature.

**Architecture:** A pure, deterministic `buildDemoScenario(now, rngSeed)` returns plain data (local string keys, no UUIDs, totals computed by `order-pricing.ts`). A writer inserts that data for one tenant inside the caller's transaction. A single table-policy registry classifies **every** table in the `public` schema as `global`, `preserve` (identity, subscription, devices — survives reset) or `reset` (business data — deleted and regenerated); reset/delete run every DELETE through a tenant-scope predicate derived from that registry, under a `SELECT … FOR UPDATE` lock on the tenant row with an `is_demo` guard. A Postgres-tier test compares the registry against `information_schema`, so a table added later without a policy fails the build.

**Tech Stack:** NestJS 10 + Drizzle ORM (node-postgres / PGlite in tests), Jest (cloud-api), Vitest (web apps), Next.js 15 app router + TanStack Query (central-admin-web, admin-web), Vite + React (pos-web, kds-web, guest-web), Docker Compose, Playwright (screenshots).

**Spec:** `docs/superpowers/specs/2026-09-27-demo-tenant-design.md`

## Global Constraints

- Migrations are hand-written from `0014` on: `.sql` opens with a `--` comment explaining why, every statement guarded (`IF NOT EXISTS`), `--> statement-breakpoint` between statements, and a matching `meta/_journal.json` entry `{idx, version:'7', when, tag, breakpoints:true}` with `when` strictly increasing. **Never run `drizzle-kit generate`.**
- `tenants.is_demo boolean not null default false`, `tenants.demo_seeded_at timestamptz null`, `tenants.demo_seed_version int null` (spec §3.1, verbatim).
- Totals are computed with `calculateOrderItemTotals` / `sumTotals` from `apps/cloud-api/src/modules/orders/order-pricing.ts`, never hand-typed (spec §3.2).
- Money is integer minor units (`*Minor`). Never floats for money.
- Every reset/delete statement is filtered by the tenant (directly by `tenant_id`, or through the FK chain to a tenant-filtered parent). The guard is checked under the row lock: 409 „Samo demo restoran može da se resetuje" for reset, 409 „Samo demo restoran može da se obriše" for delete.
- Devices and pairing codes survive reset (spec §3.3).
- Serbian for user-facing strings, English for code comments; comment the why.
- Endpoints live under `/central/demo-tenants`, central-admin auth only (`@SkipTenancy()` + `@SkipAuth()` + `@UseGuards(CentralAuthGuard)`, same as `CentralTenantController`).
- DEMO chip: small, token-coloured, not dismissible, absent for real tenants (spec §3.4).
- Out of scope: scheduled reset, self-service signup, non-Serbian demo data, multi-location demo (spec §6).
- Before any cloud-api `jest`/`tsc`: `npm run build --prefix packages/module-registry && npm run build --prefix packages/contracts && npm run build --prefix packages/entitlement-contracts` (from repo root).
- Say plainly when a Postgres-tier or Docker step could not be run; never report it as passed.
- Commit trailer on every commit: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

Each line is pinned by a named test in the owning task.

1. **Reset never touches a non-demo tenant in ANY tenant-owned table.** A real tenant with ≥1 row in every non-global table keeps identical row counts in every one of them after the demo tenant is reset and after it is deleted — pinned by `demo-tenant-reset.postgres.spec.ts › "leaves every tenant-owned table of the real tenant unchanged"` (Task 4).
2. **A new tenant-owned table added later is covered by reset or the test fails.** The policy registry must equal the set of `public` base tables in the migrated database, and every table with a `tenant_id` column must be non-global — pinned by `demo-table-policy.postgres.spec.ts › "classifies every table in the public schema"` and `"never classifies a tenant_id table as global"` (Task 3).
3. **Reset/delete of a real tenant is refused under the lock and changes zero rows** — pinned by `demo-tenant-reset.postgres.spec.ts › "refuses to reset a real tenant with 409 and changes nothing"` and `"refuses to delete a real tenant with 409 and changes nothing"` (Task 4).
4. **Reset keeps the paired device working** (device + pairing rows, location id and subscription survive; business rows are regenerated, not duplicated, when run twice) — pinned by `demo-tenant-reset.postgres.spec.ts › "preserves devices, pairing codes, location and subscription"` and `"is idempotent: two resets give the same counts"`; concurrent resets serialize — `demo-tenant-concurrency.postgres.spec.ts` (Task 4, real server only).
5. **Generator failure rolls back and leaves the demo in its previous state** (spec §4) — pinned by `demo-tenant-reset.postgres.spec.ts › "rolls back when the scenario writer throws"` (Task 4).

---

## Facts gathered (read once; do not re-read the large files)

- Latest migration: `0031_guest_requests` (`idx 31`, `when 1788090000000`). New one is `0032_demo_tenant_flag`, `idx 32`, `when 1788100000000`.
- `apps/cloud-api/src/database/schema/index.ts` defines 71 tables, all in `public`. `tenants` columns: `id, name, slug (unique), branding, status, created_at, updated_at`.
- Tables with `tenant_id`: legal_entities, locations, audit_logs (nullable, `set null`), idempotency_keys, sync_inbox_events, subscriptions, entitlement_snapshots, roles, employees, tax_profiles, categories, products, modifier_groups, price_lists, orders, payment_methods, payments, cash_sessions, discounts, shift_roster_entries, shifts, kitchen_stations, production_tickets, units_of_measure, warehouses, suppliers, inventory_products, inventory_levels, inventory_movements, purchase_orders, stock_receipts, stock_counts, product_ingredients, devices, device_pairing_codes, tenant_module_settings, location_module_settings, notification_rules, notification_events, notification_deliveries, notification_preferences, push_tokens, notification_webhook_endpoints, delivery_platform_configs, guest_requests.
- Child tables (no `tenant_id`) and their parent FK: areas.location_id→locations, tables.area_id→areas, employee_roles.employee_id→employees, role_permissions.role_id→roles, product_variants.product_id→products, modifiers.group_id→modifier_groups, product_modifier_groups.product_id→products, price_list_items.price_list_id→price_lists, order_items.order_id→orders, order_item_modifiers.order_item_id→order_items, order_status_history.order_id→orders, payment_allocations.payment_id→payments, cash_movements.cash_session_id→cash_sessions, production_ticket_items.production_ticket_id→production_tickets, purchase_order_lines.purchase_order_id→purchase_orders, stock_receipt_lines.stock_receipt_id→stock_receipts, stock_count_lines.stock_count_id→stock_counts.
- Global tables: plans, entitlement_public_keys, central_admin_users, permissions, device_update_channel_versions, platform_login_background, platform_turnstile_settings, crash_reports.
- RESTRICT FKs that force delete order: orders.location_id, payments.location_id, payments.order_id, cash_sessions.location_id, shift_roster_entries.location_id, shifts.location_id, shifts.employee_id, production_tickets.station_id, inventory_products.unit_of_measure_id, inventory_movements.inventory_product_id / warehouse_id, stock_receipts.warehouse_id, stock_counts.warehouse_id, locations.legal_entity_id, subscriptions.plan_id.
- Fiscal profiles live in **site-gateway**, not cloud-api (`schema/index.ts:2876-2879`); there are no fiscal tables in cloud-api.
- Login: `POST /auth/login { tenantId, email, password }`; bootstrap `GET /auth/me` (used by admin-web, kds-web, pos-web `utils/sessionAuth.ts`); pos-web PIN login `POST /employees/verify-pin` then `/auth/me`; guest-web `POST /guest/session` → `GuestService.redeemTableToken`.
- `seed-credentials.ts` exports `DEMO_EMPLOYEE_PASSWORD = 'Demo!1234'`, `hashPassword()` (argon2id), `hashPin()` (PBKDF2 legacy format accepted by `PasswordHasherService`).
- Tenant creation does not exist in `central-tenant.service.ts`; subscriptions are created by `CentralSubscriptionService.create({tenantId, planId})`, which also signs an entitlement snapshot (it owns its own writes, no tx handle).
- Test harness: `apps/cloud-api/test/postgres/db.ts` (`getPostgresTestDb`, `closePostgresTestDb`, `isPgliteTier`), `concurrency-guard.ts` (`requireRealConcurrency()`); run with `npm run test:postgres -- <pattern>` from `apps/cloud-api`.
- pos-web and guest-web have no `@testing-library/react`; use `react-dom/server`'s `renderToStaticMarkup` for their render tests (kds-web/admin-web may use either; this plan uses `renderToStaticMarkup` everywhere for uniformity).

## File Structure

**cloud-api**

- Create `apps/cloud-api/src/database/migrations/0032_demo_tenant_flag.sql`; modify `migrations/meta/_journal.json`; modify `schema/index.ts` (`tenants` block, lines 52-67).
- Create `apps/cloud-api/src/modules/demo-tenant/scenario/rng.ts` — seeded PRNG.
- Create `.../scenario/demo-menu.ts` — menu, roles, employees, areas, stations, inventory catalog (data only; copied from `seed.ts`).
- Create `.../scenario/demo-scenario.types.ts` — the plain-data contract.
- Create `.../scenario/build-demo-scenario.ts` + `build-demo-scenario.spec.ts` — the pure builder.
- Create `.../demo-table-policy.ts` — registry + delete orders + `tenantScopeSql`.
- Create `.../demo-scenario.writer.ts` — inserts a scenario for one tenant in a tx.
- Create `.../demo-data-purger.ts` — `purgeDemoBusinessData`, `teardownDemoTenant`.
- Create `.../demo-tenant.service.ts`, `demo-tenant.controller.ts`, `demo-tenant.dto.ts`, `demo-tenant.module.ts`, `demo-tenant.controller.spec.ts`, `demo-tenant.service.spec.ts`.
- Modify `apps/cloud-api/src/app.module.ts` (register module).
- Create `apps/cloud-api/test/postgres/demo-fixtures.ts`, `demo-table-policy.postgres.spec.ts`, `demo-scenario-writer.postgres.spec.ts`, `demo-tenant-reset.postgres.spec.ts`, `demo-tenant-concurrency.postgres.spec.ts`.
- Modify `apps/cloud-api/src/modules/auth/employee.service.ts`, `auth.controller.ts`, `auth.controller.spec.ts`; `modules/guest/guest.service.ts` + its spec.

**Web apps**

- pos-web: modify `src/utils/sessionAuth.ts`; create `src/components/DemoChip.tsx`, `src/components/DemoChip.test.tsx`; modify `src/routes/TablesPage.tsx`, `OrdersPage.tsx`, `PaymentPage.tsx` headers; add `.demo-chip` CSS to the stylesheet that defines `--color-warning-fill`.
- kds-web: modify `src/utils/sessionAuth.ts`; create `src/components/DemoChip.tsx` + test; modify `src/components/Header.tsx`, `Header.module.css`.
- admin-web: modify `utils/sessionAuth.ts`; create `components/DemoChip.tsx` + `components/__tests__/DemoChip.test.tsx`; modify `components/DashboardHeader.tsx`.
- guest-web: modify `src/stores/session.ts`; create `src/components/DemoChip.tsx` + test; export from `src/components/index.ts`; modify `src/routes/MenuPage.tsx`; add `.demo-chip` CSS to `src/styles/index.css`.
- central-admin-web: modify `types/index.ts`, `api/client.ts`, `hooks/useApi.ts`, `components/DashboardSidebar.tsx`; create `app/(dashboard)/demo-tenants/page.tsx`, `app/(dashboard)/demo-tenants/__tests__/page.test.tsx`, `api/__tests__/demo-tenants.test.ts`.

**E2E (outside the repo, not committed)**

- Create `D:\Claude\Ugostiteljski POS\materijali\src\snimanje-demo.cjs`.

---

### Task 1: Migration and `is_demo` flag on `tenants`

**Files:**

- Create: `apps/cloud-api/src/database/migrations/0032_demo_tenant_flag.sql`
- Modify: `apps/cloud-api/src/database/migrations/meta/_journal.json` (append after the `0031_guest_requests` entry)
- Modify: `apps/cloud-api/src/database/schema/index.ts:52-67`
- Test: `apps/cloud-api/test/postgres/demo-table-policy.postgres.spec.ts` (first test only; the file grows in Task 3)

**Interfaces:**

- Produces: `schema.tenants.isDemo: boolean`, `schema.tenants.demoSeededAt: Date | null`, `schema.tenants.demoSeedVersion: number | null`.

- [ ] **Step 1: Write the failing Postgres-tier test**

Create `apps/cloud-api/test/postgres/demo-table-policy.postgres.spec.ts`:

```ts
import { sql } from 'drizzle-orm';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Real-SQL proof for the demo-tenant columns and (Task 3) the table policy
 * registry. information_schema is only meaningful against a migrated database,
 * which is why this lives in the Postgres tier rather than a unit spec.
 */
describe('demo tenant schema (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('adds is_demo (not null, default false) and the two nullable seed columns', async () => {
    const { rows } = (await db.execute(sql`
      select column_name, is_nullable, column_default, data_type
      from information_schema.columns
      where table_schema = 'public' and table_name = 'tenants'
        and column_name in ('is_demo', 'demo_seeded_at', 'demo_seed_version')
      order by column_name
    `)) as unknown as { rows: Array<Record<string, string>> };

    expect(rows).toEqual([
      expect.objectContaining({
        column_name: 'demo_seed_version',
        is_nullable: 'YES',
        data_type: 'integer',
      }),
      expect.objectContaining({
        column_name: 'demo_seeded_at',
        is_nullable: 'YES',
        data_type: 'timestamp with time zone',
      }),
      expect.objectContaining({ column_name: 'is_demo', is_nullable: 'NO', data_type: 'boolean' }),
    ]);
    expect(rows.find((r) => r.column_name === 'is_demo')!.column_default).toBe('false');
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run (from `apps/cloud-api`): `npm run test:postgres -- demo-table-policy`
Expected: FAIL — `rows` is `[]` (columns do not exist).

- [ ] **Step 3: Write the migration**

Create `apps/cloud-api/src/database/migrations/0032_demo_tenant_flag.sql`:

```sql
-- Feature #9 (demo tenant): marks the tenants a salesperson creates from central
-- admin so they can be reset or deleted in one click. `is_demo` is the ONLY thing
-- the reset/delete endpoints trust -- it is read under a row lock and a real tenant
-- (is_demo = false, the default for every existing row) is refused with 409.
-- `demo_seeded_at` / `demo_seed_version` record when and with which generator
-- version the demo data was last written, so the central-admin list can show
-- "last reset" and a later generator change can be detected.

ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "is_demo" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "demo_seeded_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "demo_seed_version" integer;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tenants_is_demo_idx" ON "tenants" ("is_demo") WHERE "is_demo" = true;
```

Append to `meta/_journal.json` `entries` (after the `0031_guest_requests` object, keep the comma):

```json
{
  "idx": 32,
  "version": "7",
  "when": 1788100000000,
  "tag": "0032_demo_tenant_flag",
  "breakpoints": true
}
```

Modify the `tenants` table in `schema/index.ts` (lines 52-67) to:

```ts
export const tenants = pgTable(
  'tenants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: varchar('name', { length: 255 }).notNull(),
    slug: varchar('slug', { length: 100 }).notNull().unique(),
    branding: jsonb('branding').notNull().default({}),
    status: tenantStatusEnum('status').notNull().default('active'),
    // Feature #9 (migration 0032). Only a demo tenant may be reset/deleted by
    // DemoTenantService, and that check happens under a row lock.
    isDemo: boolean('is_demo').notNull().default(false),
    demoSeededAt: timestamp('demo_seeded_at', { withTimezone: true }),
    demoSeedVersion: integer('demo_seed_version'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    slugIdx: uniqueIndex('tenants_slug_idx').on(table.slug),
    statusIdx: index('tenants_status_idx').on(table.status),
  })
);
```

- [ ] **Step 4: Run the tests to verify they pass**

Run (from `apps/cloud-api`):

- `npm run test:postgres -- demo-table-policy` → PASS
- `npm run test:postgres -- migrations` → PASS (re-apply of 0014+ is a no-op, including 0032)
- `npx jest src/database/migration-integrity.spec.ts` → PASS (journal dense, comment first, guarded)
- `npx tsc --noEmit -p tsconfig.json` → no errors

- [ ] **Step 5: Commit**

```bash
git add apps/cloud-api/src/database/migrations/0032_demo_tenant_flag.sql apps/cloud-api/src/database/migrations/meta/_journal.json apps/cloud-api/src/database/schema/index.ts apps/cloud-api/test/postgres/demo-table-policy.postgres.spec.ts
git commit -m "Add is_demo and demo seed columns to tenants

A demo tenant must be resettable in one click while a real tenant never is;
the flag is what the reset guard reads under a row lock.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: Pure, deterministic scenario builder

**Files:**

- Create: `apps/cloud-api/src/modules/demo-tenant/scenario/rng.ts`
- Create: `apps/cloud-api/src/modules/demo-tenant/scenario/demo-menu.ts`
- Create: `apps/cloud-api/src/modules/demo-tenant/scenario/demo-scenario.types.ts`
- Create: `apps/cloud-api/src/modules/demo-tenant/scenario/build-demo-scenario.ts`
- Test: `apps/cloud-api/src/modules/demo-tenant/scenario/build-demo-scenario.spec.ts`

**Interfaces:**

- Consumes: `calculateOrderItemTotals(input: OrderItemPricingInput): OrderTotals`, `sumTotals(items: OrderTotals[], tipMinor?): OrderTotals & { tipMinor }` from `../../orders/order-pricing`.
- Produces:
  - `DEMO_SEED_VERSION = 1`
  - `buildDemoScenario(now: Date, rngSeed: number, timezone = 'Europe/Belgrade'): DemoScenario`
  - `localBusinessDate(now: Date, timezone: string): string`
  - `DemoScenario` and its member types (below), `DEMO_EMPLOYEES` (with plaintext PINs).

- [ ] **Step 1: Write the failing tests**

Create `build-demo-scenario.spec.ts`:

```ts
import { calculateOrderItemTotals, sumTotals } from '../../orders/order-pricing';
import { buildDemoScenario, DEMO_SEED_VERSION, localBusinessDate } from './build-demo-scenario';

// 2026-09-27 17:30 in Belgrade (UTC+2 in September).
const NOW = new Date('2026-09-27T15:30:00.000Z');
const SEED = 42;

describe('buildDemoScenario', () => {
  it('is deterministic for a fixed now and seed', () => {
    expect(buildDemoScenario(NOW, SEED)).toEqual(buildDemoScenario(NOW, SEED));
  });

  it('changes with the seed (the seed is actually used)', () => {
    const a = buildDemoScenario(NOW, 1).orders.map((o) => o.items.map((i) => i.productKey));
    const b = buildDemoScenario(NOW, 2).orders.map((o) => o.items.map((i) => i.productKey));
    expect(a).not.toEqual(b);
  });

  it('stamps the seed version and the local business date', () => {
    const s = buildDemoScenario(NOW, SEED);
    expect(s.seedVersion).toBe(DEMO_SEED_VERSION);
    expect(s.businessDate).toBe('2026-09-27');
    expect(localBusinessDate(new Date('2026-09-27T22:30:00Z'), 'Europe/Belgrade')).toBe(
      '2026-09-28'
    );
  });

  it('has 60 paid orders split 12 breakfast / 27 lunch / 21 dinner', () => {
    const paid = buildDemoScenario(NOW, SEED).orders.filter((o) => o.status === 'closed');
    expect(paid).toHaveLength(60);
    const byBand = paid.reduce<Record<string, number>>((acc, o) => {
      acc[o.band] = (acc[o.band] ?? 0) + 1;
      return acc;
    }, {});
    expect(byBand).toEqual({ breakfast: 12, lunch: 27, dinner: 21 });
  });

  it('never puts an order or payment in the future', () => {
    const s = buildDemoScenario(NOW, SEED);
    for (const o of s.orders) {
      expect(o.openedAt.getTime()).toBeLessThanOrEqual(NOW.getTime());
      if (o.closedAt) expect(o.closedAt.getTime()).toBeLessThanOrEqual(NOW.getTime());
      for (const p of o.payments) expect(p.capturedAt.getTime()).toBeLessThanOrEqual(NOW.getTime());
    }
  });

  it('computes every line and order total with the live pricing code', () => {
    const s = buildDemoScenario(NOW, SEED);
    for (const o of s.orders) {
      for (const it of o.items) {
        expect(it.totals).toEqual(
          calculateOrderItemTotals({
            quantity: it.quantity,
            unitPriceMinor: it.unitPriceMinor,
            taxRateBps: it.taxRateBps,
            modifiers: it.modifiers.map((m) => ({
              priceDeltaMinor: m.priceDeltaMinor,
              quantity: 1,
            })),
          })
        );
      }
      const { tipMinor: _tip, ...expected } = sumTotals(o.items.map((i) => i.totals));
      expect(o.totals).toEqual(expected);
    }
  });

  it('pays every closed order exactly, and no open order at all', () => {
    for (const o of buildDemoScenario(NOW, SEED).orders) {
      const paid = o.payments.reduce((sum, p) => sum + p.amountMinor, 0);
      expect(paid).toBe(o.status === 'closed' ? o.totals.totalMinor : 0);
      for (const p of o.payments) expect(Number.isInteger(p.amountMinor)).toBe(true);
    }
  });

  it('has 6 open tables, 3 of them with a queued / preparing / ready Kitchen ticket', () => {
    const s = buildDemoScenario(NOW, SEED);
    const open = s.orders.filter((o) => o.status !== 'closed');
    expect(open).toHaveLength(6);
    expect(new Set(open.map((o) => o.tableKey)).size).toBe(6);
    expect(s.productionTickets.map((t) => t.status)).toEqual(['queued', 'preparing', 'ready']);
    for (const t of s.productionTickets) {
      expect(t.stationKey).toBe('Kitchen');
      expect(t.itemKeys.length).toBeGreaterThan(0);
      const order = open.find((o) => o.key === t.orderKey)!;
      for (const k of t.itemKeys) {
        expect(order.items.find((i) => i.key === k)!.kitchenStation).toBe('Kitchen');
      }
    }
  });

  it('has one open „request_bill" guest request on an open table', () => {
    const s = buildDemoScenario(NOW, SEED);
    expect(s.guestRequests).toHaveLength(1);
    expect(s.guestRequests[0].type).toBe('request_bill');
    const openTables = s.orders.filter((o) => o.status !== 'closed').map((o) => o.tableKey);
    expect(openTables).toContain(s.guestRequests[0].tableKey);
  });

  it('has a closed morning cash session that reconciles to zero variance and an open evening one', () => {
    const s = buildDemoScenario(NOW, SEED);
    const [morning, evening] = s.cashSessions;
    expect(morning.status).toBe('closed');
    expect(evening.status).toBe('open');
    const cashIn = (key: string) =>
      s.orders
        .flatMap((o) => o.payments)
        .filter((p) => p.cashSessionKey === key)
        .reduce((sum, p) => sum + p.amountMinor, 0);
    expect(morning.expectedCashMinor).toBe(morning.openingFloatMinor + cashIn(morning.key));
    expect(morning.closingCountMinor).toBe(morning.expectedCashMinor);
    expect(morning.varianceMinor).toBe(0);
    expect(evening.closedAt).toBeNull();
    for (const p of s.orders.flatMap((o) => o.payments)) {
      expect(p.cashSessionKey === null).toBe(p.method !== 'CASH');
    }
  });

  it('has exactly 3 inventory items below their reorder level', () => {
    const below = buildDemoScenario(NOW, SEED).inventory.items.filter(
      (i) => i.onHand < i.reorderLevel
    );
    expect(below.map((i) => i.sku).sort()).toEqual(['INV-KACK', 'INV-KAFA', 'INV-MLEKO']);
  });

  it('uses the required modifier groups defaults and only modifiers from assigned groups', () => {
    const s = buildDemoScenario(NOW, SEED);
    const groups = new Map(s.modifierGroups.map((g) => [g.key, g]));
    for (const it of s.orders.flatMap((o) => o.items)) {
      const product = s.products.find((p) => p.key === it.productKey)!;
      for (const m of it.modifiers) expect(product.modifierGroupKeys).toContain(m.groupKey);
      for (const gk of product.modifierGroupKeys) {
        const g = groups.get(gk)!;
        const chosen = it.modifiers.filter((m) => m.groupKey === gk).length;
        expect(chosen).toBeGreaterThanOrEqual(g.minSelect);
        expect(chosen).toBeLessThanOrEqual(g.maxSelect);
      }
    }
  });

  it('works early in the morning (before 09:00 local) without future timestamps', () => {
    const early = new Date('2026-09-27T05:10:00.000Z'); // 07:10 Belgrade
    const s = buildDemoScenario(early, SEED);
    expect(s.businessDate).toBe('2026-09-27');
    for (const o of s.orders) expect(o.openedAt.getTime()).toBeLessThanOrEqual(early.getTime());
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run (from `apps/cloud-api`, packages built): `npx jest src/modules/demo-tenant/scenario`
Expected: FAIL — `Cannot find module './build-demo-scenario'`.

- [ ] **Step 3: Implement**

`scenario/rng.ts`:

```ts
/**
 * mulberry32 — tiny seeded PRNG. The demo must look the same after every reset
 * (spec §5 "deterministic for a fixed seed"), which Math.random cannot give.
 */
export type Rng = () => number;

export function createRng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pick<T>(rng: Rng, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)];
}
```

`scenario/demo-scenario.types.ts`:

```ts
import type { OrderTotals } from '../../orders/order-pricing';

/**
 * The demo scenario as plain data. Every cross-reference is a local string key,
 * never a UUID: the same scenario is written into many tenants (and rewritten on
 * every reset), and primary keys are global, so the writer mints the UUIDs.
 */
export interface DemoTaxProfile {
  key: string;
  code: string;
  name: string;
  rateBps: number;
  rateType: 'standard' | 'reduced';
  isDefault: boolean;
}
export interface DemoCategory {
  key: string;
  code: string;
  name: string;
  displayOrder: number;
  color: string;
  icon: string;
}
export interface DemoModifier {
  key: string;
  name: string;
  priceDeltaMinor: number;
  isDefault: boolean;
  displayOrder: number;
}
export interface DemoModifierGroup {
  key: string;
  code: string;
  name: string;
  minSelect: number;
  maxSelect: number;
  isRequired: boolean;
  displayOrder: number;
  modifiers: DemoModifier[];
}
export interface DemoVariant {
  key: string;
  name: string;
  sku: string;
  priceDeltaMinor: number;
  isDefault: boolean;
  displayOrder: number;
}
export interface DemoProduct {
  key: string;
  sku: string;
  name: string;
  categoryKey: string;
  taxKey: string;
  basePriceMinor: number;
  kitchenStation: 'Kitchen' | 'Beverages' | 'Pastry';
  preparationMinutes: number;
  allergens: string[];
  tags: string[];
  displayOrder: number;
  modifierGroupKeys: string[];
  variants: DemoVariant[];
}
export interface DemoPaymentMethod {
  key: 'CASH' | 'CARD' | 'VOUCHER';
  name: string;
  type: 'cash' | 'card' | 'voucher';
  requiresReference: boolean;
  displayOrder: number;
}
export interface DemoRole {
  key: string;
  name: string;
  description: string;
  isSystem: boolean;
  permissions: string[];
}
export interface DemoEmployee {
  key: string;
  code: string;
  firstName: string;
  lastName: string;
  email: string;
  roleKey: string;
  pin: string;
  hasPassword: boolean;
}
export interface DemoStation {
  key: 'Kitchen' | 'Beverages' | 'Pastry';
  code: string;
  name: string;
  displayOrder: number;
  settings: Record<string, unknown>;
}
export interface DemoTable {
  key: string;
  number: number;
  capacity: number;
  position: { x: number; y: number };
}
export interface DemoArea {
  key: string;
  code: string;
  name: string;
  type: 'dining_room' | 'terrace' | 'bar';
  displayOrder: number;
  tables: DemoTable[];
}

export interface DemoOrderItemModifier {
  groupKey: string;
  modifierKey: string;
  name: string;
  priceDeltaMinor: number;
}
export interface DemoOrderItem {
  key: string;
  productKey: string;
  productName: string;
  quantity: number;
  unitPriceMinor: number;
  taxRateBps: number;
  modifiers: DemoOrderItemModifier[];
  note: string | null;
  kitchenStation: DemoProduct['kitchenStation'];
  status: 'sent' | 'served';
  totals: OrderTotals;
}
export interface DemoPayment {
  method: 'CASH' | 'CARD';
  amountMinor: number;
  capturedAt: Date;
  cashSessionKey: string | null;
  reference: string | null;
}
export type DemoBand = 'breakfast' | 'lunch' | 'dinner' | 'open';
export interface DemoOrder {
  key: string;
  orderNumber: number;
  tableKey: string | null;
  employeeKey: string;
  status: 'closed' | 'sent';
  band: DemoBand;
  guestCount: number;
  openedAt: Date;
  closedAt: Date | null;
  items: DemoOrderItem[];
  totals: OrderTotals;
  payments: DemoPayment[];
}
export interface DemoCashSession {
  key: string;
  employeeKey: string;
  status: 'closed' | 'open';
  openingFloatMinor: number;
  openedAt: Date;
  closedAt: Date | null;
  expectedCashMinor: number | null;
  closingCountMinor: number | null;
  varianceMinor: number | null;
  note: string;
}
export interface DemoProductionTicket {
  key: string;
  orderKey: string;
  stationKey: 'Kitchen';
  status: 'queued' | 'preparing' | 'ready';
  sentAt: Date;
  firstStartedAt: Date | null;
  readyAt: Date | null;
  itemKeys: string[];
}
export interface DemoGuestRequest {
  tableKey: string;
  type: 'request_bill';
  createdAt: Date;
}
export interface DemoInventoryItem {
  key: string;
  sku: string;
  name: string;
  unitCode: string;
  category: string;
  reorderLevel: number;
  onHand: number;
  costMinor: number;
}
export interface DemoInventory {
  warehouse: { code: string; name: string };
  units: Array<{
    code: string;
    name: string;
    abbreviation: string;
    type: 'count' | 'weight' | 'volume';
  }>;
  items: DemoInventoryItem[];
}

export interface DemoScenario {
  seedVersion: number;
  businessDate: string;
  generatedAt: Date;
  taxProfiles: DemoTaxProfile[];
  categories: DemoCategory[];
  modifierGroups: DemoModifierGroup[];
  products: DemoProduct[];
  paymentMethods: DemoPaymentMethod[];
  roles: DemoRole[];
  employees: DemoEmployee[];
  stations: DemoStation[];
  areas: DemoArea[];
  orders: DemoOrder[];
  cashSessions: DemoCashSession[];
  productionTickets: DemoProductionTicket[];
  guestRequests: DemoGuestRequest[];
  inventory: DemoInventory;
}
```

> Implementer note: before committing, run `pnpm exec prettier --write` on this file — the one-line interfaces above are for plan density; Prettier will expand them.

Before writing `demo-menu.ts`, check the unit enum: `Grep` for `unitTypeEnum = pgEnum` in `schema/index.ts` and use its exact literals for `units[].type` (the plan assumes `'count' | 'weight' | 'volume'`; if the enum differs, change both the type and the data to the enum's values).

`scenario/demo-menu.ts` (data copied from `seed.ts` so the demo matches the rest of the product's screenshots):

```ts
import type {
  DemoArea,
  DemoCategory,
  DemoEmployee,
  DemoInventory,
  DemoModifierGroup,
  DemoPaymentMethod,
  DemoProduct,
  DemoRole,
  DemoStation,
  DemoTaxProfile,
} from './demo-scenario.types';

const rsd = (dinars: number): number => Math.round(dinars * 100);

export const DEMO_TAX_PROFILES: DemoTaxProfile[] = [
  {
    key: 'VAT20',
    code: 'VAT20',
    name: 'PDV 20%',
    rateBps: 2000,
    rateType: 'standard',
    isDefault: true,
  },
  {
    key: 'VAT10',
    code: 'VAT10',
    name: 'PDV 10%',
    rateBps: 1000,
    rateType: 'reduced',
    isDefault: false,
  },
];

export const DEMO_CATEGORIES: DemoCategory[] = [
  {
    key: 'HOT',
    code: 'HOT',
    name: 'Topli napitci',
    displayOrder: 1,
    color: '#A0522D',
    icon: 'coffee',
  },
  {
    key: 'COLD',
    code: 'COLD',
    name: 'Hladni napitci',
    displayOrder: 2,
    color: '#1E90FF',
    icon: 'glass',
  },
  { key: 'PIZZA', code: 'PIZZA', name: 'Pice', displayOrder: 3, color: '#D2691E', icon: 'pizza' },
  { key: 'GRILL', code: 'GRILL', name: 'Roštilj', displayOrder: 4, color: '#8B0000', icon: 'meat' },
  { key: 'DES', code: 'DES', name: 'Dezerti', displayOrder: 5, color: '#C71585', icon: 'cake' },
];

export const DEMO_MODIFIER_GROUPS: DemoModifierGroup[] = [
  {
    key: 'SIZE',
    code: 'SIZE',
    name: 'Veličina',
    minSelect: 0,
    maxSelect: 1,
    isRequired: false,
    displayOrder: 1,
    modifiers: [
      { key: 'SIZE-S', name: 'Mala', priceDeltaMinor: 0, isDefault: true, displayOrder: 1 },
      {
        key: 'SIZE-M',
        name: 'Srednja',
        priceDeltaMinor: rsd(100),
        isDefault: false,
        displayOrder: 2,
      },
      {
        key: 'SIZE-L',
        name: 'Velika',
        priceDeltaMinor: rsd(200),
        isDefault: false,
        displayOrder: 3,
      },
    ],
  },
  {
    key: 'MILK',
    code: 'MILK',
    name: 'Mleko',
    minSelect: 1,
    maxSelect: 1,
    isRequired: true,
    displayOrder: 2,
    modifiers: [
      { key: 'MILK-NONE', name: 'Bez mleka', priceDeltaMinor: 0, isDefault: true, displayOrder: 1 },
      { key: 'MILK-COW', name: 'Kravlje', priceDeltaMinor: 0, isDefault: false, displayOrder: 2 },
      {
        key: 'MILK-OAT',
        name: 'Ovseno',
        priceDeltaMinor: rsd(50),
        isDefault: false,
        displayOrder: 3,
      },
      {
        key: 'MILK-ALM',
        name: 'Bademovo',
        priceDeltaMinor: rsd(80),
        isDefault: false,
        displayOrder: 4,
      },
    ],
  },
  {
    key: 'CRUST',
    code: 'CRUST',
    name: 'Vrsta kore',
    minSelect: 1,
    maxSelect: 1,
    isRequired: true,
    displayOrder: 3,
    modifiers: [
      { key: 'CRUST-CLS', name: 'Klasična', priceDeltaMinor: 0, isDefault: true, displayOrder: 1 },
      {
        key: 'CRUST-INT',
        name: 'Integralna',
        priceDeltaMinor: rsd(60),
        isDefault: false,
        displayOrder: 2,
      },
    ],
  },
  {
    key: 'EXTRAS',
    code: 'EXTRAS',
    name: 'Dodaci',
    minSelect: 0,
    maxSelect: 3,
    isRequired: false,
    displayOrder: 4,
    modifiers: [
      {
        key: 'EX-CHEESE',
        name: 'Extra kačkavalj',
        priceDeltaMinor: rsd(150),
        isDefault: false,
        displayOrder: 1,
      },
      {
        key: 'EX-MUSH',
        name: 'Pecurke',
        priceDeltaMinor: rsd(100),
        isDefault: false,
        displayOrder: 2,
      },
      {
        key: 'EX-PEPP',
        name: 'Pepperoni',
        priceDeltaMinor: rsd(180),
        isDefault: false,
        displayOrder: 3,
      },
    ],
  },
];

const p = (
  sku: string,
  name: string,
  categoryKey: string,
  dinars: number,
  taxKey: 'VAT20' | 'VAT10',
  kitchenStation: DemoProduct['kitchenStation'],
  preparationMinutes: number,
  allergens: string[],
  tags: string[],
  displayOrder: number,
  modifierGroupKeys: string[] = [],
  variants: DemoProduct['variants'] = []
): DemoProduct => ({
  key: sku,
  sku,
  name,
  categoryKey,
  taxKey,
  basePriceMinor: rsd(dinars),
  kitchenStation,
  preparationMinutes,
  allergens,
  tags,
  displayOrder,
  modifierGroupKeys,
  variants,
});

export const DEMO_PRODUCTS: DemoProduct[] = [
  p('B-ESPR', 'Espresso', 'HOT', 180, 'VAT20', 'Beverages', 2, [], ['coffee'], 1, ['SIZE', 'MILK']),
  p('B-CAPP', 'Kapučino', 'HOT', 250, 'VAT20', 'Beverages', 3, ['milk'], ['coffee'], 2, [
    'SIZE',
    'MILK',
  ]),
  p('B-LATT', 'Latte', 'HOT', 280, 'VAT20', 'Beverages', 3, ['milk'], ['coffee'], 3, [
    'SIZE',
    'MILK',
  ]),
  p(
    'B-COKE',
    'Coca-Cola',
    'COLD',
    220,
    'VAT20',
    'Beverages',
    1,
    [],
    ['soda'],
    4,
    [],
    [
      {
        key: 'B-COKE-033',
        name: '0.33 l',
        sku: 'B-COKE-033',
        priceDeltaMinor: 0,
        isDefault: true,
        displayOrder: 1,
      },
      {
        key: 'B-COKE-050',
        name: '0.5 l',
        sku: 'B-COKE-050',
        priceDeltaMinor: rsd(80),
        isDefault: false,
        displayOrder: 2,
      },
    ]
  ),
  p('B-WATER', 'Mineralna voda', 'COLD', 180, 'VAT10', 'Beverages', 1, [], ['water'], 5),
  p(
    'P-MARG',
    'Pica Margarita',
    'PIZZA',
    850,
    'VAT10',
    'Kitchen',
    20,
    ['gluten', 'milk'],
    ['pizza'],
    6,
    ['CRUST', 'EXTRAS']
  ),
  p(
    'P-CAPR',
    'Pica Kaprićoza',
    'PIZZA',
    980,
    'VAT10',
    'Kitchen',
    22,
    ['gluten', 'milk'],
    ['pizza'],
    7,
    ['CRUST', 'EXTRAS']
  ),
  p('G-CEVAP', 'Ćevapi (10)', 'GRILL', 690, 'VAT10', 'Kitchen', 15, [], ['grill'], 8),
  p('G-PILE', 'Piletina na žaru', 'GRILL', 1150, 'VAT10', 'Kitchen', 25, [], ['grill'], 9),
  p(
    'D-TIRA',
    'Tiramisu',
    'DES',
    320,
    'VAT20',
    'Pastry',
    2,
    ['egg', 'milk', 'gluten'],
    ['dessert'],
    10
  ),
];

export const DEMO_PAYMENT_METHODS: DemoPaymentMethod[] = [
  { key: 'CASH', name: 'Gotovina', type: 'cash', requiresReference: false, displayOrder: 1 },
  { key: 'CARD', name: 'Kartica', type: 'card', requiresReference: true, displayOrder: 2 },
  { key: 'VOUCHER', name: 'Vaučer', type: 'voucher', requiresReference: true, displayOrder: 3 },
];

// Same role set as seed.ts (roleSpecs), including 'QR Gost' so a guest session
// on a demo table resolves to the same role GuestService expects.
export const DEMO_ROLES: DemoRole[] = [
  {
    key: 'owner',
    name: 'Owner',
    description: 'Vlasnik — pun pristup',
    isSystem: true,
    permissions: [],
  },
  {
    key: 'admin',
    name: 'Admin',
    description: 'Administrator — pun pristup',
    isSystem: true,
    permissions: [],
  },
  {
    key: 'cashier',
    name: 'Kasir',
    description: 'Kasir — prodaja i plaćanja',
    isSystem: false,
    permissions: [
      'orders.create',
      'orders.read',
      'orders.add_item',
      'orders.send',
      'orders.cancel_sent_item',
      'orders.cancel_order',
      'payments.create',
      'payments.view',
      'cash_shifts.open',
      'cash_shifts.close',
      'cash_shifts.cash_in',
      'work_shifts.clock',
      'roster.view',
    ],
  },
  {
    key: 'waiter',
    name: 'Konobar',
    description: 'Konobar — prijem narudžbina',
    isSystem: false,
    permissions: [
      'orders.create',
      'orders.read',
      'orders.add_item',
      'orders.send',
      'work_shifts.clock',
      'roster.view',
    ],
  },
  {
    key: 'qr_guest',
    name: 'QR Gost',
    isSystem: false,
    description: 'Samostalno naručivanje putem QR koda — bez pristupa tuđim narudžbama',
    permissions: ['orders.create', 'orders.add_item', 'orders.send'],
  },
];

// PINs are deliberately fixed and shown in central admin after create/reset:
// the salesperson types them on the till during the meeting.
export const DEMO_EMPLOYEES: DemoEmployee[] = [
  {
    key: 'owner',
    code: 'EMP001',
    firstName: 'Marko',
    lastName: 'Marković',
    email: 'marko@demo.rs',
    roleKey: 'owner',
    pin: '1234',
    hasPassword: true,
  },
  {
    key: 'cashier',
    code: 'EMP002',
    firstName: 'Jelena',
    lastName: 'Jovanović',
    email: 'jelena@demo.rs',
    roleKey: 'cashier',
    pin: '2345',
    hasPassword: true,
  },
  {
    key: 'waiter',
    code: 'EMP003',
    firstName: 'Nikola',
    lastName: 'Nikolić',
    email: 'nikola@demo.rs',
    roleKey: 'waiter',
    pin: '3456',
    hasPassword: true,
  },
];

export const DEMO_STATIONS: DemoStation[] = [
  {
    key: 'Kitchen',
    code: 'Kitchen',
    name: 'Kuhinja',
    displayOrder: 1,
    settings: { showModifiers: true },
  },
  {
    key: 'Beverages',
    code: 'Beverages',
    name: 'Piće',
    displayOrder: 2,
    settings: { showModifiers: true },
  },
  {
    key: 'Pastry',
    code: 'Pastry',
    name: 'Poslastičarnica',
    displayOrder: 3,
    settings: { showModifiers: false },
  },
];

const grid = (index: number) => ({
  x: 90 + (index % 4) * 170,
  y: 90 + Math.floor(index / 4) * 170,
});
const tablesOf = (areaKey: string, caps: number[]) =>
  caps.map((capacity, i) => ({
    key: `${areaKey}-${i + 1}`,
    number: i + 1,
    capacity,
    position: grid(i),
  }));

export const DEMO_AREAS: DemoArea[] = [
  {
    key: 'SALA',
    code: 'SALA',
    name: 'Sala',
    type: 'dining_room',
    displayOrder: 1,
    tables: tablesOf('SALA', [4, 4, 4, 4, 2, 2, 6, 6]),
  },
  {
    key: 'TERASA',
    code: 'TERASA',
    name: 'Terasa',
    type: 'terrace',
    displayOrder: 2,
    tables: tablesOf('TERASA', [4, 4, 4, 2]),
  },
  {
    key: 'SANK',
    code: 'SANK',
    name: 'Šank',
    type: 'bar',
    displayOrder: 3,
    tables: tablesOf('SANK', [1, 1]),
  },
];

export const DEMO_INVENTORY: DemoInventory = {
  warehouse: { code: 'MAG1', name: 'Glavni magacin' },
  units: [
    { code: 'KOM', name: 'Komad', abbreviation: 'kom', type: 'count' },
    { code: 'KG', name: 'Kilogram', abbreviation: 'kg', type: 'weight' },
    { code: 'L', name: 'Litar', abbreviation: 'l', type: 'volume' },
  ],
  // Exactly three below reorder level (spec §3.2): coffee, milk, cheese.
  items: [
    {
      key: 'INV-KAFA',
      sku: 'INV-KAFA',
      name: 'Kafa u zrnu',
      unitCode: 'KG',
      category: 'Napici',
      reorderLevel: 2,
      onHand: 0.8,
      costMinor: rsd(2400),
    },
    {
      key: 'INV-MLEKO',
      sku: 'INV-MLEKO',
      name: 'Mleko 2,8%',
      unitCode: 'L',
      category: 'Mlečni proizvodi',
      reorderLevel: 10,
      onHand: 4,
      costMinor: rsd(140),
    },
    {
      key: 'INV-KACK',
      sku: 'INV-KACK',
      name: 'Kačkavalj',
      unitCode: 'KG',
      category: 'Mlečni proizvodi',
      reorderLevel: 4,
      onHand: 1.5,
      costMinor: rsd(1100),
    },
    {
      key: 'INV-BRASNO',
      sku: 'INV-BRASNO',
      name: 'Brašno T-500',
      unitCode: 'KG',
      category: 'Suvi proizvodi',
      reorderLevel: 15,
      onHand: 40,
      costMinor: rsd(90),
    },
    {
      key: 'INV-SOS',
      sku: 'INV-SOS',
      name: 'Paradajz sos',
      unitCode: 'KG',
      category: 'Suvi proizvodi',
      reorderLevel: 5,
      onHand: 12,
      costMinor: rsd(320),
    },
    {
      key: 'INV-MESO',
      sku: 'INV-MESO',
      name: 'Mleveno meso',
      unitCode: 'KG',
      category: 'Meso',
      reorderLevel: 6,
      onHand: 14,
      costMinor: rsd(950),
    },
    {
      key: 'INV-PILE',
      sku: 'INV-PILE',
      name: 'Pileći file',
      unitCode: 'KG',
      category: 'Meso',
      reorderLevel: 5,
      onHand: 9,
      costMinor: rsd(780),
    },
    {
      key: 'INV-COKE',
      sku: 'INV-COKE',
      name: 'Coca-Cola 0,33',
      unitCode: 'KOM',
      category: 'Piće',
      reorderLevel: 48,
      onHand: 96,
      costMinor: rsd(85),
    },
  ],
};
```

`scenario/build-demo-scenario.ts`:

```ts
import { calculateOrderItemTotals, sumTotals } from '../../orders/order-pricing';
import {
  DEMO_AREAS,
  DEMO_CATEGORIES,
  DEMO_EMPLOYEES,
  DEMO_INVENTORY,
  DEMO_MODIFIER_GROUPS,
  DEMO_PAYMENT_METHODS,
  DEMO_PRODUCTS,
  DEMO_ROLES,
  DEMO_STATIONS,
  DEMO_TAX_PROFILES,
} from './demo-menu';
import { createRng, pick, type Rng } from './rng';
import type {
  DemoBand,
  DemoCashSession,
  DemoGuestRequest,
  DemoOrder,
  DemoOrderItem,
  DemoOrderItemModifier,
  DemoPayment,
  DemoProduct,
  DemoProductionTicket,
  DemoScenario,
} from './demo-scenario.types';

/** Bump when the generated content changes shape; stored in tenants.demo_seed_version. */
export const DEMO_SEED_VERSION = 1;

const MINUTE = 60_000;
const OPENING_HOUR = 7;
/** Longest open→close span of a paid order; bands are placed so closedAt <= now. */
const MAX_VISIT_MINUTES = 75;
const OPENING_FLOAT_MINOR = 2_000_000; // 20 000 RSD

const BANDS: Array<{ band: Exclude<DemoBand, 'open'>; count: number; from: number; to: number }> = [
  { band: 'breakfast', count: 12, from: 0, to: 0.25 },
  { band: 'lunch', count: 27, from: 0.35, to: 0.6 },
  { band: 'dinner', count: 21, from: 0.75, to: 1 },
];

const BREAKFAST_POOL = ['B-ESPR', 'B-CAPP', 'B-LATT', 'B-WATER', 'D-TIRA'];
const KITCHEN_POOL = ['P-MARG', 'P-CAPR', 'G-CEVAP', 'G-PILE'];
const NOTES = ['Bez luka', 'Dobro pečeno', 'Bez ljutog'];

/** YYYY-MM-DD of `now` in `timezone` — the key analytics groups orders by. */
export function localBusinessDate(now: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function localMinutesOfDay(now: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const hour = Number(parts.find((x) => x.type === 'hour')!.value);
  const minute = Number(parts.find((x) => x.type === 'minute')!.value);
  return hour * 60 + minute;
}

/**
 * The trading window the paid orders are spread over: from 07:00 local to now.
 * Before 09:00 there is not enough "today" to show three peaks, so the window
 * falls back to the last 12 hours — timestamps then start yesterday evening, but
 * businessDate stays today (spec: businessDate = today), which is what reports use.
 */
function tradingWindowMinutes(now: Date, timezone: string): number {
  const sinceOpening = localMinutesOfDay(now, timezone) - OPENING_HOUR * 60;
  return sinceOpening >= 120 ? sinceOpening : 12 * 60;
}

function chooseModifiers(rng: Rng, product: DemoProduct): DemoOrderItemModifier[] {
  const chosen: DemoOrderItemModifier[] = [];
  for (const groupKey of product.modifierGroupKeys) {
    const group = DEMO_MODIFIER_GROUPS.find((g) => g.key === groupKey)!;
    const fallback = group.modifiers.find((m) => m.isDefault) ?? group.modifiers[0];
    if (group.isRequired) {
      const m = rng() < 0.3 ? pick(rng, group.modifiers) : fallback;
      chosen.push({
        groupKey,
        modifierKey: m.key,
        name: m.name,
        priceDeltaMinor: m.priceDeltaMinor,
      });
    } else if (rng() < 0.25) {
      const m = pick(
        rng,
        group.modifiers.filter((x) => !x.isDefault)
      );
      chosen.push({
        groupKey,
        modifierKey: m.key,
        name: m.name,
        priceDeltaMinor: m.priceDeltaMinor,
      });
    }
  }
  return chosen;
}

function buildItem(
  rng: Rng,
  orderKey: string,
  index: number,
  sku: string,
  status: DemoOrderItem['status']
): DemoOrderItem {
  const product = DEMO_PRODUCTS.find((x) => x.sku === sku)!;
  const tax = DEMO_TAX_PROFILES.find((t) => t.key === product.taxKey)!;
  const modifiers = chooseModifiers(rng, product);
  const quantity = rng() < 0.2 ? 2 : 1;
  const note = product.kitchenStation === 'Kitchen' && rng() < 0.1 ? pick(rng, NOTES) : null;
  const totals = calculateOrderItemTotals({
    quantity,
    unitPriceMinor: product.basePriceMinor,
    taxRateBps: tax.rateBps,
    modifiers: modifiers.map((m) => ({ priceDeltaMinor: m.priceDeltaMinor, quantity: 1 })),
  });
  return {
    key: `${orderKey}-i${index + 1}`,
    productKey: product.key,
    productName: product.name,
    quantity,
    unitPriceMinor: product.basePriceMinor,
    taxRateBps: tax.rateBps,
    modifiers,
    note,
    kitchenStation: product.kitchenStation,
    status,
    totals,
  };
}

function orderTotals(items: DemoOrderItem[]) {
  const { tipMinor: _tip, ...totals } = sumTotals(items.map((i) => i.totals));
  return totals;
}

export function buildDemoScenario(
  now: Date,
  rngSeed: number,
  timezone = 'Europe/Belgrade'
): DemoScenario {
  const rng = createRng(rngSeed);
  const windowMinutes = tradingWindowMinutes(now, timezone);
  const windowStart = new Date(now.getTime() - windowMinutes * MINUTE);
  const span = windowMinutes - MAX_VISIT_MINUTES;
  const midShift = new Date(windowStart.getTime() + (windowMinutes / 2) * MINUTE);
  const allTables = DEMO_AREAS.flatMap((a) => a.tables.map((t) => t.key));
  const openTables = DEMO_AREAS[0].tables.slice(0, 6).map((t) => t.key);

  const orders: DemoOrder[] = [];
  let orderNumber = 0;

  for (const band of BANDS) {
    for (let i = 0; i < band.count; i++) {
      orderNumber += 1;
      const key = `o${orderNumber}`;
      // Evenly spaced inside the band with a little jitter; ordered in time.
      const f = band.from + ((i + 0.2 + rng() * 0.6) / band.count) * (band.to - band.from);
      const openedAt = new Date(windowStart.getTime() + Math.floor(f * span) * MINUTE);
      const closedAt = new Date(openedAt.getTime() + (25 + Math.floor(rng() * 50)) * MINUTE);
      const pool = band.band === 'breakfast' ? BREAKFAST_POOL : DEMO_PRODUCTS.map((x) => x.sku);
      const itemCount = 1 + Math.floor(rng() * 4);
      const items = Array.from({ length: itemCount }, (_, idx) =>
        buildItem(rng, key, idx, pick(rng, pool), 'served')
      );
      const totals = orderTotals(items);
      const method: DemoPayment['method'] = rng() < 0.6 ? 'CARD' : 'CASH';
      const payments: DemoPayment[] = [
        {
          method,
          amountMinor: totals.totalMinor,
          capturedAt: closedAt,
          cashSessionKey:
            method === 'CASH' ? (closedAt < midShift ? 'cs-morning' : 'cs-evening') : null,
          reference:
            method === 'CARD' ? `AUTH-${String(100000 + orderNumber * 7919).slice(-6)}` : null,
        },
      ];
      orders.push({
        key,
        orderNumber,
        tableKey: pick(rng, allTables),
        employeeKey: rng() < 0.5 ? 'waiter' : 'cashier',
        status: 'closed',
        band: band.band,
        guestCount: 1 + Math.floor(rng() * 4),
        openedAt,
        closedAt,
        items,
        totals,
        payments,
      });
    }
  }

  // Six open tables in the dining room; the first three carry a Kitchen item
  // so each can have a KDS ticket.
  openTables.forEach((tableKey, i) => {
    orderNumber += 1;
    const key = `o${orderNumber}`;
    const openedAt = new Date(now.getTime() - (10 + i * 7) * MINUTE);
    const first = i < 3 ? pick(rng, KITCHEN_POOL) : pick(rng, BREAKFAST_POOL);
    const rest = Array.from({ length: Math.floor(rng() * 3) }, () =>
      pick(
        rng,
        DEMO_PRODUCTS.map((x) => x.sku)
      )
    );
    const items = [first, ...rest].map((sku, idx) => buildItem(rng, key, idx, sku, 'sent'));
    orders.push({
      key,
      orderNumber,
      tableKey,
      employeeKey: 'waiter',
      status: 'sent',
      band: 'open',
      guestCount: 2 + Math.floor(rng() * 3),
      openedAt,
      closedAt: null,
      items,
      totals: orderTotals(items),
      payments: [],
    });
  });

  const openOrders = orders.filter((o) => o.status === 'sent');
  const ticketStatuses: DemoProductionTicket['status'][] = ['queued', 'preparing', 'ready'];
  const productionTickets: DemoProductionTicket[] = ticketStatuses.map((status, i) => {
    const order = openOrders[i];
    const sentAt = new Date(order.openedAt.getTime() + 2 * MINUTE);
    return {
      key: `t${i + 1}`,
      orderKey: order.key,
      stationKey: 'Kitchen',
      status,
      sentAt,
      firstStartedAt: status === 'queued' ? null : new Date(sentAt.getTime() + 3 * MINUTE),
      readyAt: status === 'ready' ? new Date(sentAt.getTime() + 8 * MINUTE) : null,
      itemKeys: order.items.filter((it) => it.kitchenStation === 'Kitchen').map((it) => it.key),
    };
  });

  const guestRequests: DemoGuestRequest[] = [
    {
      tableKey: openOrders[3].tableKey!,
      type: 'request_bill',
      createdAt: new Date(now.getTime() - 3 * MINUTE),
    },
  ];

  const cashIn = (key: string) =>
    orders
      .flatMap((o) => o.payments)
      .filter((p) => p.cashSessionKey === key)
      .reduce((s, p) => s + p.amountMinor, 0);
  const expectedMorning = OPENING_FLOAT_MINOR + cashIn('cs-morning');
  const cashSessions: DemoCashSession[] = [
    {
      key: 'cs-morning',
      employeeKey: 'cashier',
      status: 'closed',
      openingFloatMinor: OPENING_FLOAT_MINOR,
      openedAt: new Date(windowStart.getTime() - 15 * MINUTE),
      closedAt: midShift,
      expectedCashMinor: expectedMorning,
      closingCountMinor: expectedMorning,
      varianceMinor: 0,
      note: 'Demo kasa — jutarnja smena',
    },
    {
      key: 'cs-evening',
      employeeKey: 'cashier',
      status: 'open',
      openingFloatMinor: OPENING_FLOAT_MINOR,
      openedAt: new Date(midShift.getTime() + 5 * MINUTE),
      closedAt: null,
      expectedCashMinor: null,
      closingCountMinor: null,
      varianceMinor: null,
      note: 'Demo kasa — večernja smena',
    },
  ];

  return {
    seedVersion: DEMO_SEED_VERSION,
    businessDate: localBusinessDate(now, timezone),
    generatedAt: now,
    taxProfiles: DEMO_TAX_PROFILES,
    categories: DEMO_CATEGORIES,
    modifierGroups: DEMO_MODIFIER_GROUPS,
    products: DEMO_PRODUCTS,
    paymentMethods: DEMO_PAYMENT_METHODS,
    roles: DEMO_ROLES,
    employees: DEMO_EMPLOYEES,
    stations: DEMO_STATIONS,
    areas: DEMO_AREAS,
    orders,
    cashSessions,
    productionTickets,
    guestRequests,
    inventory: DEMO_INVENTORY,
  };
}
```

Note: an evening cash payment captured _after_ `midShift` but _before_ the evening session's `openedAt` (a 5-minute gap) is still assigned to `cs-evening`; the morning/evening test above only checks the sum per key, which is correct. Do not "fix" the gap by moving payments.

- [ ] **Step 4: Run to verify it passes**

Run: `npx jest src/modules/demo-tenant/scenario` → PASS (12 tests).
If "has exactly 3 inventory items below" fails, the data file was edited — restore the numbers above.

- [ ] **Step 5: Mutation check (the tests must be able to fail)**

1. In `buildItem`, replace `modifiers: modifiers.map(...)` passed to `calculateOrderItemTotals` with `modifiers: []`. Run the spec → "computes every line and order total" must FAIL. Revert.
2. In `buildDemoScenario`, change `rngSeed` to `42` inside `createRng(...)`. Run → "changes with the seed" must FAIL. Revert.
3. Change dinner `count: 21` to `22`. Run → band test must FAIL. Revert.

- [ ] **Step 6: Commit**

```bash
pnpm exec prettier --write apps/cloud-api/src/modules/demo-tenant/scenario
git add apps/cloud-api/src/modules/demo-tenant/scenario
git commit -m "Add deterministic demo scenario builder

Pure data out of (now, seed) so reset reproduces the same restaurant, with
every total computed by the live order-pricing code.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: Table policy registry, scenario writer and purger

**Files:**

- Create: `apps/cloud-api/src/modules/demo-tenant/demo-table-policy.ts`
- Create: `apps/cloud-api/src/modules/demo-tenant/demo-scenario.writer.ts`
- Create: `apps/cloud-api/src/modules/demo-tenant/demo-data-purger.ts`
- Create: `apps/cloud-api/test/postgres/demo-fixtures.ts`
- Modify: `apps/cloud-api/test/postgres/demo-table-policy.postgres.spec.ts` (add policy tests)
- Create: `apps/cloud-api/test/postgres/demo-scenario-writer.postgres.spec.ts`

**Interfaces:**

- Consumes: `DemoScenario` (Task 2), `schema.tenants.isDemo` (Task 1).
- Produces:
  - `type DemoScope = { via: 'self' } | { via: 'tenant_id' } | { via: 'parent'; column: string; parent: string }`
  - `type DemoTablePolicy = { kind: 'global'; reason: string } | { kind: 'preserve'; scope: DemoScope; reason: string } | { kind: 'reset'; scope: DemoScope }`
  - `DEMO_TABLE_POLICY: Readonly<Record<string, DemoTablePolicy>>`
  - `DEMO_RESET_DELETE_ORDER: readonly string[]`, `DEMO_TEARDOWN_DELETE_ORDER: readonly string[]`
  - `tenantScopeSql(table: string, tenantId: string): SQL`
  - `writeDemoScenario(tx: DemoTx, input: { tenantId: string; locationId: string; scenario: DemoScenario; secrets: DemoSecrets }): Promise<DemoWriteResult>`
  - `type DemoSecrets = { pinHashes: Record<string, string>; passwordHash: string }`
  - `type DemoWriteResult = { counts: Record<string, number> }` (keys are SQL table names)
  - `hashDemoSecrets(scenario: DemoScenario): Promise<DemoSecrets>`
  - `purgeDemoBusinessData(tx: DemoTx, tenantId: string): Promise<void>`
  - `teardownDemoTenant(tx: DemoTx, tenantId: string): Promise<void>`
  - `type DemoTx = NodePgDatabase<typeof schema>` (a transaction handle is structurally compatible for everything used here)
  - test helpers `createTenantShell(db, label, isDemo)`, `fillEveryTenantTable(db, tenantId, locationId)`, `countTenantRows(db, tenantId): Promise<Record<string, number>>`

- [ ] **Step 1: Write the failing policy tests**

Append to `demo-table-policy.postgres.spec.ts` (same `describe`, add imports at the top):

```ts
import {
  DEMO_RESET_DELETE_ORDER,
  DEMO_TABLE_POLICY,
  DEMO_TEARDOWN_DELETE_ORDER,
} from '../../src/modules/demo-tenant/demo-table-policy';
```

```ts
async function publicTables(): Promise<string[]> {
  const { rows } = (await db.execute(sql`
      select table_name from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE'
      order by table_name
    `)) as unknown as { rows: Array<{ table_name: string }> };
  return rows.map((r) => r.table_name);
}

it('classifies every table in the public schema (a new table without a policy fails here)', async () => {
  const tables = await publicTables();
  // Guard against a vacuous pass on an unmigrated database.
  expect(tables.length).toBeGreaterThanOrEqual(71);
  expect(Object.keys(DEMO_TABLE_POLICY).sort()).toEqual(tables);
});

it('never classifies a tenant_id table as global', async () => {
  const { rows } = (await db.execute(sql`
      select table_name from information_schema.columns
      where table_schema = 'public' and column_name = 'tenant_id'
    `)) as unknown as { rows: Array<{ table_name: string }> };
  expect(rows.length).toBeGreaterThan(40);
  const global = rows
    .map((r) => r.table_name)
    .filter((t) => DEMO_TABLE_POLICY[t]?.kind === 'global');
  expect(global).toEqual([]);
});

it('gives every parent-scoped table a real FK column to a tenant-scoped parent', async () => {
  for (const [table, policy] of Object.entries(DEMO_TABLE_POLICY)) {
    if (policy.kind === 'global' || policy.scope.via !== 'parent') continue;
    const { rows } = (await db.execute(sql`
        select 1 from information_schema.columns
        where table_schema = 'public' and table_name = ${table} and column_name = ${policy.scope.column}
      `)) as unknown as { rows: unknown[] };
    expect({ table, found: rows.length }).toEqual({ table, found: 1 });
    expect(DEMO_TABLE_POLICY[policy.scope.parent]?.kind).not.toBe('global');
  }
});

it('deletes every reset table exactly once and tears down every preserve table except tenants', () => {
  const reset = Object.entries(DEMO_TABLE_POLICY)
    .filter(([, p]) => p.kind === 'reset')
    .map(([t]) => t);
  const preserve = Object.entries(DEMO_TABLE_POLICY)
    .filter(([t, p]) => p.kind === 'preserve' && t !== 'tenants')
    .map(([t]) => t);
  expect([...DEMO_RESET_DELETE_ORDER].sort()).toEqual(reset.sort());
  expect(new Set(DEMO_RESET_DELETE_ORDER).size).toBe(DEMO_RESET_DELETE_ORDER.length);
  expect([...DEMO_TEARDOWN_DELETE_ORDER].sort()).toEqual(preserve.sort());
});

it('keeps devices and pairing codes out of reset (spec §3.3)', () => {
  expect(DEMO_TABLE_POLICY.devices.kind).toBe('preserve');
  expect(DEMO_TABLE_POLICY.device_pairing_codes.kind).toBe('preserve');
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npm run test:postgres -- demo-table-policy`
Expected: FAIL — `Cannot find module '../../src/modules/demo-tenant/demo-table-policy'`.

- [ ] **Step 3: Implement the policy**

`demo-table-policy.ts`:

```ts
import { sql, type SQL } from 'drizzle-orm';

/**
 * WHY A REGISTRY OF EVERY TABLE, NOT A LIST OF WHAT RESET DELETES.
 *
 * A reset that walks a hand-kept "delete these" list silently leaks the first
 * table someone adds without updating it — the demo keeps stale rows, or worse,
 * a later author "fixes" it with an unscoped DELETE. Here every table in the
 * public schema must be classified, and demo-table-policy.postgres.spec.ts
 * compares this object against information_schema: a new table fails the build
 * until its author decides global / preserve / reset.
 *
 * - global:   not tenant data at all; reset and delete never touch it.
 * - preserve: tenant identity that must survive reset (spec §3.3: devices and
 *             pairing keep the demo till working; location id and subscription
 *             keep logins and entitlements valid). Only deleted by teardown.
 * - reset:    business data, deleted and regenerated on every reset.
 *
 * Every DELETE is scoped through `tenantScopeSql`, which follows `scope` up to a
 * `tenant_id = $1` predicate, so no statement can reach another tenant's rows.
 */
export type DemoScope =
  { via: 'self' } | { via: 'tenant_id' } | { via: 'parent'; column: string; parent: string };

export type DemoTablePolicy =
  | { kind: 'global'; reason: string }
  | { kind: 'preserve'; scope: DemoScope; reason: string }
  | { kind: 'reset'; scope: DemoScope };

const T = { via: 'tenant_id' } as const;
const child = (column: string, parent: string): DemoScope => ({ via: 'parent', column, parent });
const reset = (scope: DemoScope = T): DemoTablePolicy => ({ kind: 'reset', scope });
const preserve = (reason: string, scope: DemoScope = T): DemoTablePolicy => ({
  kind: 'preserve',
  scope,
  reason,
});
const global = (reason: string): DemoTablePolicy => ({ kind: 'global', reason });

export const DEMO_TABLE_POLICY: Readonly<Record<string, DemoTablePolicy>> = {
  // --- global (platform-wide, no tenant) ---
  plans: global('subscription plan catalog'),
  entitlement_public_keys: global('platform signing keys'),
  central_admin_users: global('platform operators'),
  permissions: global('permission key catalog'),
  device_update_channel_versions: global('release channel catalog'),
  platform_login_background: global('platform branding'),
  platform_turnstile_settings: global('platform anti-bot settings'),
  crash_reports: global('anonymous client crash ingest, no tenant column'),

  // --- preserve (identity; survives reset, removed only by teardown) ---
  tenants: preserve('the demo tenant itself', { via: 'self' }),
  legal_entities: preserve('location.legal_entity_id is RESTRICT; identity'),
  locations: preserve('device, KDS and login config point at this id'),
  subscriptions: preserve('keeps logins entitled across resets'),
  entitlement_snapshots: preserve('signed entitlement for the subscription'),
  devices: preserve('spec §3.3: a paired gateway keeps working after reset'),
  device_pairing_codes: preserve('spec §3.3: pairing survives reset'),
  tenant_module_settings: preserve('central-admin overrides, not demo content'),
  location_module_settings: preserve('module config, not demo content'),
  delivery_platform_configs: preserve('integration config, not demo content'),
  notification_rules: preserve('alert configuration, not demo content'),
  notification_webhook_endpoints: preserve('integration config, not demo content'),
  audit_logs: preserve('history of what operators did, incl. resets'),

  // --- reset, scoped by tenant_id ---
  idempotency_keys: reset(),
  sync_inbox_events: reset(),
  roles: reset(),
  employees: reset(),
  tax_profiles: reset(),
  categories: reset(),
  products: reset(),
  modifier_groups: reset(),
  price_lists: reset(),
  orders: reset(),
  payment_methods: reset(),
  payments: reset(),
  cash_sessions: reset(),
  discounts: reset(),
  shift_roster_entries: reset(),
  shifts: reset(),
  kitchen_stations: reset(),
  production_tickets: reset(),
  units_of_measure: reset(),
  warehouses: reset(),
  suppliers: reset(),
  inventory_products: reset(),
  inventory_levels: reset(),
  inventory_movements: reset(),
  purchase_orders: reset(),
  stock_receipts: reset(),
  stock_counts: reset(),
  product_ingredients: reset(),
  notification_events: reset(),
  notification_deliveries: reset(),
  notification_preferences: reset(), // employee-bound (cascade from employees)
  push_tokens: reset(), // employee-bound (cascade from employees)
  guest_requests: reset(),

  // --- reset, scoped through the parent FK ---
  areas: reset(child('location_id', 'locations')),
  tables: reset(child('area_id', 'areas')),
  employee_roles: reset(child('employee_id', 'employees')),
  role_permissions: reset(child('role_id', 'roles')),
  product_variants: reset(child('product_id', 'products')),
  modifiers: reset(child('group_id', 'modifier_groups')),
  product_modifier_groups: reset(child('product_id', 'products')),
  price_list_items: reset(child('price_list_id', 'price_lists')),
  order_items: reset(child('order_id', 'orders')),
  order_item_modifiers: reset(child('order_item_id', 'order_items')),
  order_status_history: reset(child('order_id', 'orders')),
  payment_allocations: reset(child('payment_id', 'payments')),
  cash_movements: reset(child('cash_session_id', 'cash_sessions')),
  production_ticket_items: reset(child('production_ticket_id', 'production_tickets')),
  purchase_order_lines: reset(child('purchase_order_id', 'purchase_orders')),
  stock_receipt_lines: reset(child('stock_receipt_id', 'stock_receipts')),
  stock_count_lines: reset(child('stock_count_id', 'stock_counts')),
};

/**
 * Children before parents, and every RESTRICT FK's referencing table before the
 * referenced one (payments before orders, shifts before employees, tickets before
 * kitchen_stations, movements before inventory_products/warehouses, products
 * before units_of_measure). A wrong order fails loudly with an FK violation in
 * the Postgres tier; it can never delete another tenant's rows.
 */
export const DEMO_RESET_DELETE_ORDER: readonly string[] = [
  'guest_requests',
  'production_ticket_items',
  'production_tickets',
  'discounts',
  'payment_allocations',
  'cash_movements',
  'payments',
  'cash_sessions',
  'order_item_modifiers',
  'order_status_history',
  'order_items',
  'orders',
  'notification_deliveries',
  'notification_events',
  'notification_preferences',
  'push_tokens',
  'shift_roster_entries',
  'shifts',
  'idempotency_keys',
  'sync_inbox_events',
  'inventory_movements',
  'stock_receipt_lines',
  'stock_receipts',
  'stock_count_lines',
  'stock_counts',
  'purchase_order_lines',
  'purchase_orders',
  'product_ingredients',
  'inventory_levels',
  'inventory_products',
  'units_of_measure',
  'warehouses',
  'suppliers',
  'kitchen_stations',
  'price_list_items',
  'price_lists',
  'product_modifier_groups',
  'product_variants',
  'modifiers',
  'modifier_groups',
  'products',
  'categories',
  'tax_profiles',
  'payment_methods',
  'employee_roles',
  'role_permissions',
  'employees',
  'roles',
  'tables',
  'areas',
];

/** Teardown of a demo tenant after its business data is purged; `tenants` goes last, separately. */
export const DEMO_TEARDOWN_DELETE_ORDER: readonly string[] = [
  'devices',
  'device_pairing_codes',
  'delivery_platform_configs',
  'location_module_settings',
  'tenant_module_settings',
  'notification_rules',
  'notification_webhook_endpoints',
  'entitlement_snapshots',
  'subscriptions',
  'audit_logs',
  'locations',
  'legal_entities',
];

/**
 * The WHERE predicate that confines a statement on `table` to one tenant. Table
 * and column names come only from DEMO_TABLE_POLICY (compile-time constants),
 * never from a request; the tenant id is always a bound parameter.
 */
export function tenantScopeSql(table: string, tenantId: string): SQL {
  const policy = DEMO_TABLE_POLICY[table];
  if (!policy || policy.kind === 'global') {
    throw new Error(`Table ${table} has no tenant scope`);
  }
  const scope = policy.scope;
  if (scope.via === 'self') return sql`${sql.identifier('id')} = ${tenantId}`;
  if (scope.via === 'tenant_id') return sql`${sql.identifier('tenant_id')} = ${tenantId}`;
  return sql`${sql.identifier(scope.column)} in (select ${sql.identifier('id')} from ${sql.identifier(
    scope.parent
  )} where ${tenantScopeSql(scope.parent, tenantId)})`;
}
```

- [ ] **Step 4: Run the policy tests**

Run: `npm run test:postgres -- demo-table-policy` → PASS (6 tests).

- [ ] **Step 5: Mutation check for Review Focus #2**

1. Delete the `guest_requests: reset(),` line → run → "classifies every table" FAILS. Revert.
2. Change `guest_requests: reset(),` to `guest_requests: global('x'),` and delete it from `DEMO_RESET_DELETE_ORDER` → "never classifies a tenant_id table as global" FAILS. Revert.
3. Simulate a new table: append `CREATE TABLE IF NOT EXISTS "demo_probe" ("id" uuid PRIMARY KEY, "tenant_id" uuid);` as a temporary last statement of `0032_demo_tenant_flag.sql` (breakpoint before it), run → "classifies every table" FAILS naming `demo_probe`. Remove the statement.

- [ ] **Step 6: Write the failing writer test and fixtures**

`test/postgres/demo-fixtures.ts`:

```ts
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { DEMO_TABLE_POLICY, tenantScopeSql } from '../../src/modules/demo-tenant/demo-table-policy';
import type { getPostgresTestDb } from './db';

type Db = Awaited<ReturnType<typeof getPostgresTestDb>>;

/** Tenant + legal entity + location — the identity rows DemoTenantService.create writes itself. */
export async function createTenantShell(db: Db, label: string, isDemo: boolean) {
  const suffix = `${label}-${randomUUID().slice(0, 8)}`;
  const [tenant] = await db
    .insert(schema.tenants)
    .values({ name: `Tenant ${suffix}`, slug: `t-${suffix}`, isDemo })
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
      code: `L-${suffix}`,
    })
    .returning();
  return { tenantId: tenant.id, locationId: location.id };
}

/** Row count per non-global table for one tenant, through the same scope predicate reset uses. */
export async function countTenantRows(db: Db, tenantId: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const [table, policy] of Object.entries(DEMO_TABLE_POLICY)) {
    if (policy.kind === 'global') continue;
    const { rows } = (await db.execute(
      sql`select count(*)::int as n from ${sql.identifier(table)} where ${tenantScopeSql(table, tenantId)}`
    )) as unknown as { rows: Array<{ n: number }> };
    counts[table] = Number(rows[0].n);
  }
  return counts;
}

/**
 * Puts at least one row in every tenant-owned table the scenario writer does not
 * fill, so the isolation test can assert "every table has rows" as a precondition
 * rather than trusting that it does. Call AFTER writeDemoScenario (it reuses the
 * scenario's employee, product, warehouse and inventory product).
 *
 * If an insert fails with a NOT NULL violation after a future migration, add the
 * column named in the error — the precondition assertion is what caught it.
 */
export async function fillEveryTenantTable(
  db: Db,
  tenantId: string,
  locationId: string
): Promise<void> {
  const [employee] = await db
    .select()
    .from(schema.employees)
    .where(eq(schema.employees.tenantId, tenantId))
    .limit(1);
  const [product] = await db
    .select()
    .from(schema.products)
    .where(eq(schema.products.tenantId, tenantId))
    .limit(1);
  const [warehouse] = await db
    .select()
    .from(schema.warehouses)
    .where(eq(schema.warehouses.tenantId, tenantId))
    .limit(1);
  const [invProduct] = await db
    .select()
    .from(schema.inventoryProducts)
    .where(eq(schema.inventoryProducts.tenantId, tenantId))
    .limit(1);
  const [order] = await db
    .select()
    .from(schema.orders)
    .where(eq(schema.orders.tenantId, tenantId))
    .limit(1);
  const now = new Date();
  const u = () => randomUUID();

  let [plan] = await db.select().from(schema.plans).limit(1);
  if (!plan) {
    [plan] = await db
      .insert(schema.plans)
      .values({
        code: `p-${u().slice(0, 8)}`,
        name: 'Test plan',
        priceMonthlyCents: 100,
        features: [],
      })
      .returning();
  }
  const [subscription] = await db
    .insert(schema.subscriptions)
    .values({
      tenantId,
      planId: plan.id,
      status: 'active',
      currentPeriodStart: now,
      currentPeriodEnd: now,
    })
    .returning();
  await db.insert(schema.entitlementSnapshots).values({
    tenantId,
    subscriptionId: subscription.id,
    snapshotHash: u(),
    payload: { revision: 1 },
    signature: 'sig',
    issuerKeyId: 'test',
    issuedAt: now,
    expiresAt: now,
  });
  await db
    .insert(schema.auditLogs)
    .values({ tenantId, actorType: 'system', action: 'test.fixture' });
  await db
    .insert(schema.idempotencyKeys)
    .values({ tenantId, idempotencyKey: u(), commandType: 'test', requestHash: 'h' });
  await db.insert(schema.syncInboxEvents).values({
    tenantId,
    eventId: u(),
    aggregateType: 'order',
    aggregateId: u(),
    eventType: 'test',
    payload: {},
  });
  await db.insert(schema.discounts).values({ tenantId, name: 'Popust', orderId: order.id });
  await db.insert(schema.shiftRosterEntries).values({
    tenantId,
    locationId,
    employeeId: employee.id,
    scheduledStart: now,
    scheduledEnd: now,
  });
  await db.insert(schema.shifts).values({ tenantId, locationId, employeeId: employee.id });
  const [supplier] = await db
    .insert(schema.suppliers)
    .values({ tenantId, name: 'Dobavljač', code: `S-${u().slice(0, 6)}` })
    .returning();
  const [po] = await db
    .insert(schema.purchaseOrders)
    .values({ tenantId, orderNumber: 1, supplierId: supplier.id, warehouseId: warehouse.id })
    .returning();
  await db
    .insert(schema.purchaseOrderLines)
    .values({ purchaseOrderId: po.id, inventoryProductId: invProduct.id, quantity: '1' });
  const [receipt] = await db
    .insert(schema.stockReceipts)
    .values({ tenantId, warehouseId: warehouse.id, receiptNumber: 1 })
    .returning();
  await db
    .insert(schema.stockReceiptLines)
    .values({ stockReceiptId: receipt.id, inventoryProductId: invProduct.id, quantity: '1' });
  const [count] = await db
    .insert(schema.stockCounts)
    .values({ tenantId, warehouseId: warehouse.id })
    .returning();
  await db
    .insert(schema.stockCountLines)
    .values({ stockCountId: count.id, inventoryProductId: invProduct.id });
  await db.insert(schema.productIngredients).values({
    tenantId,
    productId: product.id,
    inventoryProductId: invProduct.id,
    quantityPerUnit: '0.1',
  });
  await db.insert(schema.devices).values({
    tenantId,
    locationId,
    deviceType: 'site_gateway',
    name: 'Demo gateway',
    credentialHash: u(),
  });
  await db.insert(schema.devicePairingCodes).values({
    tenantId,
    locationId,
    deviceType: 'pos',
    codeHash: u(),
    expiresAt: now,
  });
  await db.insert(schema.tenantModuleSettings).values({
    tenantId,
    moduleKey: 'kds',
    enabled: true,
    setByActorType: 'central_admin',
    setBy: 'test',
  });
  await db
    .insert(schema.locationModuleSettings)
    .values({ tenantId, locationId, moduleKey: 'kds', setBy: 'test' });
  await db
    .insert(schema.deliveryPlatformConfigs)
    .values({ tenantId, locationId, platform: 'wolt' });
  const [rule] = await db
    .insert(schema.notificationRules)
    .values({
      tenantId,
      ruleKey: `r-${u().slice(0, 8)}`,
      name: 'Pravilo',
      category: 'stock',
      eventType: 'stock.low',
    })
    .returning();
  const [event] = await db
    .insert(schema.notificationEvents)
    .values({ tenantId, ruleId: rule.id, eventType: 'stock.low', dedupKey: u(), title: 'Zalihe' })
    .returning();
  await db.insert(schema.notificationDeliveries).values({
    tenantId,
    notificationEventId: event.id,
    channel: 'in_app',
    status: 'delivered',
  });
  await db
    .insert(schema.notificationPreferences)
    .values({ tenantId, employeeId: employee.id, channel: 'in_app' });
  await db
    .insert(schema.pushTokens)
    .values({ tenantId, employeeId: employee.id, token: u(), platform: 'web' });
  await db
    .insert(schema.notificationWebhookEndpoints)
    .values({ tenantId, url: 'https://example.test/hook', secret: 's' });
}
```

Before running, `Grep` `schema/index.ts` for the exact TS property names used above that are not in "Facts gathered" (`ruleId` on `notificationEvents`, `status` on `notificationDeliveries`, `supplierId`/`warehouseId` on `purchaseOrders`, `orderId` on `discounts`). If a property name differs, use the schema's name; if a property does not exist, drop it (it is optional).

`test/postgres/demo-scenario-writer.postgres.spec.ts`:

```ts
import { and, eq, lt, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { buildDemoScenario } from '../../src/modules/demo-tenant/scenario/build-demo-scenario';
import {
  hashDemoSecrets,
  writeDemoScenario,
} from '../../src/modules/demo-tenant/demo-scenario.writer';
import { closePostgresTestDb, getPostgresTestDb } from './db';
import { countTenantRows, createTenantShell } from './demo-fixtures';

describe('writeDemoScenario (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  const now = new Date('2026-09-27T15:30:00.000Z');

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('writes exactly the rows it reports, all scoped to the tenant', async () => {
    const { tenantId, locationId } = await createTenantShell(db, 'writer', true);
    const scenario = buildDemoScenario(now, 7);
    const secrets = await hashDemoSecrets(scenario);
    const result = await db.transaction((tx) =>
      writeDemoScenario(tx as any, { tenantId, locationId, scenario, secrets })
    );
    const counts = await countTenantRows(db, tenantId);
    for (const [table, n] of Object.entries(result.counts)) {
      expect({ table, n: counts[table] }).toEqual({ table, n });
    }
    expect(result.counts.orders).toBe(66);
    expect(result.counts.production_tickets).toBe(3);
    expect(result.counts.guest_requests).toBe(1);
    expect(result.counts.cash_sessions).toBe(2);
  });

  it('stores order totals equal to the sum of their items', async () => {
    const { tenantId, locationId } = await createTenantShell(db, 'totals', true);
    const scenario = buildDemoScenario(now, 7);
    await db.transaction(async (tx) =>
      writeDemoScenario(tx as any, {
        tenantId,
        locationId,
        scenario,
        secrets: await hashDemoSecrets(scenario),
      })
    );
    const { rows } = (await db.execute(sql`
      select o.id from orders o
      where o.tenant_id = ${tenantId}
        and o.total_minor <> (select coalesce(sum(line_total_minor), 0) from order_items i where i.order_id = o.id)
    `)) as unknown as { rows: unknown[] };
    expect(rows).toEqual([]);
  });

  it('leaves exactly three inventory levels below their reorder level', async () => {
    const { tenantId, locationId } = await createTenantShell(db, 'stock', true);
    const scenario = buildDemoScenario(now, 7);
    await db.transaction(async (tx) =>
      writeDemoScenario(tx as any, {
        tenantId,
        locationId,
        scenario,
        secrets: await hashDemoSecrets(scenario),
      })
    );
    const below = await db
      .select({ id: schema.inventoryLevels.id })
      .from(schema.inventoryLevels)
      .innerJoin(
        schema.inventoryProducts,
        eq(schema.inventoryProducts.id, schema.inventoryLevels.inventoryProductId)
      )
      .where(
        and(
          eq(schema.inventoryLevels.tenantId, tenantId),
          lt(schema.inventoryLevels.quantityOnHand, schema.inventoryProducts.reorderLevel)
        )
      );
    expect(below).toHaveLength(3);
  });
});
```

- [ ] **Step 7: Run to verify it fails**

Run: `npm run test:postgres -- demo-scenario-writer`
Expected: FAIL — `Cannot find module '../../src/modules/demo-tenant/demo-scenario.writer'`.

- [ ] **Step 8: Implement the writer**

`demo-scenario.writer.ts`:

```ts
import { randomUUID } from 'node:crypto';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { eq, inArray } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { DEMO_EMPLOYEE_PASSWORD, hashPassword, hashPin } from '../../database/seed-credentials';
import type { DemoScenario } from './scenario/demo-scenario.types';

export type DemoTx = NodePgDatabase<typeof schema>;
export interface DemoSecrets {
  pinHashes: Record<string, string>;
  passwordHash: string;
}
export interface DemoWriteResult {
  counts: Record<string, number>;
}

/** Hashing is slow (argon2) — done once, before the transaction opens, so the row lock is held briefly. */
export async function hashDemoSecrets(scenario: DemoScenario): Promise<DemoSecrets> {
  const pinHashes: Record<string, string> = {};
  for (const e of scenario.employees) pinHashes[e.key] = hashPin(e.pin);
  return { pinHashes, passwordHash: await hashPassword(DEMO_EMPLOYEE_PASSWORD) };
}

/**
 * Inserts one scenario for one tenant using the caller's transaction. It never
 * reads or writes a row of any other tenant: every insert carries `tenantId`
 * (or a parent id minted here), and the only UPDATE is on this tenant's tables.
 * UUIDs are minted here, not in the builder, because the same scenario is
 * written for many tenants and primary keys are global.
 */
export async function writeDemoScenario(
  tx: DemoTx,
  input: { tenantId: string; locationId: string; scenario: DemoScenario; secrets: DemoSecrets }
): Promise<DemoWriteResult> {
  const { tenantId, locationId, scenario: s, secrets } = input;
  const ts = s.generatedAt;
  const id = new Map<string, string>();
  const key = (ns: string, k: string) => {
    const full = `${ns}:${k}`;
    if (!id.has(full)) id.set(full, randomUUID());
    return id.get(full)!;
  };
  const counts: Record<string, number> = {};
  const insert = async (table: any, name: string, rows: any[]) => {
    counts[name] = (counts[name] ?? 0) + rows.length;
    // Chunked: 60+ orders with items and modifiers can exceed the bind-parameter limit in one statement.
    for (let i = 0; i < rows.length; i += 500)
      await tx.insert(table).values(rows.slice(i, i + 500));
  };

  // --- catalog ---
  await insert(
    schema.taxProfiles,
    'tax_profiles',
    s.taxProfiles.map((t) => ({
      id: key('tax', t.key),
      tenantId,
      code: t.code,
      name: t.name,
      rateBps: t.rateBps,
      rateType: t.rateType,
      isDefault: t.isDefault,
      isActive: true,
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  await insert(
    schema.categories,
    'categories',
    s.categories.map((c) => ({
      id: key('cat', c.key),
      tenantId,
      code: c.code,
      name: c.name,
      displayOrder: c.displayOrder,
      color: c.color,
      icon: c.icon,
      isActive: true,
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  await insert(
    schema.modifierGroups,
    'modifier_groups',
    s.modifierGroups.map((g) => ({
      id: key('mg', g.key),
      tenantId,
      code: g.code,
      name: g.name,
      minSelect: g.minSelect,
      maxSelect: g.maxSelect,
      isRequired: g.isRequired,
      displayOrder: g.displayOrder,
      isActive: true,
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  await insert(
    schema.modifiers,
    'modifiers',
    s.modifierGroups.flatMap((g) =>
      g.modifiers.map((m) => ({
        id: key('mod', m.key),
        groupId: key('mg', g.key),
        name: m.name,
        priceDeltaMinor: m.priceDeltaMinor,
        isDefault: m.isDefault,
        displayOrder: m.displayOrder,
        isActive: true,
        createdAt: ts,
        updatedAt: ts,
      }))
    )
  );
  await insert(
    schema.products,
    'products',
    s.products.map((p) => ({
      id: key('prod', p.key),
      tenantId,
      categoryId: key('cat', p.categoryKey),
      taxProfileId: key('tax', p.taxKey),
      sku: p.sku,
      name: p.name,
      status: 'active',
      basePriceMinor: p.basePriceMinor,
      currency: 'RSD',
      isSoldByWeight: false,
      kitchenStation: p.kitchenStation,
      preparationMinutes: p.preparationMinutes,
      allergens: p.allergens,
      tags: p.tags,
      displayOrder: p.displayOrder,
      metadata: {},
      isActive: true,
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  await insert(
    schema.productVariants,
    'product_variants',
    s.products.flatMap((p) =>
      p.variants.map((v) => ({
        id: key('var', v.key),
        productId: key('prod', p.key),
        name: v.name,
        sku: v.sku,
        priceDeltaMinor: v.priceDeltaMinor,
        isDefault: v.isDefault,
        displayOrder: v.displayOrder,
        isActive: true,
        createdAt: ts,
        updatedAt: ts,
      }))
    )
  );
  await insert(
    schema.productModifierGroups,
    'product_modifier_groups',
    s.products.flatMap((p) =>
      p.modifierGroupKeys.map((g, i) => ({
        productId: key('prod', p.key),
        groupId: key('mg', g),
        displayOrder: i + 1,
      }))
    )
  );
  const priceListId = key('pl', 'STANDARD');
  await insert(schema.priceLists, 'price_lists', [
    {
      id: priceListId,
      tenantId,
      locationId,
      code: 'STANDARD',
      name: 'Standardna cena',
      scope: 'location',
      currency: 'RSD',
      isActive: true,
      createdAt: ts,
      updatedAt: ts,
    },
  ]);
  await insert(
    schema.priceListItems,
    'price_list_items',
    s.products.map((p) => ({
      id: randomUUID(),
      priceListId,
      productId: key('prod', p.key),
      priceMinor: p.basePriceMinor,
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  await insert(
    schema.paymentMethods,
    'payment_methods',
    s.paymentMethods.map((m) => ({
      id: key('pm', m.key),
      tenantId,
      code: m.key,
      name: m.name,
      type: m.type,
      isActive: true,
      requiresReference: m.requiresReference,
      displayOrder: m.displayOrder,
      settings: {},
      createdAt: ts,
      updatedAt: ts,
    }))
  );

  // --- people ---
  await insert(
    schema.roles,
    'roles',
    s.roles.map((r) => ({
      id: key('role', r.key),
      tenantId,
      name: r.name,
      description: r.description,
      isSystem: r.isSystem,
      permissions: Object.fromEntries(r.permissions.map((p) => [p, true])),
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  await insert(
    schema.rolePermissions,
    'role_permissions',
    s.roles.flatMap((r) =>
      r.permissions.map((permissionKey) => ({
        roleId: key('role', r.key),
        permissionKey,
        grantedAt: ts,
      }))
    )
  );
  await insert(
    schema.employees,
    'employees',
    s.employees.map((e) => ({
      id: key('emp', e.key),
      tenantId,
      locationId,
      email: e.email,
      firstName: e.firstName,
      lastName: e.lastName,
      employeeCode: e.code,
      pinHash: secrets.pinHashes[e.key],
      passwordHash: e.hasPassword ? secrets.passwordHash : null,
      isActive: true,
      hiredAt: ts,
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  await insert(
    schema.employeeRoles,
    'employee_roles',
    s.employees.map((e) => ({
      employeeId: key('emp', e.key),
      roleId: key('role', e.roleKey),
      assignedAt: ts,
    }))
  );

  // --- venue ---
  await insert(
    schema.kitchenStations,
    'kitchen_stations',
    s.stations.map((st) => ({
      id: key('st', st.key),
      tenantId,
      locationId,
      code: st.code,
      name: st.name,
      displayOrder: st.displayOrder,
      settings: st.settings,
      isActive: true,
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  await insert(
    schema.areas,
    'areas',
    s.areas.map((a) => ({
      id: key('area', a.key),
      locationId,
      name: a.name,
      code: a.code,
      type: a.type,
      displayOrder: a.displayOrder,
      settings: {},
      isActive: true,
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  const openTableKeys = new Set(
    s.orders.filter((o) => o.status !== 'closed').map((o) => o.tableKey)
  );
  const tableArea = new Map<string, { areaKey: string; name: string }>();
  await insert(
    schema.tables,
    'tables',
    s.areas.flatMap((a) =>
      a.tables.map((t) => {
        tableArea.set(t.key, { areaKey: a.key, name: `${a.name} — sto ${t.number}` });
        return {
          id: key('table', t.key),
          areaId: key('area', a.key),
          number: t.number,
          name: `${a.name} — sto ${t.number}`,
          capacity: t.capacity,
          status: openTableKeys.has(t.key) ? 'occupied' : 'available',
          position: t.position,
          settings: {},
          isActive: true,
          createdAt: ts,
          updatedAt: ts,
        };
      })
    )
  );

  // --- orders ---
  const businessDate = s.businessDate;
  await insert(
    schema.orders,
    'orders',
    s.orders.map((o) => ({
      id: key('order', o.key),
      tenantId,
      locationId,
      tableId: o.tableKey ? key('table', o.tableKey) : null,
      areaId: o.tableKey ? key('area', tableArea.get(o.tableKey)!.areaKey) : null,
      employeeId: key('emp', o.employeeKey),
      orderNumber: o.orderNumber,
      type: 'dine_in',
      status: o.status,
      guestCount: o.guestCount,
      currency: 'RSD',
      subtotalMinor: o.totals.subtotalMinor,
      taxMinor: o.totals.taxMinor,
      discountMinor: o.totals.discountMinor,
      tipMinor: 0,
      totalMinor: o.totals.totalMinor,
      paidMinor: o.payments.reduce((sum, p) => sum + p.amountMinor, 0),
      openedAt: o.openedAt,
      closedAt: o.closedAt,
      businessDate,
      revision: o.status === 'closed' ? 3 : 2,
      metadata: { demo: true },
      createdAt: o.openedAt,
      updatedAt: o.closedAt ?? o.openedAt,
    }))
  );
  await insert(
    schema.orderItems,
    'order_items',
    s.orders.flatMap((o) =>
      o.items.map((it, idx) => ({
        id: key('item', it.key),
        orderId: key('order', o.key),
        productId: key('prod', it.productKey),
        productName: it.productName,
        quantity: it.quantity,
        unitPriceMinor: it.unitPriceMinor,
        taxRateBps: it.taxRateBps,
        taxMinor: it.totals.taxMinor,
        discountMinor: it.totals.discountMinor,
        lineTotalMinor: it.totals.totalMinor,
        status: it.status,
        kitchenStation: it.kitchenStation,
        course: 1,
        displayOrder: idx + 1,
        note: it.note,
        sentAt: o.openedAt,
        servedAt: it.status === 'served' ? o.closedAt : null,
        createdAt: o.openedAt,
        updatedAt: o.openedAt,
      }))
    )
  );
  await insert(
    schema.orderItemModifiers,
    'order_item_modifiers',
    s.orders.flatMap((o) =>
      o.items.flatMap((it) =>
        it.modifiers.map((m) => ({
          id: randomUUID(),
          orderItemId: key('item', it.key),
          modifierId: key('mod', m.modifierKey),
          groupId: key('mg', m.groupKey),
          name: m.name,
          priceDeltaMinor: m.priceDeltaMinor,
          quantity: 1,
          createdAt: o.openedAt,
        }))
      )
    )
  );
  await insert(
    schema.orderStatusHistory,
    'order_status_history',
    s.orders.flatMap((o) => {
      const rows = [
        {
          id: randomUUID(),
          orderId: key('order', o.key),
          fromStatus: null,
          toStatus: 'open',
          employeeId: key('emp', o.employeeKey),
          createdAt: o.openedAt,
        },
        {
          id: randomUUID(),
          orderId: key('order', o.key),
          fromStatus: 'open',
          toStatus: 'sent',
          employeeId: key('emp', o.employeeKey),
          createdAt: o.openedAt,
        },
      ];
      if (o.closedAt)
        rows.push({
          id: randomUUID(),
          orderId: key('order', o.key),
          fromStatus: 'sent',
          toStatus: 'closed',
          employeeId: key('emp', 'cashier'),
          createdAt: o.closedAt,
        });
      return rows;
    })
  );

  // --- cash & payments ---
  await insert(
    schema.cashSessions,
    'cash_sessions',
    s.cashSessions.map((c) => ({
      id: key('cs', c.key),
      tenantId,
      locationId,
      employeeId: key('emp', c.employeeKey),
      status: c.status,
      openingFloatMinor: c.openingFloatMinor,
      closingCountMinor: c.closingCountMinor,
      expectedCashMinor: c.expectedCashMinor,
      varianceMinor: c.varianceMinor,
      currency: 'RSD',
      openedAt: c.openedAt,
      closedAt: c.closedAt,
      note: c.note,
      createdAt: c.openedAt,
      updatedAt: c.closedAt ?? c.openedAt,
    }))
  );
  const payments = s.orders.flatMap((o) =>
    o.payments.map((p, i) => ({ o, p, paymentId: key('pay', `${o.key}-${i}`) }))
  );
  await insert(
    schema.payments,
    'payments',
    payments.map(({ o, p, paymentId }) => ({
      id: paymentId,
      tenantId,
      locationId,
      orderId: key('order', o.key),
      paymentMethodId: key('pm', p.method),
      methodType: p.method === 'CASH' ? 'cash' : 'card',
      status: 'captured',
      amountMinor: p.amountMinor,
      tipMinor: 0,
      currency: 'RSD',
      reference: p.reference,
      employeeId: key('emp', 'cashier'),
      cashSessionId: p.cashSessionKey ? key('cs', p.cashSessionKey) : null,
      capturedAt: p.capturedAt,
      metadata: { demo: true },
      createdAt: p.capturedAt,
      updatedAt: p.capturedAt,
    }))
  );
  await insert(
    schema.paymentAllocations,
    'payment_allocations',
    payments.map(({ o, p, paymentId }) => ({
      id: randomUUID(),
      paymentId,
      orderId: key('order', o.key),
      amountMinor: p.amountMinor,
      createdAt: p.capturedAt,
    }))
  );
  await insert(schema.cashMovements, 'cash_movements', [
    ...s.cashSessions.map((c) => ({
      id: randomUUID(),
      cashSessionId: key('cs', c.key),
      type: 'open_float',
      amountMinor: c.openingFloatMinor,
      employeeId: key('emp', c.employeeKey),
      createdAt: c.openedAt,
    })),
    ...payments
      .filter(({ p }) => p.cashSessionKey)
      .map(({ p, paymentId }) => ({
        id: randomUUID(),
        cashSessionId: key('cs', p.cashSessionKey!),
        type: 'sale',
        amountMinor: p.amountMinor,
        paymentId,
        employeeId: key('emp', 'cashier'),
        createdAt: p.capturedAt,
      })),
  ]);

  // --- KDS ---
  await insert(
    schema.productionTickets,
    'production_tickets',
    s.productionTickets.map((t) => {
      const o = s.orders.find((x) => x.key === t.orderKey)!;
      return {
        id: key('ticket', t.key),
        tenantId,
        locationId,
        stationId: key('st', t.stationKey),
        sourceOrderId: key('order', o.key),
        sourceOrderNumber: o.orderNumber,
        sourceRoundId: randomUUID(),
        orderTypeSnapshot: 'dine_in',
        tableId: o.tableKey ? key('table', o.tableKey) : null,
        tableDisplayNameSnapshot: o.tableKey ? tableArea.get(o.tableKey)!.name : null,
        operatorId: key('emp', o.employeeKey),
        priority: 'normal',
        status: t.status,
        sentAt: t.sentAt,
        firstStartedAt: t.firstStartedAt,
        readyAt: t.readyAt,
        createdAt: t.sentAt,
        updatedAt: t.readyAt ?? t.firstStartedAt ?? t.sentAt,
      };
    })
  );
  await insert(
    schema.productionTicketItems,
    'production_ticket_items',
    s.productionTickets.flatMap((t) => {
      const o = s.orders.find((x) => x.key === t.orderKey)!;
      return t.itemKeys.map((ik, idx) => {
        const it = o.items.find((x) => x.key === ik)!;
        return {
          id: randomUUID(),
          productionTicketId: key('ticket', t.key),
          sourceOrderItemId: key('item', it.key),
          catalogItemId: key('prod', it.productKey),
          nameSnapshot: it.productName,
          quantitySnapshot: it.quantity,
          modifierSnapshot: it.modifiers.map((m) => ({
            name: m.name,
            priceDeltaMinor: m.priceDeltaMinor,
            quantity: 1,
          })),
          noteSnapshot: it.note,
          courseSnapshot: 1,
          displayOrderSnapshot: idx + 1,
          status: t.status,
          queuedAt: t.sentAt,
          startedAt: t.firstStartedAt,
          readyAt: t.readyAt,
          createdAt: t.sentAt,
          updatedAt: t.sentAt,
        };
      });
    })
  );

  // --- guest requests ---
  await insert(
    schema.guestRequests,
    'guest_requests',
    s.guestRequests.map((g) => ({
      id: randomUUID(),
      tenantId,
      locationId,
      tableId: key('table', g.tableKey),
      type: g.type,
      status: 'open',
      createdAt: g.createdAt,
    }))
  );

  // --- inventory ---
  const warehouseId = randomUUID();
  await insert(
    schema.unitsOfMeasure,
    'units_of_measure',
    s.inventory.units.map((u) => ({
      id: key('uom', u.code),
      tenantId,
      code: u.code,
      name: u.name,
      abbreviation: u.abbreviation,
      type: u.type,
      isBaseUnit: true,
      isActive: true,
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  await insert(schema.warehouses, 'warehouses', [
    {
      id: warehouseId,
      tenantId,
      locationId,
      name: s.inventory.warehouse.name,
      code: s.inventory.warehouse.code,
      type: 'storage',
      isActive: true,
      createdAt: ts,
      updatedAt: ts,
    },
  ]);
  await insert(
    schema.inventoryProducts,
    'inventory_products',
    s.inventory.items.map((i) => ({
      id: key('inv', i.key),
      tenantId,
      unitOfMeasureId: key('uom', i.unitCode),
      name: i.name,
      sku: i.sku,
      category: i.category,
      purchasePriceMinor: i.costMinor,
      defaultCostMinor: i.costMinor,
      reorderLevel: String(i.reorderLevel),
      reorderQuantity: String(i.reorderLevel * 2),
      isTracked: true,
      isActive: true,
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  await insert(
    schema.inventoryLevels,
    'inventory_levels',
    s.inventory.items.map((i) => ({
      id: randomUUID(),
      tenantId,
      warehouseId,
      inventoryProductId: key('inv', i.key),
      quantityOnHand: String(i.onHand),
      averageCostMinor: i.costMinor,
      lastMovementAt: ts,
      createdAt: ts,
      updatedAt: ts,
    }))
  );
  // One opening-balance movement per item so the level equals the movement ledger.
  await insert(
    schema.inventoryMovements,
    'inventory_movements',
    s.inventory.items.map((i) => ({
      id: randomUUID(),
      tenantId,
      inventoryProductId: key('inv', i.key),
      warehouseId,
      type: 'opening_balance',
      quantity: String(i.onHand),
      unitCostMinor: i.costMinor,
      note: 'Demo početno stanje',
      occurredAt: ts,
      createdAt: ts,
    }))
  );

  return { counts };
}
```

Remove the unused `eq, inArray` import if the linter flags it. Before running, `Grep` `schema/index.ts` for `note:` in the `order_items` block and `modifierId` in `order_item_modifiers`; if either column does not exist, drop that property (both are optional).

`demo-data-purger.ts`:

```ts
import { sql } from 'drizzle-orm';
import type { DemoTx } from './demo-scenario.writer';
import {
  DEMO_RESET_DELETE_ORDER,
  DEMO_TEARDOWN_DELETE_ORDER,
  tenantScopeSql,
} from './demo-table-policy';

/** Deletes every reset-class row of one tenant. Must run inside the tx that holds the tenant row lock. */
export async function purgeDemoBusinessData(tx: DemoTx, tenantId: string): Promise<void> {
  for (const table of DEMO_RESET_DELETE_ORDER) {
    await tx.execute(
      sql`delete from ${sql.identifier(table)} where ${tenantScopeSql(table, tenantId)}`
    );
  }
}

/**
 * Removes a demo tenant completely. The explicit order matters: deleting the
 * tenants row alone would rely on ON DELETE CASCADE racing RESTRICT FKs
 * (orders/payments → locations, locations → legal_entities) inside one statement.
 */
export async function teardownDemoTenant(tx: DemoTx, tenantId: string): Promise<void> {
  await purgeDemoBusinessData(tx, tenantId);
  for (const table of DEMO_TEARDOWN_DELETE_ORDER) {
    await tx.execute(
      sql`delete from ${sql.identifier(table)} where ${tenantScopeSql(table, tenantId)}`
    );
  }
  await tx.execute(
    sql`delete from ${sql.identifier('tenants')} where ${tenantScopeSql('tenants', tenantId)}`
  );
}
```

- [ ] **Step 9: Run to verify it passes**

Run: `npm run test:postgres -- demo-` → PASS for `demo-table-policy` and `demo-scenario-writer`.
Run: `npx tsc --noEmit -p tsconfig.json` → no errors.

- [ ] **Step 10: Mutation check**

In `tenantScopeSql`, replace the `tenant_id` branch with `return sql\`true\``. Run `npm run test:postgres -- demo-scenario-writer` → "writes exactly the rows it reports" FAILS (counts include other tenants' rows from earlier tests). Revert.

- [ ] **Step 11: Commit**

```bash
pnpm exec prettier --write apps/cloud-api/src/modules/demo-tenant apps/cloud-api/test/postgres/demo-*.ts
git add apps/cloud-api/src/modules/demo-tenant apps/cloud-api/test/postgres/demo-fixtures.ts apps/cloud-api/test/postgres/demo-table-policy.postgres.spec.ts apps/cloud-api/test/postgres/demo-scenario-writer.postgres.spec.ts
git commit -m "Add demo table policy, scenario writer and purger

Every public table is classified global/preserve/reset and the Postgres tier
compares that against information_schema, so a table added later cannot slip
past reset. All deletes go through one tenant-scope predicate.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: Create / list / reset / delete endpoints with row lock and `is_demo` guard

**Files:**

- Create: `apps/cloud-api/src/modules/demo-tenant/demo-tenant.dto.ts`
- Create: `apps/cloud-api/src/modules/demo-tenant/demo-tenant.service.ts`
- Create: `apps/cloud-api/src/modules/demo-tenant/demo-tenant.controller.ts`
- Create: `apps/cloud-api/src/modules/demo-tenant/demo-tenant.module.ts`
- Modify: `apps/cloud-api/src/app.module.ts` (import next to `CentralAdminModule`, lines 29 and 104)
- Test: `apps/cloud-api/src/modules/demo-tenant/demo-tenant.controller.spec.ts`
- Test: `apps/cloud-api/test/postgres/demo-tenant-reset.postgres.spec.ts`
- Test: `apps/cloud-api/test/postgres/demo-tenant-concurrency.postgres.spec.ts`

**Interfaces:**

- Consumes: `buildDemoScenario`, `DEMO_SEED_VERSION`, `DEMO_EMPLOYEES` (Task 2); `writeDemoScenario`, `hashDemoSecrets`, `purgeDemoBusinessData`, `teardownDemoTenant` (Task 3); `CentralSubscriptionService.create({ tenantId, planId })` (exported by `CentralAdminModule`).
- Produces:
  - `DemoTenantService` with `create(input: { name?: string }): Promise<DemoCredentials>`, `list(): Promise<DemoTenantView[]>`, `reset(tenantId: string, opts?: { rngSeed?: number; writer?: typeof writeDemoScenario }): Promise<DemoCredentials>`, `remove(tenantId: string): Promise<void>`
  - `interface DemoTenantView { id: string; name: string; slug: string; locationId: string | null; demoSeededAt: string | null; demoSeedVersion: number | null; createdAt: string }`
  - `interface DemoCredentials { tenantId: string; name: string; locationId: string; ownerEmail: string; password: string; demoSeededAt: string; employees: Array<{ code: string; name: string; role: string; pin: string }> }`
  - Routes: `POST /central/demo-tenants`, `GET /central/demo-tenants`, `POST /central/demo-tenants/:id/reset`, `DELETE /central/demo-tenants/:id` (204).

- [ ] **Step 1: Write the failing controller spec (auth wiring)**

`demo-tenant.controller.spec.ts`:

```ts
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { DemoTenantController } from './demo-tenant.controller';
import { DemoTenantService } from './demo-tenant.service';

describe('DemoTenantController', () => {
  it('is guarded by CentralAuthGuard at class level', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, DemoTenantController) ?? [];
    expect(guards).toContain(CentralAuthGuard);
  });

  it('delegates reset and delete with the path id', async () => {
    const service = {
      reset: jest.fn().mockResolvedValue({ tenantId: 't1' }),
      remove: jest.fn().mockResolvedValue(undefined),
    } as unknown as DemoTenantService;
    const controller = new DemoTenantController(service);
    await controller.reset('00000000-0000-4000-8000-000000000001');
    await controller.remove('00000000-0000-4000-8000-000000000001');
    expect(service.reset).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001');
    expect(service.remove).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001');
  });
});
```

- [ ] **Step 2: Write the failing Postgres-tier isolation spec**

`test/postgres/demo-tenant-reset.postgres.spec.ts`:

```ts
import { ConflictException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { DEMO_TABLE_POLICY } from '../../src/modules/demo-tenant/demo-table-policy';
import {
  hashDemoSecrets,
  writeDemoScenario,
} from '../../src/modules/demo-tenant/demo-scenario.writer';
import { buildDemoScenario } from '../../src/modules/demo-tenant/scenario/build-demo-scenario';
import { DemoTenantService } from '../../src/modules/demo-tenant/demo-tenant.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';
import { countTenantRows, createTenantShell, fillEveryTenantTable } from './demo-fixtures';

/**
 * Review Focus #1, #3, #4, #5. Two tenants (real + demo) each with rows in EVERY
 * non-global table; the demo is reset / deleted and the real tenant's counts are
 * compared table by table. The "every table has rows" precondition is asserted,
 * not assumed — a vacuous zero-vs-zero comparison is what this spec must not be.
 */
describe('DemoTenantService reset/delete (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: DemoTenantService;
  const subscriptions = { create: jest.fn().mockResolvedValue({}) };

  const nonGlobal = Object.entries(DEMO_TABLE_POLICY)
    .filter(([, p]) => p.kind !== 'global')
    .map(([t]) => t);
  const resetTables = Object.entries(DEMO_TABLE_POLICY)
    .filter(([, p]) => p.kind === 'reset')
    .map(([t]) => t);
  const preserveTables = Object.entries(DEMO_TABLE_POLICY)
    .filter(([, p]) => p.kind === 'preserve')
    .map(([t]) => t);

  async function populated(label: string, isDemo: boolean) {
    const shell = await createTenantShell(db, label, isDemo);
    const scenario = buildDemoScenario(new Date(), 11);
    const secrets = await hashDemoSecrets(scenario);
    await db.transaction((tx) => writeDemoScenario(tx as any, { ...shell, scenario, secrets }));
    await fillEveryTenantTable(db, shell.tenantId, shell.locationId);
    const counts = await countTenantRows(db, shell.tenantId);
    // Precondition: a table with zero rows cannot prove isolation.
    const empty = nonGlobal.filter((t) => counts[t] === 0);
    expect({ label, empty }).toEqual({ label, empty: [] });
    return { ...shell, counts };
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new DemoTenantService(db as any, subscriptions as any);
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('leaves every tenant-owned table of the real tenant unchanged (reset and delete)', async () => {
    const real = await populated('real', false);
    const demo = await populated('demo', true);

    await service.reset(demo.tenantId);
    expect(await countTenantRows(db, real.tenantId)).toEqual(real.counts);

    await service.remove(demo.tenantId);
    expect(await countTenantRows(db, real.tenantId)).toEqual(real.counts);
  });

  it('regenerates reset tables to a fresh scenario and preserves identity tables', async () => {
    const demo = await populated('fresh', true);
    const fresh = await createTenantShell(db, 'reference', true);
    const scenario = buildDemoScenario(new Date(), 11);
    const { counts: expected } = await db.transaction(async (tx) =>
      writeDemoScenario(tx as any, { ...fresh, scenario, secrets: await hashDemoSecrets(scenario) })
    );

    // Same seed as the reference: item/modifier counts depend on the seed.
    await service.reset(demo.tenantId, { rngSeed: 11 });
    const after = await countTenantRows(db, demo.tenantId);
    for (const t of resetTables) expect({ t, n: after[t] }).toEqual({ t, n: expected[t] ?? 0 });
    for (const t of preserveTables) expect({ t, n: after[t] }).toEqual({ t, n: demo.counts[t] });
  });

  it('preserves devices, pairing codes, location and subscription', async () => {
    const demo = await populated('device', true);
    const [deviceBefore] = await db
      .select()
      .from(schema.devices)
      .where(eq(schema.devices.tenantId, demo.tenantId));
    await service.reset(demo.tenantId);
    const [deviceAfter] = await db
      .select()
      .from(schema.devices)
      .where(eq(schema.devices.tenantId, demo.tenantId));
    expect(deviceAfter).toEqual(deviceBefore);
    const [loc] = await db
      .select()
      .from(schema.locations)
      .where(eq(schema.locations.id, demo.locationId));
    expect(loc).toBeDefined();
    const [tenant] = await db
      .select()
      .from(schema.tenants)
      .where(eq(schema.tenants.id, demo.tenantId));
    expect(tenant.demoSeededAt).not.toBeNull();
    expect(tenant.demoSeedVersion).toBe(1);
  });

  it('is idempotent: two resets give the same counts', async () => {
    const demo = await populated('twice', true);
    await service.reset(demo.tenantId, { rngSeed: 5 });
    const once = await countTenantRows(db, demo.tenantId);
    await service.reset(demo.tenantId, { rngSeed: 5 });
    expect(await countTenantRows(db, demo.tenantId)).toEqual(once);
  });

  it('refuses to reset a real tenant with 409 and changes nothing', async () => {
    const real = await populated('guard-reset', false);
    await expect(service.reset(real.tenantId)).rejects.toThrow(ConflictException);
    await expect(service.reset(real.tenantId)).rejects.toThrow(
      'Samo demo restoran može da se resetuje'
    );
    expect(await countTenantRows(db, real.tenantId)).toEqual(real.counts);
  });

  it('refuses to delete a real tenant with 409 and changes nothing', async () => {
    const real = await populated('guard-delete', false);
    await expect(service.remove(real.tenantId)).rejects.toThrow(
      'Samo demo restoran može da se obriše'
    );
    expect(await countTenantRows(db, real.tenantId)).toEqual(real.counts);
  });

  it('rolls back when the scenario writer throws', async () => {
    const demo = await populated('rollback', true);
    const failing = jest.fn().mockRejectedValue(new Error('generator exploded'));
    await expect(service.reset(demo.tenantId, { writer: failing })).rejects.toThrow(
      'generator exploded'
    );
    expect(await countTenantRows(db, demo.tenantId)).toEqual(demo.counts);
  });

  it('returns 404 for an unknown tenant id', async () => {
    await expect(service.reset('00000000-0000-4000-8000-00000000dead')).rejects.toThrow(
      'Restoran nije pronađen'
    );
  });
});
```

`test/postgres/demo-tenant-concurrency.postgres.spec.ts`:

```ts
import { DemoTenantService } from '../../src/modules/demo-tenant/demo-tenant.service';
import {
  hashDemoSecrets,
  writeDemoScenario,
} from '../../src/modules/demo-tenant/demo-scenario.writer';
import { buildDemoScenario } from '../../src/modules/demo-tenant/scenario/build-demo-scenario';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';
import { countTenantRows, createTenantShell } from './demo-fixtures';

/** Real server only: two concurrent resets must serialize on the tenant row lock. */
describe('DemoTenantService concurrent reset (Postgres, real server)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    requireRealConcurrency();
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('both resets succeed serially and leave exactly one scenario', async () => {
    const service = new DemoTenantService(db as any, { create: jest.fn() } as any);
    const demo = await createTenantShell(db, 'race', true);
    const scenario = buildDemoScenario(new Date(), 3);
    await db.transaction(async (tx) =>
      writeDemoScenario(tx as any, { ...demo, scenario, secrets: await hashDemoSecrets(scenario) })
    );
    const single = await countTenantRows(db, demo.tenantId);

    // Same seed as the initial write, so "exactly one scenario" means identical counts.
    const results = await Promise.allSettled([
      service.reset(demo.tenantId, { rngSeed: 3 }),
      service.reset(demo.tenantId, { rngSeed: 3 }),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await countTenantRows(db, demo.tenantId)).toEqual(single);
  });
});
```

- [ ] **Step 3: Run to verify they fail**

Run: `npx jest src/modules/demo-tenant/demo-tenant.controller.spec.ts` → FAIL (module not found).
Run: `npm run test:postgres -- demo-tenant-reset` → FAIL (module not found).

- [ ] **Step 4: Implement DTO, service, controller, module**

`demo-tenant.dto.ts`:

```ts
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class CreateDemoTenantDto {
  @ApiPropertyOptional({ description: 'Naziv demo restorana; podrazumevano „Demo Restoran & Bar"' })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name?: string;
}
```

`demo-tenant.service.ts`:

```ts
import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes, randomInt } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { DEMO_EMPLOYEE_PASSWORD } from '../../database/seed-credentials';
import { CentralSubscriptionService } from '../central-admin/central-subscription.service';
import { purgeDemoBusinessData, teardownDemoTenant } from './demo-data-purger';
import { hashDemoSecrets, writeDemoScenario, type DemoTx } from './demo-scenario.writer';
import { buildDemoScenario, DEMO_SEED_VERSION } from './scenario/build-demo-scenario';
import { DEMO_EMPLOYEES, DEMO_ROLES } from './scenario/demo-menu';

const DEFAULT_NAME = 'Demo Restoran & Bar';
const TIMEZONE = 'Europe/Belgrade';

export interface DemoTenantView {
  id: string;
  name: string;
  slug: string;
  locationId: string | null;
  demoSeededAt: string | null;
  demoSeedVersion: number | null;
  createdAt: string;
}
export interface DemoCredentials {
  tenantId: string;
  name: string;
  locationId: string;
  ownerEmail: string;
  password: string;
  demoSeededAt: string;
  employees: Array<{ code: string; name: string; role: string; pin: string }>;
}

/**
 * Central-admin-only lifecycle of demo tenants (feature #9). The safety property
 * is that reset/remove can never touch a real tenant: the tenant row is locked
 * FOR UPDATE and `is_demo` is read under that lock, in the same transaction that
 * deletes — a concurrent flip of is_demo, or a second reset, waits for the lock
 * rather than racing a separate check (CLAUDE.md "claim, don't check-then-write").
 */
@Injectable()
export class DemoTenantService {
  constructor(
    @Inject('DRIZZLE_DB') private readonly db: DemoTx,
    private readonly subscriptions: CentralSubscriptionService
  ) {}

  async list(): Promise<DemoTenantView[]> {
    const rows = await this.db
      .select({ tenant: schema.tenants, locationId: schema.locations.id })
      .from(schema.tenants)
      .leftJoin(schema.locations, eq(schema.locations.tenantId, schema.tenants.id))
      .where(eq(schema.tenants.isDemo, true))
      .orderBy(desc(schema.tenants.createdAt));
    return rows.map(({ tenant, locationId }) => ({
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      locationId: locationId ?? null,
      demoSeededAt: tenant.demoSeededAt?.toISOString() ?? null,
      demoSeedVersion: tenant.demoSeedVersion ?? null,
      createdAt: tenant.createdAt.toISOString(),
    }));
  }

  async create(input: { name?: string }): Promise<DemoCredentials> {
    const [plan] = await this.db
      .select()
      .from(schema.plans)
      .where(eq(schema.plans.isActive, true))
      .orderBy(desc(schema.plans.priceMonthlyCents))
      .limit(1);
    if (!plan) throw new ConflictException('Nema aktivnog plana za demo restoran.');

    const name = input.name?.trim() || DEFAULT_NAME;
    const now = new Date();
    const scenario = buildDemoScenario(now, randomInt(1, 2 ** 31), TIMEZONE);
    const secrets = await hashDemoSecrets(scenario);

    const { tenantId, locationId } = await this.db.transaction(async (tx) => {
      const [tenant] = await tx
        .insert(schema.tenants)
        .values({
          name,
          slug: `demo-${randomBytes(4).toString('hex')}`,
          status: 'active',
          isDemo: true,
          demoSeededAt: now,
          demoSeedVersion: DEMO_SEED_VERSION,
          branding: {
            primaryColor: '#C0392B',
            secondaryColor: '#2C3E50',
            accentColor: '#E67E22',
            logoUrl: '',
          },
        })
        .returning();
      const [legalEntity] = await tx
        .insert(schema.legalEntities)
        .values({
          tenantId: tenant.id,
          name: `${name} d.o.o.`,
          type: 'llc',
          isDefault: true,
          address: { street: 'Terazije 23', city: 'Beograd', zip: '11000', country: 'RS' },
        })
        .returning();
      const [location] = await tx
        .insert(schema.locations)
        .values({
          tenantId: tenant.id,
          legalEntityId: legalEntity.id,
          name: `${name} — Terazije`,
          code: 'LOC1',
          type: 'restaurant',
          timezone: TIMEZONE,
          currency: 'RSD',
          language: 'sr-Latn',
          address: { street: 'Terazije 23', city: 'Beograd', zip: '11000', country: 'RS' },
          settings: { receiptFooter: 'Hvala na poseti!', autoSendToKitchen: true },
        })
        .returning();
      await writeDemoScenario(tx as DemoTx, {
        tenantId: tenant.id,
        locationId: location.id,
        scenario,
        secrets,
      });
      return { tenantId: tenant.id, locationId: location.id };
    });

    // CentralSubscriptionService owns its own writes (no tx handle), so it runs
    // after commit. If it fails the tenant would exist without entitlements and
    // every login would 402 — remove it instead of leaving a half-made demo.
    try {
      await this.subscriptions.create({ tenantId, planId: plan.id });
    } catch (error) {
      await this.db.transaction((tx) => teardownDemoTenant(tx as DemoTx, tenantId));
      throw error;
    }

    return this.credentials(tenantId, name, locationId, now);
  }

  async reset(
    tenantId: string,
    opts: { rngSeed?: number; writer?: typeof writeDemoScenario } = {}
  ): Promise<DemoCredentials> {
    const now = new Date();
    const scenario = buildDemoScenario(now, opts.rngSeed ?? randomInt(1, 2 ** 31), TIMEZONE);
    const secrets = await hashDemoSecrets(scenario);
    const writer = opts.writer ?? writeDemoScenario;

    const { name, locationId } = await this.db.transaction(async (tx) => {
      const tenant = await this.lockDemoTenant(
        tx as DemoTx,
        tenantId,
        'Samo demo restoran može da se resetuje.'
      );
      const [location] = await tx
        .select({ id: schema.locations.id })
        .from(schema.locations)
        .where(eq(schema.locations.tenantId, tenantId))
        .limit(1);
      if (!location) throw new ConflictException('Demo restoran nema lokaciju.');
      await purgeDemoBusinessData(tx as DemoTx, tenantId);
      await writer(tx as DemoTx, { tenantId, locationId: location.id, scenario, secrets });
      // Conditional on is_demo again: the lock already guarantees it, the predicate
      // makes the statement itself unable to stamp a real tenant.
      const stamped = await tx
        .update(schema.tenants)
        .set({ demoSeededAt: now, demoSeedVersion: DEMO_SEED_VERSION, updatedAt: now })
        .where(and(eq(schema.tenants.id, tenantId), eq(schema.tenants.isDemo, true)))
        .returning({ id: schema.tenants.id });
      if (stamped.length !== 1)
        throw new ConflictException('Samo demo restoran može da se resetuje.');
      return { name: tenant.name, locationId: location.id };
    });

    return this.credentials(tenantId, name, locationId, now);
  }

  async remove(tenantId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.lockDemoTenant(tx as DemoTx, tenantId, 'Samo demo restoran može da se obriše.');
      await teardownDemoTenant(tx as DemoTx, tenantId);
    });
  }

  /** SELECT … FOR UPDATE, then the guard — both inside the caller's transaction. */
  private async lockDemoTenant(tx: DemoTx, tenantId: string, refusal: string) {
    const [tenant] = await tx
      .select({ id: schema.tenants.id, name: schema.tenants.name, isDemo: schema.tenants.isDemo })
      .from(schema.tenants)
      .where(eq(schema.tenants.id, tenantId))
      .for('update');
    if (!tenant) throw new NotFoundException('Restoran nije pronađen.');
    if (!tenant.isDemo) throw new ConflictException(refusal);
    return tenant;
  }

  private credentials(
    tenantId: string,
    name: string,
    locationId: string,
    seededAt: Date
  ): DemoCredentials {
    const owner = DEMO_EMPLOYEES.find((e) => e.roleKey === 'owner')!;
    return {
      tenantId,
      name,
      locationId,
      ownerEmail: owner.email,
      password: DEMO_EMPLOYEE_PASSWORD,
      demoSeededAt: seededAt.toISOString(),
      employees: DEMO_EMPLOYEES.map((e) => ({
        code: e.code,
        name: `${e.firstName} ${e.lastName}`,
        role: DEMO_ROLES.find((r) => r.key === e.roleKey)!.name,
        pin: e.pin,
      })),
    };
  }
}
```

`demo-tenant.controller.ts`:

```ts
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { CreateDemoTenantDto } from './demo-tenant.dto';
import { DemoTenantService } from './demo-tenant.service';

/**
 * `/central/demo-tenants` — central-admin only (same guard pattern as
 * CentralTenantController). The `:id` here is a tenant chosen by a platform
 * operator, not a tenant-scoped request; what protects real tenants is the
 * is_demo guard under a row lock in DemoTenantService, not this route.
 */
@ApiTags('central-demo-tenants')
@Controller('central/demo-tenants')
@SkipTenancy()
@SkipAuth()
@UseGuards(CentralAuthGuard)
export class DemoTenantController {
  constructor(private readonly service: DemoTenantService) {}

  @Get()
  list() {
    return this.service.list();
  }

  @Post()
  create(@Body() body: CreateDemoTenantDto) {
    return this.service.create({ name: body.name });
  }

  @Post(':id/reset')
  @HttpCode(HttpStatus.OK)
  reset(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.service.reset(id);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.service.remove(id);
  }
}
```

`demo-tenant.module.ts`:

```ts
import { Module } from '@nestjs/common';
import { CentralAuthModule } from '../central-auth/central-auth.module';
import { CentralAdminModule } from '../central-admin/central-admin.module';
import { DemoTenantController } from './demo-tenant.controller';
import { DemoTenantService } from './demo-tenant.service';

@Module({
  imports: [CentralAuthModule, CentralAdminModule],
  controllers: [DemoTenantController],
  providers: [DemoTenantService],
})
export class DemoTenantModule {}
```

In `apps/cloud-api/src/app.module.ts` add `import { DemoTenantModule } from './modules/demo-tenant/demo-tenant.module';` after line 29 and `DemoTenantModule,` after `CentralAdminModule,` (line 104).

The `check-tenant-scoping` hook may warn on the controller (a handler taking a tenant id from the path). That is expected for a central-admin route; do not silence it — the doc comment above records why.

- [ ] **Step 5: Run to verify they pass**

- `npx jest src/modules/demo-tenant` → PASS.
- `npm run test:postgres -- demo-tenant-reset` → PASS (PGlite locally is fine for this file).
- `npm run test:postgres -- demo-tenant-concurrency` → on PGlite it throws the `requireRealConcurrency` error by design. Run it against the local server: set `DATABASE_URL=postgresql://postgres:postgres@localhost:5432/<migrated db>` (apply migrations with `test/postgres/db.ts`'s `readMigrationFiles()` loop as CLAUDE.md describes) → PASS. If the real server is unavailable, report "concurrency spec written, not run".
- `npx tsc --noEmit -p tsconfig.json` → no errors.

- [ ] **Step 6: Mutation check (Review Focus #1 and #3)**

1. In `lockDemoTenant`, delete `if (!tenant.isDemo) throw …`. Run `npm run test:postgres -- demo-tenant-reset` → both "refuses … a real tenant" tests FAIL. Revert.
2. In `demo-data-purger.ts`, replace `where ${tenantScopeSql(table, tenantId)}` in `purgeDemoBusinessData` with `where true` for the table `'orders'` only (`table === 'orders' ? sql\`true\` : tenantScopeSql(...)`). Run → "leaves every tenant-owned table of the real tenant unchanged" FAILS on `orders` (and dependants). Revert.
3. Remove `.for('update')`. Run the concurrency spec on the real server → it FAILS or becomes flaky (duplicate rows). Revert. If only PGlite is available, skip and say so.

- [ ] **Step 7: Commit**

```bash
pnpm exec prettier --write apps/cloud-api/src/modules/demo-tenant apps/cloud-api/test/postgres/demo-tenant-*.ts apps/cloud-api/src/app.module.ts
git add apps/cloud-api/src/modules/demo-tenant apps/cloud-api/src/app.module.ts apps/cloud-api/test/postgres/demo-tenant-reset.postgres.spec.ts apps/cloud-api/test/postgres/demo-tenant-concurrency.postgres.spec.ts
git commit -m "Add central-admin demo tenant create/list/reset/delete

Reset and delete lock the tenant row and refuse unless is_demo, inside the
same transaction that deletes; the Postgres tier proves a real tenant with
rows in every table is untouched.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: `tenant.isDemo` in session and guest bootstrap responses

**Files:**

- Modify: `apps/cloud-api/src/modules/auth/employee.service.ts` (add method after `findById`, line 69)
- Modify: `apps/cloud-api/src/modules/auth/auth.controller.ts:129-147` (`me`)
- Modify: `apps/cloud-api/src/modules/auth/auth.controller.spec.ts` (add a `describe('AuthController.me')`)
- Modify: `apps/cloud-api/src/modules/guest/guest.service.ts:21-116`
- Modify/Test: the guest service spec (`Glob` `apps/cloud-api/src/modules/guest/*.spec.ts`; add to the one covering `redeemTableToken`)

**Interfaces:**

- Produces: `EmployeeService.isDemoTenant(tenantId: string): Promise<boolean>`; `GET /auth/me` adds `tenant: { isDemo: boolean }`; `GuestSession` adds `isDemo: boolean`.

- [ ] **Step 1: Write the failing tests**

Append to `auth.controller.spec.ts`:

```ts
describe('AuthController.me', () => {
  function controllerWith(isDemo: boolean) {
    const employeeService = {
      findById: jest.fn().mockResolvedValue({
        id: 'e1',
        tenantId: 't1',
        firstName: 'A',
        lastName: 'B',
        email: 'a@b',
      }),
      isDemoTenant: jest.fn().mockResolvedValue(isDemo),
    } as unknown as EmployeeService;
    const rbac = {
      getEffectivePermissions: jest.fn().mockResolvedValue([]),
    } as unknown as RbacService;
    const csrf = { issue: jest.fn().mockReturnValue('csrf') } as unknown as CsrfService;
    const controller = new AuthController(
      employeeService,
      {} as AuthTokenService,
      rbac,
      {} as ProxyIdentityService,
      {} as SessionCookieService,
      csrf,
      disabledTurnstile
    );
    return { controller, employeeService };
  }

  it('reports tenant.isDemo = true for a demo tenant, looked up by the authenticated tenant', async () => {
    const { controller, employeeService } = controllerWith(true);
    const res = await controller.me({ employeeId: 'e1', tenantId: 't1', jti: 'j' });
    expect(res.tenant).toEqual({ isDemo: true });
    expect(employeeService.isDemoTenant).toHaveBeenCalledWith('t1');
  });

  it('reports tenant.isDemo = false for a real tenant', async () => {
    const { controller } = controllerWith(false);
    const res = await controller.me({ employeeId: 'e1', tenantId: 't1', jti: 'j' });
    expect(res.tenant).toEqual({ isDemo: false });
  });
});
```

In the guest service spec, add (adapt the mock-db helper already used by that spec; the tenant select must now also return `isDemo`):

```ts
it('includes isDemo from the tenant row in the guest session', async () => {
  // Arrange the same way the existing "redeems a valid token" test does, but make the
  // tenants select return { name: 'Demo', branding: {}, isDemo: true }.
  const session = await service.redeemTableToken('valid-token');
  expect(session.isDemo).toBe(true);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `npx jest src/modules/auth/auth.controller.spec.ts src/modules/guest` → FAIL (`res.tenant` undefined / `isDemo` undefined).

- [ ] **Step 3: Implement**

`employee.service.ts`, after `findById`:

```ts
  /**
   * Whether the tenant is a central-admin demo (feature #9). Read from the
   * authenticated tenant id only, so the DEMO chip can never be toggled by a client.
   */
  async isDemoTenant(tenantId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ isDemo: schema.tenants.isDemo })
      .from(schema.tenants)
      .where(eq(schema.tenants.id, tenantId))
      .limit(1);
    return row?.isDemo === true;
  }
```

`auth.controller.ts` `me`:

```ts
  async me(@Req() request: any) {
    const employee = await this.employeeService.findById(request.employeeId, request.tenantId);
    const [permissions, isDemo] = await Promise.all([
      this.rbacService.getEffectivePermissions(request.tenantId, request.employeeId),
      this.employeeService.isDemoTenant(request.tenantId),
    ]);
    return {
      id: employee.id,
      firstName: employee.firstName,
      lastName: employee.lastName,
      email: employee.email,
      tenantId: employee.tenantId,
      permissions,
      // pos-web, kds-web and admin-web render the DEMO chip from this.
      tenant: { isDemo },
      csrfToken: this.csrfService.issue(request.jti),
    };
  }
```

`guest.service.ts`: add `isDemo: boolean;` to `GuestSession` (after `branding`), select `isDemo: schema.tenants.isDemo` in the tenant query (line 91), and return `isDemo: tenant?.isDemo === true,` in the result object.

- [ ] **Step 4: Run to verify they pass**

Run: `npx jest src/modules/auth src/modules/guest` → PASS. `npx tsc --noEmit -p tsconfig.json` → clean.

- [ ] **Step 5: Mutation check**

Change `tenant: { isDemo }` to `tenant: { isDemo: true }` → the "real tenant" test FAILS. Revert.

- [ ] **Step 6: Commit**

```bash
git add apps/cloud-api/src/modules/auth apps/cloud-api/src/modules/guest
git commit -m "Expose tenant.isDemo in /auth/me and guest sessions

The apps need it to show the DEMO chip; it is derived from the authenticated
tenant, never from the client.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: DEMO chip in pos-web, kds-web, admin-web and guest-web

**Files:**

- Modify: `apps/pos-web/src/utils/sessionAuth.ts:5-13`, `apps/kds-web/src/utils/sessionAuth.ts` (same `SessionUser` interface), `apps/admin-web/utils/sessionAuth.ts` (same)
- Create: `apps/pos-web/src/components/DemoChip.tsx`, `apps/pos-web/src/components/DemoChip.test.tsx`
- Modify: `apps/pos-web/src/routes/TablesPage.tsx:157-165`, `OrdersPage.tsx:110`, `PaymentPage.tsx:244` (inside `.pos-header-brand`)
- Create: `apps/kds-web/src/components/DemoChip.tsx`, `apps/kds-web/src/components/DemoChip.test.tsx`; modify `apps/kds-web/src/components/Header.tsx:19-24`, `Header.module.css`
- Create: `apps/admin-web/components/DemoChip.tsx`, `apps/admin-web/components/__tests__/DemoChip.test.tsx`; modify `apps/admin-web/components/DashboardHeader.tsx:17`
- Modify: `apps/guest-web/src/stores/session.ts:11-20`; create `apps/guest-web/src/components/DemoChip.tsx`, `apps/guest-web/src/components/DemoChip.test.tsx`; modify `src/components/index.ts`, `src/routes/MenuPage.tsx:161-168`, `src/styles/index.css`
- CSS for pos-web: `Grep` `apps/pos-web/src` for `--color-warning-fill:` and add the `.demo-chip` rule to that same stylesheet.

**Interfaces:**

- Consumes: `/auth/me` → `tenant?: { isDemo: boolean }`; `GuestSession.isDemo`.
- Produces: in pos/kds/admin `export function isDemoSession(session: SessionUser | null | undefined): boolean`, `export function DemoChip(): JSX.Element | null` (hook-driven), `export function DemoChipView({ isDemo }: { isDemo: boolean }): JSX.Element | null`; in guest-web `DemoChip({ isDemo }: { isDemo?: boolean })`.

- [ ] **Step 1: Write the failing tests**

`apps/pos-web/src/components/DemoChip.test.tsx` (identical file content for `apps/kds-web/src/components/DemoChip.test.tsx`; for admin-web at `components/__tests__/DemoChip.test.tsx` change the import path to `'../DemoChip'` and `'@/utils/sessionAuth'`):

```tsx
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { DemoChipView } from './DemoChip';
import { isDemoSession } from '@/utils/sessionAuth';

describe('DEMO chip', () => {
  it('renders a non-dismissible „DEMO" label for a demo tenant', () => {
    const html = renderToStaticMarkup(<DemoChipView isDemo />);
    expect(html).toContain('DEMO');
    expect(html).toContain('role="status"');
    expect(html).not.toContain('<button');
  });

  it('renders nothing for a real tenant', () => {
    expect(renderToStaticMarkup(<DemoChipView isDemo={false} />)).toBe('');
  });

  it('reads isDemo only from session.tenant.isDemo === true', () => {
    expect(isDemoSession(null)).toBe(false);
    expect(isDemoSession(undefined)).toBe(false);
    expect(isDemoSession({ tenant: { isDemo: false } } as any)).toBe(false);
    expect(isDemoSession({} as any)).toBe(false);
    expect(isDemoSession({ tenant: { isDemo: true } } as any)).toBe(true);
  });
});
```

`apps/guest-web/src/components/DemoChip.test.tsx`:

```tsx
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { DemoChip } from './DemoChip';

describe('guest DEMO chip', () => {
  it('shows for a demo session', () => {
    expect(renderToStaticMarkup(<DemoChip isDemo />)).toContain('DEMO');
  });
  it('is absent for a real tenant and for sessions stored before the field existed', () => {
    expect(renderToStaticMarkup(<DemoChip isDemo={false} />)).toBe('');
    expect(renderToStaticMarkup(<DemoChip />)).toBe('');
  });
});
```

- [ ] **Step 2: Run to verify they fail**

From each app dir: `npx vitest run src/components/DemoChip.test.tsx` (admin-web: `npx vitest run components/__tests__/DemoChip.test.tsx`) → FAIL (module not found).

- [ ] **Step 3: Implement**

In each of the three `sessionAuth.ts` files add to `SessionUser`:

```ts
  /** From GET /auth/me — true only for a central-admin demo tenant. */
  tenant?: { isDemo: boolean };
```

and export:

```ts
export function isDemoSession(session: SessionUser | null | undefined): boolean {
  return session?.tenant?.isDemo === true;
}
```

`apps/pos-web/src/components/DemoChip.tsx` (same file in kds-web `src/components/` and admin-web `components/` — for admin-web add `'use client';` as the first line):

```tsx
import { useEffect, useState } from 'react';
import { bootstrapSession, isDemoSession } from '@/utils/sessionAuth';

/** Pure view — what the tests render. Not dismissible by design (spec §3.4). */
export function DemoChipView({ isDemo }: { isDemo: boolean }) {
  if (!isDemo) return null;
  return (
    <span className="demo-chip" role="status" aria-label="Demo restoran — podaci nisu stvarni">
      DEMO
    </span>
  );
}

/**
 * Reads the shared page-load /auth/me probe (bootstrapSession dedupes it), so
 * adding the chip costs no extra request. A failed probe shows no chip rather
 * than a wrong one.
 */
export function DemoChip() {
  const [isDemo, setIsDemo] = useState(false);
  useEffect(() => {
    let alive = true;
    bootstrapSession()
      .then((s) => alive && setIsDemo(isDemoSession(s)))
      .catch(() => alive && setIsDemo(false));
    return () => {
      alive = false;
    };
  }, []);
  return <DemoChipView isDemo={isDemo} />;
}
```

Shared CSS (pos-web stylesheet with `--color-warning-fill`, guest-web `src/styles/index.css`, admin-web `app/globals.css`):

```css
/* Feature #9: marks a central-admin demo tenant. Token colours only. */
.demo-chip {
  display: inline-flex;
  align-items: center;
  padding: 0.125rem 0.5rem;
  border-radius: 999px;
  font-size: 0.6875rem;
  font-weight: 700;
  letter-spacing: 0.08em;
  background: var(--color-warning-fill, var(--color-warning));
  color: var(--color-on-warning, #12121c);
  user-select: none;
}
```

For kds-web put the same rule into `Header.module.css` as `.demoChip` and have the kds `DemoChipView` use `className={styles.demoChip}` (import `styles from './Header.module.css'`); keep `role="status"` and the text so the shared test still passes.

Placement:

- pos-web `TablesPage.tsx`: inside `<div className="pos-header-titles">` after the `<h1>` add `<DemoChip />`; same inside the brand block of `OrdersPage.tsx` and `PaymentPage.tsx`. Import `{ DemoChip } from '@/components/DemoChip'`.
- kds-web `Header.tsx`: after the `stationName` span inside `styles.left` add `<DemoChip />`.
- admin-web `DashboardHeader.tsx`: first child of the left `<div className="flex items-center gap-4">` → `<DemoChip />`.
- guest-web: `session.ts` `GuestSession` add `isDemo?: boolean;` (optional: sessions stored before this change lack it). `DemoChip.tsx`:

```tsx
export function DemoChip({ isDemo }: { isDemo?: boolean }) {
  if (isDemo !== true) return null;
  return (
    <span className="demo-chip" role="status" aria-label="Demo restoran — podaci nisu stvarni">
      DEMO
    </span>
  );
}
```

Export it from `src/components/index.ts` (`export { DemoChip } from './DemoChip';`) and in `MenuPage.tsx` header add `<DemoChip isDemo={session.isDemo} />` before the table label span. Confirm `RedeemPage.tsx` stores the whole server response via `setSession(...)`; if it maps fields individually, add `isDemo: data.isDemo`.

- [ ] **Step 4: Run to verify they pass**

In each app: `npx vitest run` (full suite) → PASS; `npx tsc --noEmit` → clean.

- [ ] **Step 5: Mutation check**

In pos-web `isDemoSession`, change `=== true` to `!== false` → "reads isDemo only from…" FAILS on `{}`. Revert.

- [ ] **Step 6: Commit**

```bash
pnpm exec prettier --write apps/pos-web/src apps/kds-web/src apps/admin-web/components apps/admin-web/utils apps/admin-web/app/globals.css apps/guest-web/src
git add apps/pos-web/src apps/kds-web/src apps/admin-web/components apps/admin-web/utils apps/admin-web/app/globals.css apps/guest-web/src
git commit -m "Show a DEMO chip in POS, KDS, admin and guest apps

A salesperson's demo must never be mistaken for a live restaurant; the chip
follows tenant.isDemo from the session and is absent for real tenants.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: Central admin „Demo restorani" page

**Files:**

- Modify: `apps/central-admin-web/types/index.ts` (add types)
- Modify: `apps/central-admin-web/api/client.ts` (methods before `listCrashReports`, ~line 538)
- Modify: `apps/central-admin-web/hooks/useApi.ts` (hooks)
- Modify: `apps/central-admin-web/components/DashboardSidebar.tsx:37` (nav item)
- Modify: `apps/central-admin-web/lib/env.ts` (app URLs)
- Create: `apps/central-admin-web/app/(dashboard)/demo-tenants/page.tsx`
- Test: `apps/central-admin-web/app/(dashboard)/demo-tenants/__tests__/page.test.tsx`
- Test: `apps/central-admin-web/api/__tests__/demo-tenants.test.ts`

**Interfaces:**

- Consumes: routes from Task 4.
- Produces: `DemoTenant`, `DemoCredentials` types; `centralApiClient.listDemoTenants()`, `.createDemoTenant(name?)`, `.resetDemoTenant(id)`, `.deleteDemoTenant(id)`; hooks `useDemoTenants()`, `useCreateDemoTenant()`, `useResetDemoTenant()`, `useDeleteDemoTenant()`; `posWebUrl()`, `adminWebUrl()` in `lib/env.ts`.

- [ ] **Step 1: Write the failing tests**

`api/__tests__/demo-tenants.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/env', async (orig) => ({ ...(await orig<object>()), useMockApi: () => false }));
vi.mock('@/utils/sessionAuth', () => ({
  bootstrapSession: vi.fn().mockResolvedValue(null),
  COOKIE_CAPABLE_HEADER: 'X-Client-Cookie-Capable',
  CSRF_HEADER: 'X-CSRF-Token',
  getCsrfToken: () => 'csrf',
  notifyUnauthorized: vi.fn(),
  PROXIED_API_BASE: '/api/backend/central',
}));

import { centralApiClient } from '../client';

describe('demo tenant API client', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  it('POSTs /demo-tenants with the name', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ tenantId: 't1' }), { status: 201 }));
    await centralApiClient.createDemoTenant('Kafana Test');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/backend/central/demo-tenants');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ name: 'Kafana Test' });
  });

  it('POSTs /demo-tenants/:id/reset and DELETEs /demo-tenants/:id', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await centralApiClient.resetDemoTenant('abc');
    await centralApiClient.deleteDemoTenant('abc');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/backend/central/demo-tenants/abc/reset');
    expect(fetchMock.mock.calls[1][0]).toBe('/api/backend/central/demo-tenants/abc');
    expect(fetchMock.mock.calls[1][1].method).toBe('DELETE');
  });

  it('surfaces the server 409 message', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ message: 'Samo demo restoran može da se resetuje.' }), {
        status: 409,
      })
    );
    await expect(centralApiClient.resetDemoTenant('real')).rejects.toThrow(
      'Samo demo restoran može da se resetuje.'
    );
  });
});
```

(If `PROXIED_API_BASE` in central-admin-web is not `/api/backend/central`, read `utils/sessionAuth.ts` and use its actual value in the mock and the expected URLs.)

`app/(dashboard)/demo-tenants/__tests__/page.test.tsx`:

```tsx
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const list = vi.fn();
const create = vi.fn();
const reset = vi.fn();
const del = vi.fn();

vi.mock('@/api/client', () => ({
  centralApiClient: {
    listDemoTenants: (...a: unknown[]) => list(...a),
    createDemoTenant: (...a: unknown[]) => create(...a),
    resetDemoTenant: (...a: unknown[]) => reset(...a),
    deleteDemoTenant: (...a: unknown[]) => del(...a),
  },
}));

import DemoTenantsPage from '../page';

const creds = {
  tenantId: 't1',
  name: 'Demo Restoran & Bar',
  locationId: 'l1',
  ownerEmail: 'marko@demo.rs',
  password: 'Demo!1234',
  demoSeededAt: '2026-09-27T15:30:00.000Z',
  employees: [{ code: 'EMP001', name: 'Marko Marković', role: 'Owner', pin: '1234' }],
};
const row = {
  id: 't1',
  name: 'Demo Restoran & Bar',
  slug: 'demo-ab12cd34',
  locationId: 'l1',
  demoSeededAt: '2026-09-27T15:30:00.000Z',
  demoSeedVersion: 1,
  createdAt: '2026-09-27T15:00:00.000Z',
};

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <DemoTenantsPage />
    </QueryClientProvider>
  );
}

describe('DemoTenantsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    list.mockResolvedValue([row]);
  });

  it('lists demo tenants with their last reset', async () => {
    renderPage();
    expect(await screen.findByText('Demo Restoran & Bar')).toBeInTheDocument();
    expect(screen.getByText(/Poslednji reset/i)).toBeInTheDocument();
  });

  it('creates a demo and shows the credentials once, in a copyable panel', async () => {
    create.mockResolvedValue(creds);
    renderPage();
    await screen.findByText('Demo Restoran & Bar');
    fireEvent.click(screen.getByRole('button', { name: 'Napravi demo restoran' }));
    expect(await screen.findByText('marko@demo.rs')).toBeInTheDocument();
    expect(screen.getByText('1234')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Kopiraj pristupne podatke' })).toBeInTheDocument();
  });

  it('asks for confirmation before resetting and does not reset on cancel', async () => {
    renderPage();
    await screen.findByText('Demo Restoran & Bar');
    fireEvent.click(screen.getByRole('button', { name: 'Resetuj Demo Restoran & Bar' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Otkaži' }));
    expect(reset).not.toHaveBeenCalled();

    reset.mockResolvedValue(creds);
    fireEvent.click(screen.getByRole('button', { name: 'Resetuj Demo Restoran & Bar' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Da, resetuj' }));
    await waitFor(() => expect(reset).toHaveBeenCalledWith('t1'));
  });

  it('enables delete only after the exact name is typed', async () => {
    del.mockResolvedValue(undefined);
    renderPage();
    await screen.findByText('Demo Restoran & Bar');
    fireEvent.click(screen.getByRole('button', { name: 'Obriši Demo Restoran & Bar' }));
    const confirm = await screen.findByRole('button', { name: 'Trajno obriši' });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Upišite naziv restorana'), {
      target: { value: 'Demo Restoran' },
    });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Upišite naziv restorana'), {
      target: { value: 'Demo Restoran & Bar' },
    });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    await waitFor(() => expect(del).toHaveBeenCalledWith('t1'));
  });

  it('shows the server refusal message when a reset is rejected', async () => {
    reset.mockRejectedValue(new Error('Samo demo restoran može da se resetuje.'));
    renderPage();
    await screen.findByText('Demo Restoran & Bar');
    fireEvent.click(screen.getByRole('button', { name: 'Resetuj Demo Restoran & Bar' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Da, resetuj' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Samo demo restoran može da se resetuje.'
    );
  });
});
```

- [ ] **Step 2: Run to verify they fail**

From `apps/central-admin-web`: `npx vitest run api/__tests__/demo-tenants.test.ts "app/(dashboard)/demo-tenants"` → FAIL.

- [ ] **Step 3: Implement**

`types/index.ts` append:

```ts
export interface DemoTenant {
  id: string;
  name: string;
  slug: string;
  locationId: string | null;
  demoSeededAt: string | null;
  demoSeedVersion: number | null;
  createdAt: string;
}

export interface DemoCredentials {
  tenantId: string;
  name: string;
  locationId: string;
  ownerEmail: string;
  password: string;
  demoSeededAt: string;
  employees: Array<{ code: string; name: string; role: string; pin: string }>;
}
```

`api/client.ts` — add `DemoCredentials, DemoTenant` to the `@/types` import and these methods inside the class (real API only: there is no mock-mode demo, a fake one would be exactly the "invented rows" the file's comments warn against):

```ts
  // ── Demo tenants (feature #9) — real API only ───────────────────────────

  /** GET /central/demo-tenants */
  listDemoTenants(): Promise<DemoTenant[]> {
    return this.get<DemoTenant[]>('/demo-tenants');
  }

  /** POST /central/demo-tenants — returns credentials shown once in the UI. */
  createDemoTenant(name?: string): Promise<DemoCredentials> {
    return this.post<DemoCredentials>('/demo-tenants', name ? { name } : {});
  }

  /** POST /central/demo-tenants/:id/reset — 409 for a non-demo tenant. */
  resetDemoTenant(id: string): Promise<DemoCredentials> {
    return this.post<DemoCredentials>(`/demo-tenants/${encodeURIComponent(id)}/reset`, {});
  }

  /** DELETE /central/demo-tenants/:id — 409 for a non-demo tenant. */
  deleteDemoTenant(id: string): Promise<void> {
    return this.delete<void>(`/demo-tenants/${encodeURIComponent(id)}`);
  }
```

`hooks/useApi.ts` append (add `DemoTenant, DemoCredentials` to the type import):

```ts
export function useDemoTenants() {
  return useQuery<DemoTenant[]>({
    queryKey: ['demo-tenants'],
    queryFn: () => centralApiClient.listDemoTenants(),
    staleTime: STALE_TIME,
  });
}

function useDemoMutation<TArg, TResult>(fn: (arg: TArg) => Promise<TResult>) {
  const queryClient = useQueryClient();
  return useMutation<TResult, Error, TArg>({
    mutationFn: fn,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['demo-tenants'] });
      queryClient.invalidateQueries({ queryKey: ['tenants'] });
    },
  });
}

export const useCreateDemoTenant = () =>
  useDemoMutation<string | undefined, DemoCredentials>((name) =>
    centralApiClient.createDemoTenant(name)
  );
export const useResetDemoTenant = () =>
  useDemoMutation<string, DemoCredentials>((id) => centralApiClient.resetDemoTenant(id));
export const useDeleteDemoTenant = () =>
  useDemoMutation<string, void>((id) => centralApiClient.deleteDemoTenant(id));
```

`lib/env.ts` append:

```ts
/** Where the demo's POS and admin logins live; overridable per deployment. */
export function posWebUrl(): string {
  return process.env.NEXT_PUBLIC_POS_WEB_URL || 'http://localhost:18081';
}
export function adminWebUrl(): string {
  return process.env.NEXT_PUBLIC_ADMIN_WEB_URL || 'http://localhost:13001';
}
```

`components/DashboardSidebar.tsx`: after the `Lokacije` item add `{ name: 'Demo restorani', href: '/demo-tenants', icon: Sparkles },` and add `Sparkles` to the `lucide-react` import.

`app/(dashboard)/demo-tenants/page.tsx`:

```tsx
'use client';

import { useState } from 'react';
import { DataErrorState, DataLoadingState } from '@/components/DataState';
import {
  useCreateDemoTenant,
  useDeleteDemoTenant,
  useDemoTenants,
  useResetDemoTenant,
} from '@/hooks/useApi';
import { formatDateTime } from '@/lib/format';
import { adminWebUrl, posWebUrl } from '@/lib/env';
import type { DemoCredentials, DemoTenant } from '@/types';

type Dialog = { kind: 'reset' | 'delete'; tenant: DemoTenant } | null;

function credentialsText(c: DemoCredentials): string {
  return [
    `Restoran: ${c.name}`,
    `ID klijenta: ${c.tenantId}`,
    `Admin prijava: ${c.ownerEmail} / ${c.password}`,
    ...c.employees.map((e) => `${e.role} ${e.name} — šifra ${e.code}, PIN ${e.pin}`),
  ].join('\n');
}

function CredentialsPanel({ creds, onClose }: { creds: DemoCredentials; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <section className="admin-card p-4 space-y-3" aria-label="Pristupni podaci demo restorana">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Pristupni podaci — {creds.name}</h2>
        <button className="text-sm text-gray-500" onClick={onClose}>
          Zatvori
        </button>
      </div>
      <p className="text-sm text-gray-500">Prikazuju se samo sada. Sačuvajte ih pre zatvaranja.</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt>ID klijenta</dt>
        <dd className="font-mono">{creds.tenantId}</dd>
        <dt>Admin e-pošta</dt>
        <dd className="font-mono">{creds.ownerEmail}</dd>
        <dt>Lozinka</dt>
        <dd className="font-mono">{creds.password}</dd>
      </dl>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-gray-500">
            <th>Zaposleni</th>
            <th>Uloga</th>
            <th>Šifra</th>
            <th>PIN</th>
          </tr>
        </thead>
        <tbody>
          {creds.employees.map((e) => (
            <tr key={e.code}>
              <td>{e.name}</td>
              <td>{e.role}</td>
              <td className="font-mono">{e.code}</td>
              <td className="font-mono">{e.pin}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <button
        className="admin-button-primary px-3 py-1.5 rounded-lg text-sm"
        onClick={async () => {
          await navigator.clipboard?.writeText(credentialsText(creds));
          setCopied(true);
        }}
      >
        Kopiraj pristupne podatke
      </button>
      {copied && <span className="ml-2 text-sm text-green-600">Kopirano</span>}
    </section>
  );
}

export default function DemoTenantsPage() {
  const { data, isLoading, isError, error, refetch } = useDemoTenants();
  const create = useCreateDemoTenant();
  const reset = useResetDemoTenant();
  const remove = useDeleteDemoTenant();
  const [creds, setCreds] = useState<DemoCredentials | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [typedName, setTypedName] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);
  const busy = create.isPending || reset.isPending || remove.isPending;

  async function run<T>(fn: () => Promise<T>, onDone: (r: T) => void) {
    setActionError(null);
    try {
      onDone(await fn());
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Akcija nije uspela.');
    } finally {
      setDialog(null);
      setTypedName('');
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold admin-heading">Demo restorani</h1>
          <p className="text-gray-500 dark:text-gray-400">
            Izolovani restorani sa realističnim podacima za prezentacije. Pravi klijenti se ovde ne
            mogu resetovati.
          </p>
        </div>
        <button
          className="admin-button-primary px-4 py-2 rounded-lg text-sm font-medium disabled:opacity-60"
          disabled={busy}
          onClick={() => run(() => create.mutateAsync(undefined), setCreds)}
        >
          {create.isPending ? 'Pravim demo…' : 'Napravi demo restoran'}
        </button>
      </div>

      {actionError && (
        <div role="alert" className="admin-card p-3 text-sm text-red-700 dark:text-red-300">
          {actionError}
        </div>
      )}
      {creds && <CredentialsPanel creds={creds} onClose={() => setCreds(null)} />}

      {isLoading ? (
        <DataLoadingState />
      ) : isError ? (
        <DataErrorState error={error} onRetry={() => refetch()} testId="demo-tenants-error" />
      ) : (
        <div className="admin-card overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="bg-gray-50 dark:bg-gray-700/50 text-left text-sm text-gray-500 dark:text-gray-400">
                <th className="p-4 font-medium">Naziv</th>
                <th className="p-4 font-medium">Poslednji reset</th>
                <th className="p-4 font-medium">Prijava</th>
                <th className="p-4 font-medium text-right">Akcije</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
              {(data ?? []).map((t) => (
                <tr key={t.id}>
                  <td className="p-4 font-medium">{t.name}</td>
                  <td className="p-4 text-sm">
                    {t.demoSeededAt ? formatDateTime(t.demoSeededAt) : '—'}
                  </td>
                  <td className="p-4 text-sm space-x-3">
                    <a
                      className="text-primary-600 underline"
                      href={posWebUrl()}
                      target="_blank"
                      rel="noreferrer"
                    >
                      POS
                    </a>
                    <a
                      className="text-primary-600 underline"
                      href={`${adminWebUrl()}/login`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Administracija
                    </a>
                  </td>
                  <td className="p-4 text-right space-x-2">
                    <button
                      className="px-3 py-1.5 rounded-lg text-sm border"
                      disabled={busy}
                      aria-label={`Resetuj ${t.name}`}
                      onClick={() => setDialog({ kind: 'reset', tenant: t })}
                    >
                      {reset.isPending && dialog?.tenant.id === t.id ? 'Resetujem…' : 'Resetuj'}
                    </button>
                    <button
                      className="px-3 py-1.5 rounded-lg text-sm border text-red-600"
                      disabled={busy}
                      aria-label={`Obriši ${t.name}`}
                      onClick={() => setDialog({ kind: 'delete', tenant: t })}
                    >
                      Obriši
                    </button>
                  </td>
                </tr>
              ))}
              {(data ?? []).length === 0 && (
                <tr>
                  <td colSpan={4} className="px-4 py-12 text-center text-gray-500">
                    Još nema demo restorana.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          <p className="px-4 py-2 text-xs text-gray-500">
            Poslednji reset — vreme kada su demo podaci poslednji put generisani.
          </p>
        </div>
      )}

      {dialog && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 grid place-items-center bg-black/40"
        >
          <div className="admin-card p-6 w-full max-w-md space-y-4">
            {dialog.kind === 'reset' ? (
              <>
                <h2 className="font-semibold">Resetovati „{dialog.tenant.name}"?</h2>
                <p className="text-sm text-gray-500">
                  Sve porudžbine, izveštaji i zalihe biće zamenjeni svežim demo podacima. Upareni
                  uređaji ostaju.
                </p>
                <div className="flex justify-end gap-2">
                  <button className="px-3 py-1.5 rounded-lg border" onClick={() => setDialog(null)}>
                    Otkaži
                  </button>
                  <button
                    className="admin-button-primary px-3 py-1.5 rounded-lg"
                    disabled={busy}
                    onClick={() => run(() => reset.mutateAsync(dialog.tenant.id), setCreds)}
                  >
                    {reset.isPending ? 'Resetujem…' : 'Da, resetuj'}
                  </button>
                </div>
              </>
            ) : (
              <>
                <h2 className="font-semibold">Trajno obrisati „{dialog.tenant.name}"?</h2>
                <label className="block text-sm">
                  Upišite naziv restorana
                  <input
                    className="mt-1 w-full px-3 py-2 border rounded-lg"
                    value={typedName}
                    onChange={(e) => setTypedName(e.target.value)}
                  />
                </label>
                <div className="flex justify-end gap-2">
                  <button className="px-3 py-1.5 rounded-lg border" onClick={() => setDialog(null)}>
                    Otkaži
                  </button>
                  <button
                    className="px-3 py-1.5 rounded-lg bg-red-600 text-white disabled:opacity-50"
                    disabled={busy || typedName !== dialog.tenant.name}
                    onClick={() =>
                      run(
                        () => remove.mutateAsync(dialog.tenant.id),
                        () => setCreds(null)
                      )
                    }
                  >
                    Trajno obriši
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
```

If `admin-button-primary` is not an existing class, `Grep` `app/globals.css` for the primary button class used by other pages (e.g. the plans page's create button) and use that instead.

- [ ] **Step 4: Run to verify they pass**

From `apps/central-admin-web`: `npx vitest run` → PASS (whole suite); `npx tsc --noEmit` → clean.

- [ ] **Step 5: Mutation check**

Change `typedName !== dialog.tenant.name` to `typedName.length === 0` → "enables delete only after the exact name is typed" FAILS. Revert.

- [ ] **Step 6: Commit**

```bash
pnpm exec prettier --write apps/central-admin-web/app apps/central-admin-web/api apps/central-admin-web/hooks apps/central-admin-web/types apps/central-admin-web/components apps/central-admin-web/lib
git add apps/central-admin-web
git commit -m "Add Demo restorani page to central admin

Create, reset (confirmed) and delete (typed name) demo tenants; credentials
are shown once in a copyable panel.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 8: Docker end-to-end with screenshots

**Files:**

- Create (outside the repo, not committed): `D:\Claude\Ugostiteljski POS\materijali\src\snimanje-demo.cjs`
- Temporarily modify (back up and restore): `D:\Claude\Ugostiteljski POS\repo\infrastructure\docker\.env`

**Interfaces:**

- Consumes: every route and UI from Tasks 1-7; the Docker stack ports used by `snimanje-ekrana.cjs` (POS 18081, KDS 18082, admin 13001, central 13002, gateway 13100).

Why a separate script: `snimanje-ekrana.cjs` is bound to the gateway's configured tenant; this flow creates its own tenant and rebinds the gateway, which must not leak into the marketing captures.

- [ ] **Step 1: Start the stack with the new code**

Start Docker Desktop manually (CLAUDE.md). Then, from `repo/infrastructure/docker`:

```powershell
Copy-Item .env .env.before-demo-e2e
docker compose build cloud-api central-admin-web admin-web kds-web pos-web guest-web
docker compose up -d
docker compose logs cloud-api --tail 50
```

Expected: cloud-api log shows migration `0032_demo_tenant_flag` applied and "Nest application successfully started". If migrate fails, stop and report — do not continue.

- [ ] **Step 2: Write the capture script**

`D:\Claude\Ugostiteljski POS\materijali\src\snimanje-demo.cjs`:

```js
// Demo tenant E2E (feature #9): create -> screenshots -> reset -> screenshots.
// Usage: node snimanje-demo.cjs create   (creates a demo, pairs a gateway, prints .env lines)
//        node snimanje-demo.cjs shots <tenantId> <tag>
//        node snimanje-demo.cjs reset <tenantId>
const fs = require('fs');
const path = require('path');
const { chromium } = require(
  require.resolve('@playwright/test', {
    paths: ['D:/Claude/Ugostiteljski POS/repo/apps/pos-web'],
  })
);

const OUT = 'D:/Claude/Ugostiteljski POS/materijali/screenshots/demo';
fs.mkdirSync(OUT, { recursive: true });
const POS = 'http://localhost:18081';
const KDS = 'http://localhost:18082';
const ADMIN = 'http://localhost:13001';
const CENTRAL = 'http://localhost:13002';
const [cmd, arg1, arg2] = process.argv.slice(2);

async function post(page, url, data, method = 'POST') {
  const res = await page.evaluate(
    async ([u, d, m]) => {
      const r = await fetch(u, {
        method: m,
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'x-client-cookie-capable': '1' },
        body: d === null ? undefined : JSON.stringify(d),
      });
      return { status: r.status, body: await r.text() };
    },
    [url, data, method]
  );
  if (res.status >= 400) throw new Error(`${url} -> ${res.status} ${res.body.slice(0, 300)}`);
  return res.body ? JSON.parse(res.body) : {};
}

async function central(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'sr-RS' });
  const page = await ctx.newPage();
  await page.goto(CENTRAL + '/login');
  await post(page, '/api/backend/central/auth/login', {
    email: 'central-admin@ugostiteljski-pos.local',
    password: 'CentralAdmin!1234',
  });
  return page;
}

async function shot(page, name) {
  await page.waitForTimeout(1500);
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  console.log('shot', name);
}

(async () => {
  const browser = await chromium.launch();
  const c = await central(browser);

  if (cmd === 'create') {
    const creds = await post(c, '/api/backend/central/demo-tenants', {});
    console.log('CREDENTIALS', JSON.stringify(creds));
    // Pair a site_gateway device for the demo tenant as its owner (infrastructure/docker/.env.example §Site Gateway).
    const a = await (await browser.newContext()).newPage();
    await a.goto(ADMIN + '/login');
    await post(a, '/api/backend/auth/login', {
      tenantId: creds.tenantId,
      email: creds.ownerEmail,
      password: creds.password,
    });
    const code = await post(a, '/api/backend/devices/pairing-codes', {
      deviceType: 'site_gateway',
      locationId: creds.locationId,
    });
    console.log('PAIRING CODE RESPONSE', JSON.stringify(code));
    const redeemed = await post(a, '/api/backend/devices/pairing-codes/redeem', {
      code: code.code,
      name: 'Demo gateway',
    });
    console.log('REDEEM RESPONSE', JSON.stringify(redeemed));
    const deviceId = redeemed.device?.id ?? redeemed.deviceId ?? redeemed.id;
    console.log(
      '\nPut these into infrastructure/docker/.env, then rebuild pos-web and kds-web and restart site-gateway:'
    );
    console.log(`SITE_GATEWAY_TENANT_ID=${creds.tenantId}`);
    console.log(`SITE_GATEWAY_LOCATION_ID=${creds.locationId}`);
    console.log(`SITE_GATEWAY_DEVICE_ID=${deviceId}`);
    console.log(`SITE_GATEWAY_DEVICE_CREDENTIAL=${redeemed.credential}`);
  }

  if (cmd === 'shots') {
    const tenantId = arg1;
    const tag = arg2 || 'pre';
    await c.goto(CENTRAL + '/demo-tenants');
    await shot(c, `${tag}-central-demo-list`);

    const a = await (
      await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'sr-RS' })
    ).newPage();
    await a.goto(ADMIN + '/login');
    await post(a, '/api/backend/auth/login', {
      tenantId,
      email: 'marko@demo.rs',
      password: 'Demo!1234',
    });
    await a.goto(ADMIN + '/analytics');
    await shot(a, `${tag}-admin-analytics`);
    const adminText = await a.evaluate(() => document.body.innerText);
    if (!adminText.includes('DEMO')) throw new Error('admin-web: DEMO chip missing');

    const k = await (
      await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'sr-RS' })
    ).newPage();
    await k.goto(KDS + '/');
    await post(k, '/api/backend/auth/login', {
      tenantId,
      email: 'marko@demo.rs',
      password: 'Demo!1234',
    });
    await k.goto(KDS + '/');
    await k.getByText('Kuhinja').first().click();
    await shot(k, `${tag}-kds-board`);

    const p = await (
      await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'sr-RS' })
    ).newPage();
    await p.goto(POS + '/');
    await shot(p, `${tag}-pos-login`);
    console.log(
      'POS: pair the till in the gateway admin page and log in with EMP002 / 2345, then run shots again for pos-tables if needed.'
    );
  }

  if (cmd === 'reset') {
    const creds = await post(c, `/api/backend/central/demo-tenants/${arg1}/reset`, {});
    console.log('RESET', creds.demoSeededAt);
  }

  await browser.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
```

If `/analytics` is not the admin-web analytics route, `Glob` `apps/admin-web/app/(dashboard)/*/page.tsx` and use the analytics/reports route. If the central login path differs, copy it from `snimanje-ekrana.cjs`'s `central` block (it posts to `/api/backend/auth/login` on the central app — use exactly what that file uses).

- [ ] **Step 3: Create the demo and bind the gateway**

```powershell
cd "D:\Claude\Ugostiteljski POS\materijali\src"
node snimanje-demo.cjs create
```

Expected: `CREDENTIALS {...}` with a tenantId, and four `SITE_GATEWAY_*` lines. Put them into `repo/infrastructure/docker/.env`, then:

```powershell
cd "D:\Claude\Ugostiteljski POS\repo\infrastructure\docker"
docker compose build pos-web kds-web
docker compose up -d site-gateway pos-web kds-web
```

- [ ] **Step 4: Screenshots before reset**

`node snimanje-demo.cjs shots <tenantId> pre` → PNGs `pre-central-demo-list`, `pre-admin-analytics`, `pre-kds-board`, `pre-pos-login` in `materijali/screenshots/demo`. Then pair the POS till through the gateway (as `snimanje-ekrana.cjs` `pairDevice` does), log in with `EMP002` / `2345`, and capture the tables screen as `pre-pos-tables.png` (6 occupied tables, DEMO chip in header). Open each PNG with `Read` and check: central list shows the demo; analytics shows ~60 orders today; KDS shows 3 tickets (queued/preparing/ready); POS shows DEMO chip and occupied tables.

- [ ] **Step 5: Reset and screenshots after**

`node snimanje-demo.cjs reset <tenantId>` → prints a new `demoSeededAt`. Without re-pairing, reload the POS till (the device row survived — Review Focus #4) and capture `post-pos-tables.png`; then `node snimanje-demo.cjs shots <tenantId> post`. Check the same four facts and that the POS did not ask to re-pair.

- [ ] **Step 6: Guard check on the real stack**

With the central page from the script (or curl through the central proxy), `POST /api/backend/central/demo-tenants/<SEEDED real tenant id>/reset` → expect 409 „Samo demo restoran može da se resetuje." (the real tenant id is the old `SITE_GATEWAY_TENANT_ID` in `.env.before-demo-e2e`).

- [ ] **Step 7: Restore the environment**

```powershell
cd "D:\Claude\Ugostiteljski POS\repo\infrastructure\docker"
Copy-Item .env.before-demo-e2e .env -Force
docker compose build pos-web kds-web
docker compose up -d site-gateway pos-web kds-web
```

Delete the demo from the central page („Obriši", typed name) and confirm the list is empty. Nothing in this task is committed (the script and screenshots live outside the repo; `.env` is gitignored). Report the screenshot paths and any step that could not be run.

---

## Self-review (done while writing)

- **Spec coverage.** §3.1 → Task 1. §3.2 builder/content/pricing/writer → Tasks 2-3. §3.3 endpoints, lock, 409 text, children-first deletes, devices preserved → Tasks 3-4. §3.4 chip in four apps → Tasks 5-6. §3.5 page, confirm, typed-name delete, copyable one-time credentials → Task 7. §4 409 under lock, rollback, progress state (button labels „Pravim demo…"/„Resetujem…") → Tasks 4 and 7. §5 generator determinism/pricing/counts, Postgres isolation/idempotence/concurrency, guard, UI vitest, Docker screenshots → Tasks 2, 3, 4, 6, 7, 8.
- **Spec gaps / rulings** (also returned to the caller):
  1. _Fiscal receipts:_ cloud-api has no fiscal tables (fiscal profiles live in site-gateway), so "fiscal receipts for paid orders where the model supports it" is a no-op in the cloud scenario. No mock profile is created by the endpoint; `demo-fiskalni-profil.cjs` remains the way to configure one on a gateway.
  2. _Business date before 09:00:_ timestamps fall back to the last 12 h (can start yesterday), businessDate stays today, per spec.
  3. _What "reset" preserves_ is decided by the policy registry: tenant, legal entity, location, subscription + snapshots, devices, pairing codes, module settings, delivery configs, notification rules/webhooks, audit logs. Employee-bound tables (notification preferences, push tokens) are reset with the employees.
  4. _Subscription_ is created after the scenario commit (CentralSubscriptionService owns its writes); on failure the tenant is torn down rather than left without entitlements.
  5. _Admin login link_ cannot pre-fill the tenant; the tenant id is in the credentials panel.
  6. _POS on Docker_ requires rebinding the single site-gateway to the demo tenant (Task 8, restored afterwards); there is no multi-gateway local setup.
- **Placeholder scan.** Remaining "check X, then use its exact name" instructions are bounded lookups of names this plan could not read without re-reading the 99 KB schema (listed at the point of use); no step says "add error handling" or "similar to Task N".
- **Type consistency.** `DemoScenario`, `DemoSecrets`, `DemoWriteResult`, `DemoTx`, `DemoCredentials`, `DemoTenantView`/`DemoTenant` names match across Tasks 2-7; `writeDemoScenario(tx, { tenantId, locationId, scenario, secrets })` has one signature everywhere; `reset(tenantId, { writer })` matches the rollback test.
- **Review Focus.** All five lines have a named test in Tasks 3-4 plus a mutation step that proves it can fail.
