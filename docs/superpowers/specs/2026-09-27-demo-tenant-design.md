# Demo tenant — one-click realistic restaurant for sales demos (feature #9)

**Status:** design approved in chat 2026-09-27 (approach A: demo data as code, separate demo tenant).

## 1. Goal

A salesperson opens central admin, clicks „Napravi demo restoran", and within seconds has an
isolated tenant that looks like a restaurant mid-service: a full trading day in reports, open
tables on the POS, tickets on the KDS, an open guest request, stock warnings in admin. After the
meeting, „Resetuj demo" brings it back to the same fresh state (times relative to "now"). A real
tenant can never be reset or deleted by this feature. Success = create → show POS/KDS/admin
reports → reset → show again, on the Docker stack, with screenshots.

## 2. What exists

- `apps/cloud-api/src/database/seed.ts` — idempotent script seeding plans, a demo tenant, menu with
  modifier groups, tables, employees, and one trading day (orders, payments, cash sessions) using
  `order-pricing.ts`. Script only; no API/UI.
- Central admin module (`apps/cloud-api/src/modules/central-admin/`: tenant, plan, subscription
  services) and `apps/central-admin-web`.
- Guest requests, modifiers, KDS production tickets, inventory tables, analytics reading
  `orders`/`payments` by `businessDate`.

## 3. Design

### 3.1 Data model

- Migration: `tenants.is_demo boolean not null default false`, `tenants.demo_seeded_at timestamptz null`,
  `tenants.demo_seed_version int null`. Hand-written, house style, journal entry.

### 3.2 Scenario generator (`DemoScenarioService`, cloud-api)

- Pure, deterministic builder: `buildScenario(now, rngSeed)` → plain data (menu, areas/tables,
  employees + PINs, orders with items/modifiers/notes, payments, cash sessions, production tickets,
  guest requests, inventory levels/movements). Times are offsets from `now` in the location's
  timezone; `businessDate` = today.
- Content: menu reused from seed (with modifier groups and defaults); ~60 paid orders spread over
  breakfast/lunch/dinner peaks with a realistic mix; 6 open tables, 3 with KDS tickets in various
  states; 1 open guest request („traži račun"); a closed morning cash session and an open evening
  one; fiscal receipts for paid orders via the existing mock fiscal profile where the model
  supports it; 3 inventory items below their minimum.
- Totals are computed with the same pricing code as live orders (`order-pricing.ts` /
  `calculateOrderItemTotals`), never hand-typed.
- Writer: inserts the scenario for one tenant id inside one transaction.

### 3.3 Endpoints (central admin only, existing central-admin auth)

- `POST /central/demo-tenants` { name? } → creates tenant (`is_demo=true`), location, legal
  entity/fiscal mock profile, subscription on the top plan, then writes the scenario. Returns
  tenant id, name, owner e-mail and demo PINs (shown only in central admin).
- `GET /central/demo-tenants` → list with `demoSeededAt`.
- `POST /central/demo-tenants/:id/reset` → in one transaction: lock the tenant row
  (`SELECT … FOR UPDATE`), refuse unless `is_demo = true` (409 „Samo demo restoran može da se
  resetuje"), delete all tenant-owned rows (children first, every delete filtered by `tenant_id`),
  re-write the scenario with `now`, set `demo_seeded_at`. Concurrent resets serialize on the lock.
- `DELETE /central/demo-tenants/:id` → same guard, removes the tenant entirely.
- Devices: a site-gateway paired to a demo tenant keeps its device row across resets (devices and
  pairing are preserved; only business data is regenerated) so the demo till keeps working.

### 3.4 DEMO marker in apps

- Session/bootstrap responses include `tenant.isDemo`; pos-web, kds-web, admin-web and guest-web
  show a small „DEMO" chip in the header (tokens, not dismissible). Absent for real tenants.

### 3.5 Central admin UI

- „Demo restorani" page: list (name, last reset, links to POS/admin login), buttons „Napravi demo
  restoran", „Resetuj" (confirm dialog), „Obriši" (confirm, typed name). Credentials appear once in
  a copyable panel after create/reset.

## 4. Error handling

- Reset on a non-demo tenant → 409, nothing touched (checked under the row lock).
- Generator failure → transaction rolls back; the demo stays in its previous state.
- Long reset (> a few seconds) → UI shows progress state; endpoint is synchronous.

## 5. Testing

- Generator: deterministic for a fixed seed; every order total equals the pricing code's result;
  counts per category/time band as specified.
- Postgres tier: two tenants (real + demo) with rows in every tenant-owned table → reset demo →
  real tenant's row counts unchanged in every table; demo counts equal a fresh scenario; reset
  twice → same counts (idempotent); concurrent resets → both succeed serially, no duplicates.
- Guard: reset/delete of a real tenant → 409 and zero rows changed.
- UI stores: vitest for central-admin-web actions and DEMO chip rendering condition.
- Docker end to end with screenshots (central admin list, POS tables, KDS board, admin analytics,
  after reset).

## 6. Out of scope

Scheduled nightly reset, self-service demo signup, demo data in languages other than Serbian,
multi-location demo.
