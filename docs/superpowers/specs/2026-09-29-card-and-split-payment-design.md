# Card payment + split bill — design

**Status:** approved by the user 2026-09-29 (feature #2 of the roadmap: modifiers → call waiter → demo mode → **card/split**).
**Plan:** `docs/superpowers/plans/2026-09-29-card-and-split-payment.md`

## 1. Problem

Today the POS can take exactly one payment per order: cash, for the full total
(`apps/pos-web/src/routes/PaymentPage.tsx` posts `amountMinor: totalMinor, methodType: 'cash'`).
The Site Gateway rejects any other method with 400 (`order-routes.ts`, "Offline payment
recording only supports 'cash'"), the fiscal receipt is hard-coded to a single `Cash` tender,
and nothing lets a table pay part by card, part in cash, or split the bill between guests.

## 2. Facts this design builds on (read 2026-09-29, master `ea69c1e`)

| Area          | Fact                                                                                                                                                                                                                                                                                                                                                            |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloud capture | `PaymentService.capturePayment` (payment.service.ts:90-223) already accepts any number of payments per order, idempotent on client `id`, inserts `payments` + `payment_allocations`, writes a `sale` cash movement only when `methodType === 'cash'` AND `cashSessionId` is set.                                                                                |
| Cloud close   | `applyPaidToOrder` (:818) increments `paid_minor` atomically but decides "close" from a value it READ before the UPDATE (`projectedPaidMinor`), has no overpayment guard, and its final `UPDATE orders ... WHERE id = ?` is not tenant-scoped. Close sets table `available` and runs `inventory.consumeForOrder` in the same tx.                                |
| Schema        | `payment_status` enum already has `voided`; `payments.voided_at` exists; `cash_movement_type` has `refund` (subtracted by `expectedCash` via `CASH_OUT_TYPES`). **No cloud column/enum change is needed.**                                                                                                                                                      |
| Gateway       | SQLite `SCHEMA_VERSION = 12` (migrate.ts). `local_payments` has no status/void columns; `local_orders` has no closed marker. `recordPayment` (local-order.service.ts:440) writes row + `order.payment_recorded.offline` outbox in one tx, idempotent on id.                                                                                                     |
| Sync          | `SyncService.applyOrderPaymentRecordedOffline` (sync.service.ts:364) delegates to `capturePayment`, passing `methodType` through; unknown event types are inbox-only.                                                                                                                                                                                           |
| Fiscal        | Gateway `PaymentType = 'Cash' \| 'Card' \| ...`; `FiscalizationService.issue` persists the caller's `payments[]` verbatim; `POST /fiscal/invoices` does NOT check that the payments sum to `totalAmountMinor`.                                                                                                                                                  |
| RBAC          | Fail-closed (`require-permission-coverage.spec.ts`); a new route needs `@RequirePermission`. `payments.void` does not exist yet; catalog keys reach existing tenants only through a migration (0032 house style: register key + grant to roles in both `role_permissions` and `roles.permissions` jsonb). Cashier role holds `payments.create`/`payments.view`. |
| Plans         | `payments` module is in every plan; `/analytics/*` and `/owner/*` carry `@RequireModule('analytics')` (Starter+).                                                                                                                                                                                                                                               |
| Migrations    | Latest cloud migration `0034_explicit_plan_modules` (journal idx 34, `when` 1788200000000) → next is `0035`.                                                                                                                                                                                                                                                    |
| Cash sessions | pos-web never sends `cashSessionId` (grep: zero hits in `apps/pos-web/src`), so POS sales do not create `sale` movements today. Out of scope to fix here; the session summary below therefore finds card sales by time window, not by `cash_session_id`.                                                                                                        |

## 3. Behaviour

### 3.1 POS payment screen (pos-web, 2026 UX)

- Header card: **Ukupno / Plaćeno / Preostalo** (large, tabular numerals). Remaining turns
  green at 0.
- Payment list: one chip-row per captured payment, e.g. „Gotovina 2.000,00 · Kartica 1.500,00“,
  each with **Storniraj** while the order is open. Voided payments disappear from the list
  (they stay in the DB as `voided`).
- Add payment panel:
  - Method segmented control: **Gotovina | Kartica**.
  - Amount mode chips: **Ceo ostatak**, **Podeli na N** (stepper 2-10; shows „Deo 1/3 · 33,34“ and
    suggests the next share after each payment), **Drugi iznos** (NumericKeypad).
  - Cash: keypad for _Primljeno_; shows _Kusur_. The booked amount is
    `min(tendered, share)`; change is never booked as a payment.
  - Card: primary button **Plaćeno na terminalu** (the bank terminal is independent and not
    integrated), optional _poslednje 4 cifre_ and _autorizacioni kod_, stored in `reference`
    as `kartica;last4=1234;auth=AB12CD` (≤150 chars, cloud column limit).
- When the gateway reports `remainingMinor === 0` the order closes: fiscal receipt, print,
  auto-continue — exactly the existing post-payment flow. Until then the table stays occupied
  and the cashier can leave the screen and come back (state is re-read from the gateway).

### 3.2 Split rounding

`splitShares(remainingMinor, n)` returns `n` integers summing exactly to `remainingMinor`;
the first `remainingMinor mod n` shares carry the extra minor unit (10000/3 → 3334, 3333, 3333).
The suggested next share is always `ceil(remaining / partsLeft)`, recomputed after every
payment, so a guest who pays a custom amount re-balances the rest automatically.

### 3.3 Gateway (offline-first)

- Cash-only rule removed; allowed `methodType ∈ {'cash','card'}` (anything else still 400 —
  voucher/transfer are not in scope). Card is legal offline: the terminal talks to the bank,
  not to us; we only record the outcome the cashier confirms.
- `recordPayment` rejects with `OVERPAYMENT` (HTTP 409) when `amountMinor > remainingMinor`,
  and with `ORDER_CLOSED` (409) when the local order is already fully paid. The check runs
  inside the same SQLite transaction as the insert (better-sqlite3 transactions are
  serialized, so this is the claim).
- An idempotent replay of an existing payment id returns the existing row BEFORE any guard, so
  a retried POST after the order closed is still a 201 with the same payment.
- When captured sum reaches the total, `local_orders.closed_at` is set in that same tx.
- Void: `POST /orders/:id/payments/:paymentId/void` — only while `closed_at IS NULL`; marks
  `status='voided'`, `voided_at`, writes `order.payment_voided.offline` to the outbox in the same
  tx. Voiding an already-voided payment is an idempotent 200.
- `GET /orders/:id/payments` → `{ totalMinor, paidMinor, remainingMinor, closed, payments[] }`.
- SQLite v13: `local_payments.status TEXT NOT NULL DEFAULT 'captured'`, `local_payments.voided_at
TEXT`, `local_payments.void_reason TEXT`, `local_orders.closed_at TEXT`.
- Order total on the gateway = `SUM(local_order_items.line_total_minor)`, the same figure
  `toOrderResponse` already returns to the POS.

### 3.4 Fiscal

ONE fiscal receipt at close with every tender: payments are grouped by method and mapped
`cash → Cash`, `card → Card`; zero groups are omitted. `POST /fiscal/invoices` now rejects
(400 `PAYMENTS_TOTAL_MISMATCH`) a request whose payments do not sum to `totalAmountMinor`, so a
wrong split can never reach the tax authority.

> **Legal note — must be confirmed by the user's accountant before go-live:** one fiscal
> receipt carrying mixed tenders (Gotovina + Platna kartica) for the whole table is assumed to
> be acceptable under the Serbian e-fiscalization rules (the PFR request supports multiple
> `payment` entries). Per-guest fiscal receipts (one receipt per share) are NOT built here and
> would be a later phase.

### 3.5 Cloud

- **Overpayment claim-guard.** Inside the `capturePayment` tx the order row is claimed with one
  conditional UPDATE:
  `paid_minor = paid_minor + :amt WHERE id AND tenant_id AND status <> 'closed' AND paid_minor + :amt <= total_minor RETURNING *`.
  Zero rows → `ConflictException('Iznos premašuje preostali dug ili je narudžba zatvorena')`,
  the tx rolls back (no payment row). Close is decided from the RETURNED row, and the close
  UPDATE is itself conditional on `status <> 'closed'` so `consumeForOrder` runs once.
- **Sync path does not enforce the guard** (`enforceRemaining: false`): the money already
  changed hands at the till while offline; rejecting it would make the outbox retry forever
  and the cloud would lose a real payment. An overpaid synced order is logged with a warning.
- **Void before close:** `voidPayment(id, tenantId, { employeeId, reason })` in one tx:
  claim `payments.status captured → voided` (conditional UPDATE), reverse `paid_minor`/`tip_minor`
  with a conditional UPDATE on `status <> 'closed'` (zero rows → 409, tx rolls back), write a
  `refund` cash movement when the payment was cash with a `cash_session_id`, and insert an
  `audit_logs` row (`payment.voided`) inside the tx. Already-voided → returns the row
  (idempotent, needed for redelivered sync events). Route `POST /payments/:id/void`,
  `@RequirePermission('payments.void')`. Sync event `order.payment_voided.offline` → same method.
- **Permission** `payments.void` via migration `0035_payment_void_permission.sql`, granted to
  every role that already holds `payments.create`; also in `seed.ts`, `seed-role-specs.ts`
  (cashier) and `demo-menu.ts`.
- **Reports:** `GET /analytics/payments/by-method` (captured only; rows
  `{ methodType, paymentCount, amountMinor }`) → admin-web Reports tab „Po načinu plaćanja“.
  Owner dashboard `stats.cashRevenue` / `stats.cardRevenue` for today → owner-mobile
  DashboardScreen „Gotovina · Kartice“ row.
- **Cash session summary:** `GET /payments/cash-sessions/:id/summary` →
  `{ expectedCashMinor, cashSalesMinor, cardSalesMinor, cardPaymentCount }`; expected cash is the
  existing movement-based figure (cash only); card total = captured card payments at the
  session's location with `captured_at` in `[opened_at, closed_at ?? now]`. owner-mobile
  CashSessionDetailScreen shows it as „Kartice (uporedi sa izveštajem terminala)“.

## 4. Out of scope

Per-item split, integrated card terminal, tips, refunds after close, per-guest fiscal receipts,
linking POS cash payments to a cash session (pre-existing gap, §2).

## 5. Risks

- **Gateway vs cloud total drift.** The gateway guard uses the item sum; the cloud guard uses
  `orders.total_minor`. If cloud totals ever differ (a cloud-direct discount), a cloud-direct
  capture can be refused while the gateway allowed it. The sync path is exempt (§3.5), so no
  money is lost; the Docker run must confirm the two totals agree for a normal order.
- **Event order.** A void is always written to the outbox before the payment that later closes
  the order, and the outbox delivers FIFO, so the cloud applies the void while the order is
  still open.

## 6. Verification

Unit/tier tests: split sums and next share, change never booked, overpayment (gateway + cloud,
including a real-Postgres concurrent race), void before/after close, idempotent replay after
close, fiscal mapping and sum mismatch, RBAC coverage + grant migration. **All live verification
only on the local Docker stack** (user rule): pay an order part cash + part card, pay another
split into 3, confirm one fiscal receipt with both tenders, screenshots via the
`materijali/src/snimanje-ekrana.cjs` pattern.
