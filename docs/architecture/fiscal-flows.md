# Fiscal flows: refund, copy, advance, cloud mirror

Status: describes the code on branch `fiscal-docs` (cut from `fiscal-followup`, 2026-12-08). Design
intent is in `docs/superpowers/specs/2026-12-08-fiscal-mirror-and-refund-flows-design.md`; where
this file and the spec differ, this file follows the code. Not verified against a real PFR or a
real gateway talking to a real cloud-api (see "Not verified" in
`docs/runbooks/fiscal-flows-deploy.md`).

Ownership does not change: the Site Gateway issues and keeps the legal fiscal document; the cloud
keeps a read-only mirror for reporting (`docs/architecture/local-cloud-ownership.md`).

## 1. Gateway routes

All routes are in `apps/site-gateway/src/components/fiscal/fiscal-routes.ts`, behind device auth
and scoped to the device's tenant and location. Bodies of error responses are
`{ error: <Serbian text>, code: <stable code> }`.

| Route                                 | Purpose                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------ |
| `GET /fiscal/invoices?orderId=<id>`   | Documents of one order, oldest first. Includes Advance documents stored for that order.    |
| `GET /fiscal/invoices?limit=<1..100>` | Recent documents of the location, newest first, default 50. `limit` outside 1..100 is 400. |
| `GET /fiscal/invoices/:id`            | One document. Other tenant or unknown id: 404.                                             |
| `POST /fiscal/invoices/:id/refund`    | Full storno built from the stored original. Empty body.                                    |
| `POST /fiscal/invoices/:id/copy`      | Copy (kopija) of a Normal Sale or Refund. Empty body.                                      |
| `POST /fiscal/invoices`               | Issue a sale or an Advance (`invoiceType: 'Advance'`).                                     |

List entries (both list forms) are the snake_case `fiscal_documents` row without image, QR and
request payload: `id, order_id, invoice_type, transaction_type, status, invoice_number,
sdc_date_time, total_amount_minor, referent_document_number, last_error, created_at,
completed_at`, plus `payments` and `refundedBy` (id of a succeeded Refund that references the
document, else `null`). The list reads need no employee assertion (accepted decision: device
authenticated read with no sensitive payload).

### Refund and copy

Responses:

- `201 { document }` succeeded.
- `202 { document }` pending or retrying; the worker finishes it. A refund tapped again while the
  first is pending returns `202` with the same pending document.
- `404` unknown id, other tenant, other location (never 403).
- `409 { error, code }` not eligible. Refund codes: `NOT_FISCALIZED`, `NOT_REFUNDABLE`,
  `ALREADY_REFUNDED` (also carries `refundedBy`), `REFUND_FAILED` (see below), `REFUND_CONFLICT`.
  Copy codes: `NOT_FISCALIZED`, `COPY_NOT_ALLOWED`. Both: `FISCAL_PROFILE_NOT_CONFIGURED`,
  `REQUEST_UNAVAILABLE`.
- `422 { error, code: 'REFUND_FAILED' | 'COPY_FAILED', document }` the new document failed
  terminally. A failed storno does not hold the slot: the next `/refund` issues a new one.
- `500 { error }` unexpected failure.
- `403` employee assertion problems, see section 2.

Rules: refund works on a succeeded Normal Sale and on a succeeded Advance Sale (the storno keeps
`invoice_type = 'Advance'`); the guard against a second storno is the unique insert, not a
read-then-write. Copy works only on a succeeded `Normal` original; an identical succeeded Copy
within 30 s is reused, a pending or retrying identical Copy is a duplicate at any age, a
terminally failed Copy does not block a new one. Storno and copy are built from the stored
original request, so the till cannot send mismatching items, tender or referent. The recorded
`cashier` is the asserted employee id (no display name is available in the assertion).

### Advance

`POST /fiscal/invoices` with `invoiceType: 'Advance'`, `transactionType: 'Sale'`. The gateway
stores the order as `advance:<orderId you sent>` (`order_key`), so a later Normal Sale for the
real order does not collide. Send a fresh uuid per advance; the same `orderId` again is treated
as a retry and returns the first advance document. The generic route refuses what has its own
route: `transactionType: 'Refund'` is 409 `USE_REFUND_ROUTE`, `invoiceType: 'Copy'` is 409
`USE_COPY_ROUTE`, and a non-Advance `orderId` starting with `advance:` is 400
`ORDER_ID_RESERVED`. Totals that do not add up: 400 `PAYMENTS_TOTAL_MISMATCH` /
`ITEMS_TOTAL_MISMATCH`. Advance is not employee-assertion gated at the gateway; the till hides it
without `pos.fiscal.advance`.

### Tender on the document (gateway schema v25)

`fiscal_documents.payments` (nullable JSON text) holds `[{ paymentType, amountMinor }]` and is
returned as a list in both list reads and in both outbox events. A storno and a copy inherit the
original's tender. Rows created before v25 stay `NULL`, which means "unknown" everywhere; it is
never guessed as cash. The gateway migrates v24 to v25 at boot (`SCHEMA_VERSION = 25` in
`apps/site-gateway/src/database/migrate.ts`; v23 added the refund slot columns, v24 the
`idx_fiscal_documents_scope_created` index).

## 2. Employee assertion and permission keys

The device is not the employee. Refund and copy require the header `X-Employee-Assertion`
(cloud-signed, 12 h lifetime, the same mechanism as voids). Checked by
`requireEmployeePermission` in `apps/site-gateway/src/core/employee-assertion.ts`:

- header missing: `403 EMPLOYEE_REQUIRED`
- invalid or expired: `403 EMPLOYEE_ASSERTION_INVALID`
- valid but the key is not in it: `403 PERMISSION_DENIED`

The cloud only puts a key into an assertion if it is listed in `GATEWAY_ENFORCED_PERMISSIONS`
(`apps/cloud-api/src/modules/auth/employee-assertion.service.ts`), which now holds
`pos.payments.refund` and `pos.fiscal.copy` next to the older void keys.

| Key                           | Gates                                                             | Held by default                                                                                                                                                         |
| ----------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pos.payments.refund`         | Storno (gateway checks the assertion)                             | Owner and admin only (they bypass RBAC). No seeded role has it.                                                                                                         |
| `pos.payments.refund.approve` | Supervisor approval of a storno (cloud checks the PIN, section 6) | Migration 0054 grants it to every role holding `settings.manage`; owner and admin bypass RBAC.                                                                          |
| `pos.fiscal.copy`             | Copy (gateway checks the assertion)                               | Migration 0052 grants it to every role that already holds `payments.create`, in both `role_permissions` and the `roles.permissions` blob. The demo cashier role has it. |
| `pos.fiscal.advance`          | Advance (till hides the button; gateway does not check)           | Nobody by default; owner and admin bypass RBAC.                                                                                                                         |

Migration 0052 adds the catalog rows for `pos.fiscal.copy` and `pos.fiscal.advance`;
`pos.payments.refund` was already in the catalog. See the runbook for granting keys to a role.

## 3. Cloud mirror

Migration 0051 creates `fiscal_documents`, one row per gateway document, unique on
`(tenant_id, gateway_document_id)`. Columns: ids (`order_id` without FK on purpose, `order_key`,
`employee_id`), `invoice_type`, `transaction_type`, `status` (`succeeded` | `failed_terminal`),
`total_amount_minor`, `invoice_number`, `referent_document_number`, `sdc_date_time`,
`verification_url`, `tax_items`, `payments` (jsonb), `cashier`, `issued_at`, `received_at`,
`last_error`. CHECKs enforce the enums, a non-negative total and "succeeded has an invoice
number". The invoice image, QR code and signature are not mirrored.

Events (gateway outbox, snake_case, ingested by `SyncService` into `FiscalMirrorService`):

- `fiscal.document.created`: the whole `fiscal_documents` row (real `order_id`, `order_key`,
  `employee_id`, `payments`, plus image and request payload which the mirror ignores).
- `fiscal.document.failed`: `id, tenant_id, location_id, order_id, invoice_type,
transaction_type, total_amount_minor, referent_document_number, last_error` and `payments`. No
  `status` field; the mirror sets `failed_terminal` from the event type.
- `employee_assertion` (a signed bearer token) is stripped from the audit copy and never stored
  in the mirror (`withoutBearer` in `sync.service.ts`; the audit copy also drops
  `invoice_image_base64`, `qr_code_base64`, `request_payload`).
- `location_id`, `order_id`, `employee_id` must be uuids when present, else the event is refused
  as malformed (400).

Ingest rules: insert with `ON CONFLICT DO NOTHING`; a `failed_terminal` row can be upgraded to
`succeeded` by a conditional UPDATE; a succeeded row is never downgraded and its invoice number
never changes. A foreign tenant is 403, a location of another tenant is an audited 422. `payments`
is stored only when every line has a known payment type (`Cash, Card, WireTransfer, Check,
Voucher, Other`) and an integer `amountMinor`; otherwise it is stored as null (unknown). An event
without a `payments` field falls back to the request payload (older gateways).

### Analytics endpoints

Both under `@RequireModule('analytics')` and `analytics.reports.view`; the tenant always comes
from the authenticated request and a location of another tenant is 404.

- `GET /analytics/fiscal/documents?locationId=&from=&to=&type=&transactionType=&status=&cursor=&limit=`
  returns `{ rows, nextCursor }`, newest first; `limit` 1..200; cursor is `issuedAt|id` encoded.
- `GET /analytics/fiscal/summary?locationId=&from=&to=` (YYYY-MM-DD, both required, at most 92
  inclusive days) returns `{ locationId, from, to, rows, tax, refundTotalMinor, failedCount }`:
  per-day counts and totals by invoice type, transaction type and status; tax per label.

## 4. Cash payout of a storno (migration 0053)

The fiscal storno and the money leaving the drawer are two separate steps. The payout is a
`refund` cash movement: `POST /payments/cash-sessions/:id/movements` with an optional
`idempotencyKey` (max 100 chars, unique per tenant). Migration 0053 adds `cash_movements.tenant_id`
and `idempotency_key` (both NULL for every existing and every keyless row), a CHECK that the two
are set together, and a unique index on `(tenant_id, idempotency_key)`. The insert is the claim
(`ON CONFLICT DO NOTHING`); a repeat returns the original movement and writes nothing, even if the
shift has changed since. Same key with another type or amount is `409 IDEMPOTENCY_KEY_REUSED`.

The till sends `fiscal-refund-cashout:<refundDocumentId>`. It offers the payout from the stored
document total, never a client-computed amount, and only by tender: cash-only pays out; card,
other or mixed documents get no POST ("Povraćaj novca se radi van kase") and the cash part of a
mixed document is not paid out; an unknown tender (document older than v25) needs an explicit
confirm naming the amount.

## 5. Till screens (pos-web)

Route `/fiscal`, "Nedavni računi", opened from the tables screen; shown when the cashier holds
any of the three keys. Source: `apps/pos-web/src/features/fiscal/` and
`apps/pos-web/src/routes/RecentReceiptsPage.tsx`.

- Rows: kind (Račun, Storno, Kopija, Avans, Storno avansa), number, time, amount, "storniran".
  Buttons Kopija, Storno, "Novi avans" appear per key; without the right key the button is
  hidden, a document that cannot be refunded shows the reason ("Račun je već storniran.",
  "Račun još nije fiskalizovan — storno nije moguć.").
- Dialogs: Storno ("Stornirat ćete fiskalni račun ... Ova radnja se ne može poništiti."), Kopija,
  Avans (amount, Gotovina/Kartica, then confirm). Single-flight: after the first tap the button is
  locked. After an unknown outcome the key and amount of an advance are kept, so a retry re-sends
  the same advance instead of creating a second one.
- Empty list: "Nema nedavnih fiskalnih računa."; gateway unreachable: "Ne znamo stanje računa,
  jer veza sa fiskalnim servisom nije uspela." with a retry.

### Outcomes, in plain words (what a cashier sees)

| Situation                                       | Message (Serbian, shortened)                                                                                                       | What to do                                                       |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Done                                            | "Storno račun izdat." / "Kopija izdata." / "Avansni račun izdat."                                                                  | Nothing. For a cash storno, press "Isplati gotovinu iz kase".    |
| Will be issued later (gateway answered 202)     | "Storno će biti izdat naknadno. Ne storniraj ponovo."                                                                              | Wait. Do not tap again.                                          |
| Not issued (gateway refused or failed for good) | "Nije izdato: <reason>" / "Storno nije izdat. Obavestite supervizora."                                                             | The document does not exist. Call the supervisor.                |
| Unknown (no answer, timeout, server error)      | "Ne znamo da li je storno izdat, jer veza sa fiskalnim servisom nije uspela. Proverite listu računa pre nego što pokušate ponovo." | Open the list and look. If the document is there, it was issued. |

Errors of a refund, copy or advance call without a coded gateway answer are always "unknown".
Coded gateway refusals (409, 422, 403) are always "not issued".

## 6. Supervisor approval of a storno

Design: `docs/superpowers/specs/2026-12-08-storno-supervisor-pin-design.md` (section 6 holds the
owner's decisions, which override its recommendations).

- A storno of a document whose total EXCEEDS the location's threshold needs a supervisor. Default
  threshold 0, so until the owner sets one every storno needs it. A total equal to the threshold
  does not. Stored on the gateway's fiscal profile (`storno_approval_threshold_minor`, schema v26),
  set with `POST /fiscal/profiles { stornoApprovalThresholdMinor }` (omitted on an update keeps
  the stored value), read by the till from `GET /fiscal/profiles` (`stornoApprovalThresholdMinor`,
  absent on an older gateway). No admin-web field yet.
- Supervisor = a PIN whose employee holds `pos.payments.refund.approve` (migration 0054 grants it
  to every role holding `settings.manage`; owner and admin bypass RBAC). A supervisor MAY approve
  their own storno.
- Flow: the till sends the PIN to `POST /auth/approval-assertion { pin, documentId }` (cloud, as the
  logged-in cashier on a paired POS till; needs `pos.payments.refund`). No session is opened. The
  PIN spends the same per-terminal failure budget as PIN login and the kitchen manager PIN, and only
  a PIN that matches AND holds the permission counts as a success. The answer is a token signed
  with the employee-assertion key under its own prefix (`pos.approval_assertion.v1`), valid two
  minutes, bound to the stornoed document and the cashier. The till sends it as
  `X-Approval-Assertion` on the refund route only and clears it after the call.
- Gateway: after the cashier's assertion and before anything is issued it verifies the token
  (signature, tenant, document, requester equals the asserted employee, expiry) and claims its
  nonce (single use, in memory). Missing: `403 APPROVAL_REQUIRED`; any other failure:
  `403 APPROVAL_INVALID`. A document outside the device's scope is still 404, and a location with
  no fiscal profile still answers `FISCAL_PROFILE_NOT_CONFIGURED`.
- Recorded: `fiscal_documents.approved_by_employee_id` and `approval_assertion` on the gateway
  (the raw token is stripped from the cloud's audit copy), `fiscal_documents.approved_by_employee_id`
  in the cloud mirror (only after the cloud verified the token again; otherwise the document is
  mirrored without an approver), and cloud audit rows `fiscal.refund.approval.issued` /
  `fiscal.refund.approval.refused` (never the PIN).
- Offline: no cloud, no approval, no storno above the threshold. The till says so and offers no bypass.
- Not covered: payment and item voids, copy and advance.

## 7. What is not here

Voids and the admin-web setting for the threshold. The other limits are in the runbook.
