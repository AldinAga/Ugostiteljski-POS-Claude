# Card Payment + Split Bill Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Use the capitalized tools (`Read`, `Grep`, `Edit`, `Write`, `Bash`/`PowerShell`); verify your first tool call succeeds.

**Goal:** Let the POS take several payments per order — cash and card, whole remainder, N-way split or custom amount — void a payment before the order closes, and issue one fiscal receipt with every tender at close.

**Architecture:** The Site Gateway stays the POS's write path: it guards overpayment and tracks the closed state in SQLite (v13) and emits `order.payment_recorded.offline` / `order.payment_voided.offline` through the existing outbox. cloud-api claims the order row with a conditional UPDATE for cloud-direct captures, applies voids in one transaction with audit + cash reversal, and exposes payments-by-method and cash-session summaries to admin-web and owner-mobile.

**Tech Stack:** NestJS + Drizzle/Postgres (cloud-api, Jest + Postgres tier), Fastify + better-sqlite3 (site-gateway, Vitest), React (pos-web, admin-web Next.js, owner-mobile Expo; Vitest).

**Spec:** `docs/superpowers/specs/2026-09-29-card-and-split-payment-design.md`

## Global Constraints

- Money is integer minor units (`*Minor`), never floats; split shares sum EXACTLY to the remaining amount.
- Serbian user-facing strings, English code comments; comment the why.
- Claim, don't check-then-write: every guard in cloud-api is a conditional UPDATE whose returned row is checked, inside a transaction; every query filters `tenant_id`.
- Allowed methods: `'cash' | 'card'` only. Fiscal mapping `cash → 'Cash'`, `card → 'Card'`.
- Change (kusur) is never booked; booked cash = `min(tendered, share)`.
- Void only before close; after close → 409.
- New cloud route → `@RequirePermission`; new key `payments.void`; migration `0035_payment_void_permission.sql`, journal idx 35, `when` 1788300000000. Never run `drizzle-kit generate`.
- Gateway SQLite `SCHEMA_VERSION` 12 → 13.
- Card reference format `kartica;last4=NNNN;auth=XXXX` (parts optional), max 150 chars.
- Before cloud-api tests: `npm run build --prefix packages/module-registry && npm run build --prefix packages/contracts && npm run build --prefix packages/entitlement-contracts` (from `repo/`).
- Live verification only on the local Docker stack (`infrastructure/docker/docker-compose.yml`); rebuild after merge.
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Branch from `master`; never push.

## Review Focus

1. Two terminals paying the last remainder at once → exactly one succeeds, `paid_minor` never exceeds total — pinned by `capture overpayment race` in Task 3 (real Postgres) and `rejects a second payment beyond the remainder` in Task 1.
2. Void after the order closed → 409 in gateway and cloud, nothing reversed — pinned by `refuses void after close` (Task 1) and `voidPayment after close rolls back` (Task 3).
3. Split 100,00 / 3 and a custom payment mid-split → shares sum exactly, next share re-balances — pinned by `splitShares sums exactly` / `nextShare rebalances` (Task 6).
4. Retried POST of an already-recorded payment after the order closed → same payment, 201, no 409 — pinned by `replay after close returns existing` (Task 1).
5. Fiscal payments that do not sum to the total never reach the provider — pinned by `rejects payments that do not sum to total` (Task 6), plus mixed-tender mapping.

---

### Task 1: Gateway — SQLite v13, remaining guard, closed state, void

**Files:**

- Modify: `apps/site-gateway/src/database/migrate.ts` (SCHEMA_VERSION, new `< 13` step)
- Modify: `apps/site-gateway/src/database/schema.sql` (local_payments / local_orders columns)
- Modify: `apps/site-gateway/src/components/orders/local-order.service.ts`
- Test: `apps/site-gateway/src/components/orders/local-order.service.test.ts`, `apps/site-gateway/src/database/migrate.test.ts`

**Interfaces:**

- Produces:
  - `LocalPaymentRow` gains `status: 'captured' | 'voided'`, `voided_at: string | null`, `void_reason: string | null`; `LocalOrderRow` gains `closed_at: string | null`.
  - `class PaymentGuardError extends Error { code: 'OVERPAYMENT' | 'ORDER_CLOSED' | 'PAYMENT_NOT_FOUND'; remainingMinor?: number }`
  - `getPaymentSummary(orderId: string): LocalPaymentSummary | null` where `LocalPaymentSummary = { totalMinor: number; paidMinor: number; remainingMinor: number; closed: boolean; payments: LocalPaymentRow[] }` (payments = captured only, created_at ASC).
  - `recordPayment(...)` now returns `LocalOrderWithPayment & { summary: LocalPaymentSummary }` and throws `PaymentGuardError`.
  - `voidPayment(orderId: string, paymentId: string, input: { employeeId?: string; reason?: string }): { payment: LocalPaymentRow; summary: LocalPaymentSummary } | null` (null = unknown order).
  - Outbox event `order.payment_voided.offline`, payload `{ clientOrderId, clientPaymentId, tenantId, locationId, employeeId, reason }`.

- [ ] **Step 1: Write the failing tests** (same real better-sqlite3 + `runMigrations` harness the file already uses; helper `seedOrderWithItems(total)` creates an order and one item with `line_total_minor = total`)

```ts
it('rejects a second payment beyond the remainder', () => {
  const orderId = seedOrderWithItems(10000);
  service.recordPayment(orderId, { amountMinor: 6000, methodType: 'cash' });
  expect(() => service.recordPayment(orderId, { amountMinor: 4001, methodType: 'card' })).toThrow(
    expect.objectContaining({ code: 'OVERPAYMENT', remainingMinor: 4000 })
  );
  expect(service.getPaymentSummary(orderId)).toMatchObject({
    paidMinor: 6000,
    remainingMinor: 4000,
    closed: false,
  });
  expect(countOutbox('order.payment_recorded.offline')).toBe(1);
});

it('closes the order when captured sum reaches the total, mixed tenders', () => {
  const orderId = seedOrderWithItems(10000);
  service.recordPayment(orderId, { amountMinor: 3334, methodType: 'cash' });
  const r = service.recordPayment(orderId, {
    amountMinor: 6666,
    methodType: 'card',
    reference: 'kartica;last4=1234',
  });
  expect(r.summary).toMatchObject({ paidMinor: 10000, remainingMinor: 0, closed: true });
  expect(r.summary.payments.map((p) => p.method_type)).toEqual(['cash', 'card']);
});

it('rejects any payment once closed', () => {
  const orderId = seedOrderWithItems(500);
  service.recordPayment(orderId, { amountMinor: 500 });
  expect(() => service.recordPayment(orderId, { amountMinor: 1 })).toThrow(
    expect.objectContaining({ code: 'ORDER_CLOSED' })
  );
});

it('replay after close returns existing', () => {
  const orderId = seedOrderWithItems(500);
  const first = service.recordPayment(orderId, { id: 'pay-a', amountMinor: 500 });
  const again = service.recordPayment(orderId, { id: 'pay-a', amountMinor: 500 });
  expect(again.payment.id).toBe(first.payment.id);
  expect(countOutbox('order.payment_recorded.offline')).toBe(1);
});

it('voids a payment before close, restores remainder, writes outbox', () => {
  const orderId = seedOrderWithItems(10000);
  const p = service.recordPayment(orderId, { amountMinor: 4000, methodType: 'card' });
  const v = service.voidPayment(orderId, p.payment.id, { reason: 'Pogrešan iznos' })!;
  expect(v.payment.status).toBe('voided');
  expect(v.summary).toMatchObject({ paidMinor: 0, remainingMinor: 10000, payments: [] });
  expect(countOutbox('order.payment_voided.offline')).toBe(1);
  // idempotent second void: no second event
  service.voidPayment(orderId, p.payment.id, {});
  expect(countOutbox('order.payment_voided.offline')).toBe(1);
});

it('refuses void after close', () => {
  const orderId = seedOrderWithItems(500);
  const p = service.recordPayment(orderId, { amountMinor: 500 });
  expect(() => service.voidPayment(orderId, p.payment.id, {})).toThrow(
    expect.objectContaining({ code: 'ORDER_CLOSED' })
  );
  expect(countOutbox('order.payment_voided.offline')).toBe(0);
});
```

In `migrate.test.ts`: `it('v12 database gains payment status/void columns and local_orders.closed_at at v13')` — build a v12 DB (existing fixture pattern), run `runMigrations`, assert `PRAGMA table_info` contains `status`, `voided_at`, `void_reason` on `local_payments` and `closed_at` on `local_orders`, and an existing payment row reads `status = 'captured'`.

- [ ] **Step 2: Run to verify they fail**

Run (in `apps/site-gateway`): `npx vitest run src/components/orders/local-order.service.test.ts src/database/migrate.test.ts`
Expected: FAIL (`getPaymentSummary is not a function`, missing columns).

- [ ] **Step 3: Implement**

- `migrate.ts`: `SCHEMA_VERSION = 13`; step `if (fromVersion > 0 && fromVersion < 13)` with `addColumnIfMissing` for the four columns (`status TEXT NOT NULL DEFAULT 'captured'`), comment citing the spec. `schema.sql`: same columns in the CREATE TABLEs; replace the "cash-only" comment with the card rationale (terminal is independent of the WAN).
- `getPaymentSummary`: `totalMinor = SELECT COALESCE(SUM(line_total_minor),0) FROM local_order_items WHERE local_order_id=?`; `paidMinor` = sum of `status='captured'` payments; `closed = closed_at IS NOT NULL`.
- `recordPayment`: keep the idempotent early return FIRST; then inside `this.db.transaction` compute the summary, throw `ORDER_CLOSED` if closed, `OVERPAYMENT` if `amountMinor > remainingMinor`, insert, and when `paid + amount === total` run `UPDATE local_orders SET closed_at = datetime('now') WHERE id = ? AND closed_at IS NULL`.
- `voidPayment`: unknown order → null; unknown payment for that order → `PAYMENT_NOT_FOUND`; already voided → return current state without writing; closed → `ORDER_CLOSED`; else in one tx `UPDATE local_payments SET status='voided', voided_at=datetime('now'), void_reason=? WHERE id=? AND status='captured'` + outbox row.
- Update `RecordLocalPaymentInput.methodType` doc: `'cash' | 'card'`.

- [ ] **Step 4: Run to verify they pass**

Run: `npx vitest run src/components/orders src/database`
Expected: PASS (all, including pre-existing tests).

- [ ] **Step 5: Mutation check** — delete the `amountMinor > remainingMinor` throw; `rejects a second payment beyond the remainder` must FAIL. Delete the `closed` check in `voidPayment`; `refuses void after close` must FAIL. Restore both.

- [ ] **Step 6: Commit**

```bash
git add apps/site-gateway/src/database apps/site-gateway/src/components/orders/local-order.service.ts apps/site-gateway/src/components/orders/local-order.service.test.ts
git commit -m "Guard gateway payments against overpayment and add pre-close void" -m "Split bills need several payments per order; the gateway now tracks the remainder and closed state (SQLite v13) and emits order.payment_voided.offline." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: Gateway routes — card allowed, summary, void

**Files:**

- Modify: `apps/site-gateway/src/components/orders/order-routes.ts:280-355` and `toPaymentResponse`
- Test: `apps/site-gateway/src/components/orders/order-routes.test.ts`

**Interfaces:**

- Consumes: Task 1 `recordPayment`, `voidPayment`, `getPaymentSummary`, `PaymentGuardError`.
- Produces (HTTP, device-authenticated like the rest of the file, tenant-checked via `getById(id, { tenantId: request.tenantId })`):
  - `POST /orders/:localOrderId/payments` body `methodType: 'cash' | 'card'` (Type.Union of literals), `reference` maxLength 150. 201 → `{ ...payment, summary }`. 409 → `{ error, code: 'OVERPAYMENT' | 'ORDER_CLOSED', remainingMinor? }`.
  - `GET /orders/:localOrderId/payments` → 200 `LocalPaymentSummary` shaped camelCase: `{ totalMinor, paidMinor, remainingMinor, closed, payments: PaymentResponse[] }`.
  - `POST /orders/:localOrderId/payments/:paymentId/void` body `{ employeeId?: string, reason?: string (≤200) }` → 200 `{ payment, summary }`; 404 unknown order/payment; 409 `ORDER_CLOSED`.

- [ ] **Step 1: Write the failing tests** (`app.inject`, existing harness)

```ts
it('accepts a card payment offline', async () => {
  /* POST methodType 'card' → 201, body.methodType 'card', body.summary.remainingMinor === total - amount */
});
it('still rejects voucher', async () => {
  /* methodType 'voucher' → 400 */
});
it('maps OVERPAYMENT to 409 with remainingMinor', async () => {
  /* pay 6000 of 10000, then 5000 → 409 { code: 'OVERPAYMENT', remainingMinor: 4000 } */
});
it('GET payments returns totals and captured payments only', async () => {
  /* after pay+void: payments.length 0, remainingMinor = total */
});
it('void route returns 409 after close and 404 for another tenant', async () => {
  /* full pay → void → 409; order of tenant B with tenant A creds → 404 */
});
```

- [ ] **Step 2: Run** `npx vitest run src/components/orders/order-routes.test.ts` → FAIL (card 400, routes 404).

- [ ] **Step 3: Implement** — delete the cash-only block (replace its comment with the spec §3.3 rationale), map `PaymentGuardError` to 409/404 in a small `sendGuardError(reply, err)` helper, add the two routes, add `summary` to the POST response; `toPaymentResponse` returns `status: payment.status`.

- [ ] **Step 4: Run** `npx vitest run` (whole gateway) → PASS.

- [ ] **Step 5: Commit** — `git add apps/site-gateway/src/components/orders/order-routes.ts apps/site-gateway/src/components/orders/order-routes.test.ts`; message "Allow card payments and payment voids through the gateway" + trailer.

---

### Task 3: Cloud — overpayment claim-guard, atomic close, voidPayment

**Files:**

- Modify: `apps/cloud-api/src/modules/payments/payment.service.ts` (`capturePayment`, `applyPaidToOrder` → `claimOrderPayment`, new `voidPayment`)
- Test: `apps/cloud-api/src/modules/payments/payment.service.spec.ts` (mock harness, update sequencing), `apps/cloud-api/test/postgres/split-payment.postgres.spec.ts` (new)

**Interfaces:**

- Produces:
  - `capturePayment(data: {...existing, enforceRemaining?: boolean /* default true */})` — unchanged return (`findPayment`).
  - `private claimOrderPayment(tx, { orderId, tenantId, amountMinor, tipMinor, enforceRemaining }): Promise<OrderRow>` — the conditional UPDATE; throws `ConflictException('Iznos premašuje preostali dug ili je narudžba zatvorena')` on zero rows; then, if `row.paidMinor >= row.totalMinor`, a second UPDATE `SET status='closed', closed_at=now WHERE id AND tenant_id AND status <> 'closed' RETURNING` and only when that returns a row: free the table (`tables.id = order.tableId AND tables.tenantId = tenantId`) and `inventory?.consumeForOrder`.
  - `voidPayment(id: string, tenantId: string, input: { employeeId?: string; reason?: string }): Promise<Payment>` (returns `findPayment`).

Core SQL (the decision the implementer must not vary):

```ts
const predicates = [
  eq(schema.orders.id, orderId),
  eq(schema.orders.tenantId, tenantId),
  sql`${schema.orders.status} <> 'closed'`,
];
if (enforceRemaining)
  predicates.push(sql`${schema.orders.paidMinor} + ${amountMinor} <= ${schema.orders.totalMinor}`);
const [row] = await tx
  .update(schema.orders)
  .set({
    paidMinor: sql`${schema.orders.paidMinor} + ${amountMinor}`,
    tipMinor: sql`${schema.orders.tipMinor} + ${tipMinor}`,
    updatedAt: new Date(),
  })
  .where(and(...predicates))
  .returning();
```

Note: with `enforceRemaining: false` the `status <> 'closed'` predicate is ALSO dropped (a late synced payment on a closed order must still be recorded; log `this.logger.warn` when the resulting `paidMinor > totalMinor`).

`voidPayment` order inside one `db.transaction`: (1) read payment by id+tenant, NotFound if absent, return `findPayment` if already `voided`; (2) claim `UPDATE payments SET status='voided', voided_at, updated_at WHERE id AND tenant_id AND status='captured' RETURNING` (zero rows → Conflict); (3) `UPDATE orders SET paid_minor = paid_minor - amt, tip_minor = tip_minor - tip WHERE id AND tenant_id AND status <> 'closed' RETURNING` (zero rows → `ConflictException('Narudžba je zatvorena — storno uplate nije moguć')`, rolls back step 2); (4) if `methodType === 'cash' && cashSessionId` → `createCashMovement({ type: 'refund', amountMinor, paymentId, tenantId, note: 'Storno uplate' }, tx)`; (5) `tx.insert(schema.auditLogs)` `{ tenantId, actorType: 'employee', actorId: employeeId ?? null, action: 'payment.voided', resourceType: 'payment', resourceId: id, locationId, before: { status: 'captured', amountMinor }, after: { status: 'voided' }, metadata: { reason } }`.

- [ ] **Step 1: Write the failing Postgres-tier tests** in `split-payment.postgres.spec.ts` (seed tenant/legalEntity/location as `single-winner-concurrency.postgres.spec.ts` does, plus an order with `totalMinor: 10000`, `orderNumber: 1`, and an open cash session):

```ts
it('two partial payments close the order exactly once', async () => {
  await payments.capturePayment({
    tenantId,
    locationId,
    orderId,
    amountMinor: 6000,
    methodType: 'cash',
    cashSessionId,
  });
  await payments.capturePayment({
    tenantId,
    locationId,
    orderId,
    amountMinor: 4000,
    methodType: 'card',
  });
  const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, orderId));
  expect(o).toMatchObject({ paidMinor: 10000, status: 'closed' });
});
it('rejects overpayment and writes no payment row', async () => {
  await payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 6000 });
  await expect(
    payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 4001 })
  ).rejects.toBeInstanceOf(ConflictException);
  expect(await countPayments(orderId)).toBe(1);
});
it('sync path (enforceRemaining false) records an overpayment instead of losing it', async () => {
  /* 10000 then 500 with enforceRemaining:false → paidMinor 10500, 2 rows */
});
it('voidPayment reverses paid and cash, audits, is idempotent', async () => {
  const p = await payments.capturePayment({
    tenantId,
    locationId,
    orderId,
    amountMinor: 3000,
    methodType: 'cash',
    cashSessionId,
  });
  await payments.voidPayment(p.id, tenantId, { reason: 'Greška' });
  await payments.voidPayment(p.id, tenantId, {});
  /* order.paidMinor 0; payment.status 'voided'; movements: one 'sale' 3000 + one 'refund' 3000; exactly one audit_logs row action 'payment.voided' */
});
it('voidPayment after close rolls back', async () => {
  /* pay 10000 → void → Conflict; payment still 'captured', paidMinor 10000 */
});
it('voidPayment of another tenant is NotFound', async () => {
  /* second tenant id → NotFoundException, row untouched */
});
describe('capture overpayment race', () => {
  beforeAll(() => requireRealConcurrency());
  it('two terminals paying the last 4000 → one wins', async () => {
    await payments.capturePayment({ tenantId, locationId, orderId, amountMinor: 6000 });
    const r = await Promise.allSettled(
      [4000, 4000].map((a) =>
        payments.capturePayment({ tenantId, locationId, orderId, amountMinor: a })
      )
    );
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    /* paidMinor === 10000 */
  });
});
```

Update the existing mock-harness test `evidentira plaćanje i dodaje na paidMinor` to the new call sequence (the claim UPDATE now uses `.returning()` — mock `db.update` to return `[{ ...order, paidMinor: 2000 }]`).

- [ ] **Step 2: Run** (in `apps/cloud-api`, packages built): `npx jest src/modules/payments && npm run test:postgres -- split-payment` → FAIL (`voidPayment is not a function`, overpayment accepted).

- [ ] **Step 3: Implement** as specified above; delete `applyPaidToOrder` (its only caller is `capturePayment`; grep to confirm).

- [ ] **Step 4: Run** `npx jest src/modules/payments src/modules/sync` and `npm run test:postgres -- split-payment` → PASS. Run the race against the local Postgres 16 server (`DATABASE_URL=postgres://postgres:postgres@localhost:5432/<migrated db>`); on PGlite it is refused by design — say so in the report, do not claim it passed.

- [ ] **Step 5: Mutation check** — remove the `paidMinor + amount <= totalMinor` predicate → `rejects overpayment` and the race FAIL; remove `status <> 'closed'` from the void UPDATE → `voidPayment after close rolls back` FAILS; remove `tenantId` from the void claim → cross-tenant test FAILS. Restore.

- [ ] **Step 6: Commit** — `git add apps/cloud-api/src/modules/payments apps/cloud-api/test/postgres/split-payment.postgres.spec.ts`; "Claim the order row for each payment and add pre-close void" + why + trailer.

---

### Task 4: Cloud — `payments.void` permission, route, sync event

**Files:**

- Create: `apps/cloud-api/src/database/migrations/0035_payment_void_permission.sql`
- Modify: `apps/cloud-api/src/database/migrations/meta/_journal.json` (idx 35, `when` 1788300000000, tag `0035_payment_void_permission`)
- Modify: `apps/cloud-api/src/database/seed.ts` (catalog entry after `payments.view`), `seed-role-specs.ts` (cashier perms), `modules/demo-tenant/scenario/demo-menu.ts` (cashier list)
- Modify: `apps/cloud-api/src/modules/payments/payment.controller.ts` (+ `VoidPaymentDto` in `payment.dto.ts`)
- Modify: `apps/cloud-api/src/modules/sync/sync.service.ts` (new case + handler; `enforceRemaining: false` on capture; update the "CASH ONLY" doc comments)
- Test: `apps/cloud-api/test/postgres/route-permission-grants.postgres.spec.ts`, `apps/cloud-api/src/modules/sync/sync.service.spec.ts`, `apps/cloud-api/src/modules/payments/payment.e2e-spec.ts`

**Interfaces:**

- Consumes: Task 3 `voidPayment`, `capturePayment({ enforceRemaining })`.
- Produces: `POST /payments/:id/void` (`@RequirePermission('payments.void')`, body `VoidPaymentDto { reason?: string @MaxLength(200) }`, employee id from `request.user`), sync event `order.payment_voided.offline`.

Migration body (0032 house style, re-runnable):

```sql
-- payments.void (2026-09-29, card + split bill). Voiding a captured payment
-- before the order closes reverses money already counted, so it gets its own
-- key instead of riding on payments.create. Existing tenants receive it here
-- (the seed only runs on demo databases); every role that can already take a
-- payment can correct one it just took. Owner/admin bypass RBAC.
DO $$
BEGIN
  INSERT INTO "permissions" ("key", "module", "description")
  VALUES ('payments.void', 'payments', 'Void a payment before the order closes')
  ON CONFLICT ("key") DO NOTHING;
END $$;
--> statement-breakpoint
DO $$
DECLARE target uuid[];
BEGIN
  target := ARRAY(
    SELECT DISTINCT r."id" FROM "roles" r
    LEFT JOIN "role_permissions" rp ON rp."role_id" = r."id" AND rp."permission_key" = 'payments.create'
    WHERE rp."role_id" IS NOT NULL OR coalesce(r."permissions" ->> 'payments.create', 'false') = 'true');
  INSERT INTO "role_permissions" ("role_id", "permission_key")
    SELECT unnest(target), 'payments.void' ON CONFLICT DO NOTHING;
  UPDATE "roles" SET "permissions" = coalesce("permissions", '{}'::jsonb) || '{"payments.void": true}'::jsonb
    WHERE "id" = ANY (target);
END $$;
```

- [ ] **Step 1: Failing tests** — route-permission-grants: add rows `['cashier', 'payments.void', true]`, `['waiter', 'payments.void', false]`; sync spec: `it('applies order.payment_voided.offline via voidPayment')` (expects `paymentService.voidPayment` called with `(clientPaymentId, tenantId, { employeeId, reason })`, tenant from the resolved id, not the payload) and `it('captures synced payments with enforceRemaining false')`; e2e: `POST /payments/:id/void` without the permission → 403.
- [ ] **Step 2: Run** `npx jest src/modules/sync src/common/guards src/database/migration-integrity.spec.ts && npm run test:postgres -- route-permission-grants migrations` → FAIL.
- [ ] **Step 3: Implement** as above.
- [ ] **Step 4: Run** the same commands → PASS (`require-permission-coverage.spec.ts` and `migration-integrity.spec.ts` included).
- [ ] **Step 5: Mutation** — drop the `@RequirePermission` → coverage spec FAILS; drop the grant block → `cashier payments.void` row FAILS. Restore.
- [ ] **Step 6: Commit** — add the listed files; "Add payments.void permission, route and offline void sync" + trailer.

---

### Task 5: Cloud — payments-by-method report, owner split, cash-session summary

**Files:**

- Modify: `apps/cloud-api/src/modules/analytics/analytics.service.ts` (+ `paymentsByMethod`), `analytics.controller.ts` (`GET payments/by-method`, `analytics.reports.view`)
- Modify: `apps/cloud-api/src/modules/owner/owner.service.ts`, `owner.types.ts` (`DashboardStatsView.cashRevenue`, `.cardRevenue`, major units like `totalRevenue`)
- Modify: `apps/cloud-api/src/modules/payments/payment.service.ts` (+ `getCashSessionSummary`), `payment.controller.ts` (`GET cash-sessions/:id/summary`, `payments.view`, declared before `@Get(':id')`)
- Test: `apps/cloud-api/test/postgres/split-payment.postgres.spec.ts` (extend), `owner.service.spec.ts`

**Interfaces:**

- Produces:
  - `paymentsByMethod(filters: AnalyticsRangeFilters): Promise<Array<{ methodType: string; paymentCount: number; amountMinor: number }>>` — `payments.status = 'captured'`, joined to orders with the same `orderPredicates(filters, false)` as `dailySales`, grouped by `methodType`, ordered by amount desc.
  - HTTP `GET /analytics/payments/by-method?locationId&from&to` → `{ locationId, from, to, rows }`.
  - `getCashSessionSummary(id: string, tenantId: string): Promise<{ expectedCashMinor: number; cashSalesMinor: number; cardSalesMinor: number; cardPaymentCount: number }>` — `expectedCash(id, openingFloat)`; `cashSalesMinor` = sum of `sale` movements; card = captured card payments with `location_id = session.location_id`, `tenant_id`, `captured_at BETWEEN opened_at AND coalesce(closed_at, now())`.
- [ ] **Step 1: Failing tests** — `paymentsByMethod excludes voided and splits cash/card` (6000 cash + 4000 card + voided 1000 card → `[{ methodType: 'cash', paymentCount: 1, amountMinor: 6000 }, { methodType: 'card', paymentCount: 1, amountMinor: 4000 }]`); `cash session summary counts only cash as expected cash, card separately`; `another tenant's session is NotFound`; owner spec `dashboard stats carry cashRevenue and cardRevenue`.
- [ ] **Step 2: Run** `npm run test:postgres -- split-payment && npx jest src/modules/owner` → FAIL.
- [ ] **Step 3: Implement.** Owner: add a `paymentsByMethod` call per location for today inside `computeDashboardStats` and sum into the two fields.
- [ ] **Step 4: Run** → PASS; also `npx jest src/common/guards` (coverage).
- [ ] **Step 5: Mutation** — remove the `captured` predicate → voided row counted, test FAILS. Restore.
- [ ] **Step 6: Commit** — "Report payments by method and card totals per cash session" + trailer.

---

### Task 6: Payment math + fiscal mapping + fiscal sum guard

**Files:**

- Create: `apps/pos-web/src/features/payment/paymentMath.ts`, `paymentMath.test.ts`
- Modify: `apps/site-gateway/src/components/fiscal/fiscal-routes.ts` (sum check before `issue`)
- Test: `apps/site-gateway/src/components/fiscal/fiscalization.test.ts` (route-level case)

**Interfaces:**

- Produces (pos-web):
  - `splitShares(remainingMinor: number, parts: number): number[]` — throws `RangeError` for `parts < 1` or non-integer input.
  - `nextShare(remainingMinor: number, partsLeft: number): number` = `Math.ceil(remainingMinor / partsLeft)`, clamped to `remainingMinor`.
  - `cashBooking(tenderedMinor: number, dueMinor: number): { bookedMinor: number; changeMinor: number }` = `{ min(tendered, due), max(tendered - due, 0) }`.
  - `buildCardReference(input: { last4?: string; authCode?: string }): string` → `'kartica'` + `;last4=` (exactly 4 digits else omitted) + `;auth=` (`[A-Z0-9]{1,12}` uppercased else omitted); ≤150 chars.
  - `toFiscalPayments(payments: Array<{ methodType: string; amountMinor: number }>): IssueFiscalInvoicePayment[]` — group, map `cash→Cash`, `card→Card`, throw on any other method, drop zero groups, order Cash then Card.
- Produces (gateway): 400 `{ error, code: 'PAYMENTS_TOTAL_MISMATCH' }` when `sum(payments.amountMinor) !== totalAmountMinor`.

- [ ] **Step 1: Failing tests**

```ts
it('splitShares sums exactly', () => {
  expect(splitShares(10000, 3)).toEqual([3334, 3333, 3333]);
  expect(splitShares(10001, 4)).toEqual([2501, 2500, 2500, 2500]);
  expect(splitShares(2, 3)).toEqual([1, 1, 0]);
  for (const [r, n] of [
    [9999, 7],
    [1, 1],
    [123457, 10],
  ])
    expect(splitShares(r, n).reduce((a, b) => a + b, 0)).toBe(r);
});
it('nextShare rebalances after a custom payment', () => {
  expect(nextShare(10000, 3)).toBe(3334);
  expect(nextShare(10000 - 5000, 2)).toBe(2500); // guest 1 paid 50,00 instead of 33,34
  expect(nextShare(1, 3)).toBe(1);
});
it('change is never booked', () => {
  expect(cashBooking(5000, 3334)).toEqual({ bookedMinor: 3334, changeMinor: 1666 });
  expect(cashBooking(2000, 3334)).toEqual({ bookedMinor: 2000, changeMinor: 0 });
});
it('maps mixed tenders to one fiscal payments list', () => {
  expect(
    toFiscalPayments([
      { methodType: 'cash', amountMinor: 200000 },
      { methodType: 'card', amountMinor: 150000 },
      { methodType: 'cash', amountMinor: 100 },
    ])
  ).toEqual([
    { paymentType: 'Cash', amountMinor: 200100 },
    { paymentType: 'Card', amountMinor: 150000 },
  ]);
  expect(() => toFiscalPayments([{ methodType: 'voucher', amountMinor: 1 }])).toThrow();
});
it('card reference drops malformed parts', () => {
  expect(buildCardReference({ last4: '1234', authCode: 'ab12cd' })).toBe(
    'kartica;last4=1234;auth=AB12CD'
  );
  expect(buildCardReference({ last4: '12a4' })).toBe('kartica');
});
```

Gateway: `it('rejects payments that do not sum to total')` — POST `/fiscal/invoices` with total 10000, payments Cash 6000 + Card 3000 → 400 `PAYMENTS_TOTAL_MISMATCH`, and `fiscal_documents` row count unchanged.

- [ ] **Step 2: Run** `npx vitest run src/features/payment` (pos-web) and `npx vitest run src/components/fiscal` (gateway) → FAIL.
- [ ] **Step 3: Implement** — the `splitShares` algorithm is fixed: `base = Math.floor(r / n)`, `extra = r % n`, share `i` = `base + (i < extra ? 1 : 0)`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Mutation** — change `Math.ceil` to `Math.floor` in `nextShare` → FAILS; remove the gateway sum check → FAILS. Restore.
- [ ] **Step 6: Commit** — "Add split-bill math, fiscal tender mapping and a fiscal sum guard" + trailer.

---

### Task 7: pos-web PaymentPage — multi-payment UI (2026 UX)

**Files:**

- Modify: `apps/pos-web/src/routes/PaymentPage.tsx` (rewrite body; keep fiscal/print/auto-continue functions)
- Create: `apps/pos-web/src/features/payment/usePaymentSummary.ts`, `PaymentLedger.tsx`, `AddPaymentPanel.tsx`
- Modify: pos-web stylesheet that holds `.payment-page` (grep `payment-card`)
- Test: `apps/pos-web/src/features/payment/AddPaymentPanel.test.tsx`, `PaymentPage.test.tsx` (Vitest + Testing Library, `gatewayClient` mocked)

**Interfaces:**

- Consumes: Task 2 HTTP (`GET/POST /orders/:id/payments`, `POST .../void`), Task 6 helpers, existing `issueFiscalInvoice`, `printReceipt`, `NumericKeypad`, `TouchButton`.
- Produces: `usePaymentSummary(orderId): { summary: PaymentSummary | null; refresh(): Promise<void>; record(input: { methodType: 'cash' | 'card'; amountMinor: number; reference?: string }): Promise<PaymentSummary>; voidPayment(id: string): Promise<PaymentSummary>; error: string | null }` — `record` always sends `id: newIdempotencyKey()` (one key per attempt, reused on retry of the same attempt), `employeeId: user.id`, `currency`.

Behaviour (copy is fixed): header rows „Ukupno“, „Plaćeno“, „Preostalo“; ledger chip label `Gotovina 2.000,00` / `Kartica 1.500,00` via `formatMinor`; buttons „Storniraj“, „Ceo ostatak“, „Podeli na N“, „Drugi iznos“, „Plaćeno na terminalu“, „Naplati gotovinom“; card fields „Poslednje 4 cifre (opciono)“, „Autorizacioni kod (opciono)“; 409 OVERPAYMENT message „Iznos je veći od preostalog duga (preostalo: {formatMinor})“. On a response with `closed: true` run the existing fiscal step with `payments: toFiscalPayments(summary.payments)` and `totalAmountMinor: summary.totalMinor`, then print (tendered/change of the final cash payment, or `tenderedMinor = changeMinor = 0` for card), then the existing auto-continue. Storniraj asks for confirmation (inline two-step button, no `window.confirm`).

- [ ] **Step 1: Failing tests** — `split into 3 suggests 3334 then 3333 then 3333` (mock summary transitions); `card payment sends methodType card and reference`; `cash change shown but only share booked` (tender 5000 for share 3334 → POST amountMinor 3334); `closing payment issues one fiscal receipt with Cash and Card`; `OVERPAYMENT 409 shows remaining and keeps the screen`; `Storniraj disabled once closed`.
- [ ] **Step 2: Run** `npx vitest run src/features/payment src/routes` → FAIL.
- [ ] **Step 3: Implement** — mobile-first grid, 44px+ targets, tabular numerals, `prefers-reduced-motion`-aware transitions, design tokens already in the stylesheet (2026 UX is the standing default).
- [ ] **Step 4: Run** `npx vitest run` and `npm run test:browser` (existing Playwright suite must stay green) → PASS.
- [ ] **Step 5: Commit** — "Rebuild the POS payment screen for split and card payments" + trailer.

---

### Task 8: admin-web and owner-mobile surfaces

**Files:**

- Modify: `apps/admin-web/app/(dashboard)/reports/page.tsx` (`ALL_TABS` + `{ key: 'by-method', label: 'Po načinu plaćanja' }`, table + CSV-less view), `apps/admin-web` `ReportTab` / `AnalyticsReportType` types in `@/types`
- Modify: `apps/owner-mobile/src/api/dashboardApi.ts` (types), `src/screens/DashboardScreen.tsx` („Gotovina · Kartice“ row), `src/api/cashApi.ts` (+ `getCashSessionSummary(id)` → `GET /payments/cash-sessions/:id/summary`), `src/screens/CashSessionDetailScreen.tsx` („Kartice (uporedi sa izveštajem terminala)“), `src/api/routes.contract.test.ts` (register the new route)
- Test: `apps/admin-web` reports test for the tab; `apps/owner-mobile/src/api/cashApi.test.ts`, `routes.contract.test.ts`

**Interfaces:** Consumes Task 5 HTTP shapes exactly.

- [ ] **Step 1: Failing tests** — admin-web: tab renders rows `Gotovina` / `Kartica` with formatted amounts from a mocked response; owner-mobile: `calls GET /payments/cash-sessions/:id/summary`, contract test lists it.
- [ ] **Step 2: Run** `npx vitest run` in each app → FAIL.
- [ ] **Step 3: Implement** (method labels: `cash → Gotovina`, `card → Kartica`, other → raw key).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** — "Show cash vs card totals in reports, dashboard and cash sessions" + trailer.

---

### Task 9: Live verification on the local Docker stack

**Files:**

- Create: `D:/Claude/Ugostiteljski POS/materijali/src/snimanje-split-placanje.cjs` (copy the auth/env/URL preamble of `snimanje-ekrana.cjs`; outside the repo, not committed)

- [ ] **Step 1:** Start Docker Desktop manually if `docker info` fails; then from `repo/`: `docker compose -f infrastructure/docker/docker-compose.yml up -d --build`. Expected: all services healthy (`docker compose ... ps`), cloud-api log shows migration `0035_payment_void_permission` applied, gateway log `Migrated database from version 12 to 13`.
- [ ] **Step 2:** In POS (http://localhost:18081) open a table, add items, go to Naplata: pay part cash with change (tender more than the share), then „Plaćeno na terminalu“ for the rest with last4. Expected: order closes, table frees, fiscal banner with an invoice number; gateway `GET /fiscal/documents` (or the fiscal_documents row) shows `request_payload.payments` = `[Cash, Card]` summing to the total.
- [ ] **Step 3:** New order, „Podeli na N“ = 3 on a total not divisible by 3; pay 3 shares mixing methods; void one share before the last and re-pay it. Expected: suggested shares differ by at most 1 minor unit; cloud `payments` rows: 4 captured + 1 voided; `orders.paid_minor = total_minor`; one `audit_logs` `payment.voided` row.
- [ ] **Step 4:** Try voiding after close via the gateway route (curl with the paired device credential) → 409.
- [ ] **Step 5:** Admin-web Reports → „Po načinu plaćanja“ and owner-mobile dashboard/cash session show the cash/card split matching the two orders.
- [ ] **Step 6:** Screenshots: `node "D:/Claude/Ugostiteljski POS/materijali/src/snimanje-split-placanje.cjs"` → PNGs of the payment screen mid-split, the closed state with fiscal banner, the admin report and the owner card total in `materijali/screenshots/`.
- [ ] **Step 7:** Record the results (what ran, what did not) in the final report; note explicitly whether the Postgres concurrency race ran on the real server or was refused on PGlite. No commit needed unless a fix was required (then commit that fix with the trailer).
