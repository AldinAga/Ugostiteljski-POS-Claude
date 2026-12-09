# Fiscal mirror and till flows (Refund, Copy, Advance) — Design

**Status:** design for owner approval. No product code. Owner decision 2026-11-23: all four
are in scope — (A) cloud-api mirror of gateway fiscal documents, (B) Refund, (C) Copy,
(D) Advance, on the till. Builds on `2026-08-17-fiscalization-design.md`; that spec's
"Grounding" section is the only source for PFR/ESIR rules used here. Anything beyond it is an
open question (section 5), not an assumption.

Local-first ownership is unchanged: the gateway issues, cloud-api only _sees_ the result.

## 1. Current state (verified in code)

**Gateway emits.** `FiscalizationService.enqueueOutboxEvent`
(`apps/site-gateway/src/components/fiscal/fiscalization.service.ts` ~L499) inserts into
`outbox` with `aggregate_type='fiscal_document'`, `aggregate_id=<doc id>`,
`event_type='fiscal.document.created'`, payload = `JSON.stringify` of the whole
`fiscal_documents` row (snake_case columns: `id, tenant_id, location_id, order_id,
invoice_type, transaction_type, total_amount_minor, invoice_number, verification_url,
qr_code_base64, signature, tax_items (JSON string), invoice_image_base64, sdc_date_time,
referent_document_number, status, attempt_count, last_error, request_payload, created_at,
completed_at`). It is enqueued **only on success** (`attemptById`, after `succeed()`); a
`failed_terminal` document emits nothing. The payload carries the legally-printable image
(`invoice_image_base64`) and the full request (`request_payload`: items, payments, cashier,
`referentDocumentDT`) — large and sensitive.

**Gateway rules that constrain B/C/D.**

- `fiscal_documents` (`database/schema.sql` L238-277) has a partial unique index
  `idx_fiscal_documents_original_unique ON (tenant_id, location_id, order_id,
transaction_type) WHERE invoice_type != 'Copy'`. `issue()` returns the existing row for a
  repeat (`isOncePerOrder` in Platform Kit `fiscal-rs/src/rules.ts` = `invoiceType !== 'Copy'`).
  Consequences: **(1)** a second Refund for the same order silently returns the first one;
  partial refunds in two steps are therefore impossible today. **(2)** an `Advance` (a `Sale`)
  and the final `Normal` Sale for the same `order_id` collide — the second call would get the
  Advance back as if it were the final invoice. This is a latent fake-success, not a design
  choice; D must not reuse the real order id for the advance (see D).
- `POST /fiscal/invoices` (`fiscal-routes.ts` L36-157) already accepts `transactionType`,
  `invoiceType`, `referentDocumentNumber`, `referentDocumentDT`; `checkInvoiceInput`
  (`@platform/fiscal-rs`) requires the referent for Refund/Copy and checks payments/items sum
  to total. Status 201 = succeeded, 202 = pending/retryable.
- There is **no list/lookup route**: only `GET /fiscal/invoices/:id` (tenant-checked, 404 on
  cross-tenant) and profiles. The till cannot today find "the invoice for order X".
- `advancePayment` appears in the 2026-08-17 request-body grounding but is **not** in the
  route schema, `@platform/fiscal-rs` types, or `IssueInput`. The final-invoice-after-advance
  deduction is unimplemented (open question Q5).

**cloud-api inbox today.** `SyncService.ingestEvent` (`apps/cloud-api/src/modules/sync/
sync.service.ts`): tenant comes from the authenticated device (never the body), body tenant
mismatch → 403; `applyEvent` dispatches by `eventType` for `order.*.offline` only, then
`insertInboxRow` into `sync_inbox_events` (unique `(tenant_id, event_id)` = dedup boundary).
`fiscal.document.created` falls through `default:` — **recorded in `sync_inbox_events` as
audit only, no business effect** (comment in `sync.dto.ts` L81 and `sync.service.ts` L249).
Effects run before the inbox insert and on every delivery incl. replays, so handlers must be
idempotent on a durable id. `PAYLOAD_ID_RULES` in `sync.dto.ts` validates uuid fields per
event type (400 → gateway dead-letters). The device's bound location is passed as
`deviceLocationId`; `order.created.offline` refuses a location mismatch with
`refuseEvent(... 'SYNC_EVENT_LOCATION_MISMATCH' ...)` — the template to copy.
So the 'print_jobs' analogue is: gateway-owned row + outbox event, cloud side is a mirror.
Note the inbox already holds every succeeded document's full payload as jsonb — A is a
proper read model on top, not new transport.

**pos-web today.** `services/fiscal.ts`: `issueFiscalInvoice` (POST above),
`getFiscalComplianceMode`. `routes/PaymentPage.tsx` `attemptFiscalIssuance` (L147-196) issues
a Normal Sale after capture with items built from the bill and `config.fiscal.defaultTaxLabel`,
maps the result through `services/fiscalComplianceUi.ts`: `resolveFiscalUiOutcome(mode, doc)`
→ `success | retry-later | not-issued | blocked`, and `resolveFiscalUiOutcomeForError(mode)` →
`unknown` (optional/disabled) or `blocked` (required). Failure never blocks the payment; in
`required` mode the screen stays up (`fiscalBlocked`) with a retry (`handleRetryFiscal`). No
refund, copy or advance UI exists. Permission `pos.payments.refund` is already seeded
(`cloud-api/src/database/seed.ts` L98, `permission.service.ts` L55); pos-web reads
`user?.permissions` (see `utils/itemVoidPermission.ts` for the pattern).

## 2. Part A — cloud mirror (read model)

### Table `fiscal_documents` (cloud-api, Drizzle in `database/schema/index.ts`)

One row per gateway document. Money in `*_minor` integers. No raw image in the hot table.

| column                     | type                              | notes                                                                               |
| -------------------------- | --------------------------------- | ----------------------------------------------------------------------------------- |
| `id`                       | uuid pk default random            | cloud id                                                                            |
| `tenant_id`                | uuid not null → tenants (cascade) | from authenticated device, never payload                                            |
| `location_id`              | uuid not null → locations         | from payload, **must equal device's bound location**                                |
| `gateway_document_id`      | varchar(64) not null              | gateway `fiscal_documents.id` (= PFR RequestId, 32 hex)                             |
| `order_id`                 | uuid null                         | **no FK**: offline orders may sync after the document (ordering), reports left-join |
| `invoice_type`             | varchar(16) not null              | Normal/Copy/Advance/Training/Proforma, CHECK in list                                |
| `transaction_type`         | varchar(8) not null               | Sale/Refund, CHECK                                                                  |
| `status`                   | varchar(20) not null              | v1 always `succeeded` (see failure events below)                                    |
| `total_amount_minor`       | integer not null, CHECK >= 0      |                                                                                     |
| `invoice_number`           | varchar(100)                      | canonical PFR number; not null when `succeeded` (CHECK)                             |
| `referent_document_number` | varchar(100)                      | Copy/Refund → original `invoice_number`                                             |
| `sdc_date_time`            | timestamptz                       | PFR time; also the `referentDocumentDT` source                                      |
| `verification_url`         | text                              |                                                                                     |
| `tax_items`                | jsonb                             | `[{label, categoryName, rate, amount}]` as gateway sends                            |
| `payments`                 | jsonb                             | from `request_payload.payments` (types + minor amounts) for tender reports          |
| `cashier`                  | varchar(100)                      | from `request_payload.cashier`                                                      |
| `issued_at`                | timestamptz not null              | gateway `completed_at` (fallback `created_at`)                                      |
| `received_at`              | timestamptz default now           |                                                                                     |
| `last_error`               | text                              | for failure mirror                                                                  |

Deliberately **not mirrored**: `invoice_image_base64`, `qr_code_base64`, `signature`, items
list. They are bulky; the legal copy of record is the PFR/gateway. The full payload already
sits in `sync_inbox_events.payload`. A re-print always goes through the gateway (C).

Indexes: `UNIQUE (tenant_id, gateway_document_id)` (idempotency key — the ingest handler uses
`INSERT ... ON CONFLICT DO NOTHING`; a replay is therefore a no-op, and the inbox's own
`(tenant_id, event_id)` stays the transport dedup); `(tenant_id, location_id, issued_at DESC)`
(report listing); `(tenant_id, invoice_number)` (lookup, partial `WHERE invoice_number IS NOT
NULL`); `(tenant_id, order_id)` partial `WHERE order_id IS NOT NULL`.

### Migration (hand-written, no `drizzle-kit generate`)

`apps/cloud-api/src/database/migrations/00NN_fiscal_documents_mirror.sql`. **Number:** the
journal on `origin/master` ends at `0049_gateway_claim_code`; the main checkout's uncommitted
`0050_delivery_venue_unique` claims 0050, so the implementer takes the next free number at
branch time and re-checks the journal (a number clash fails silently). Style per
`0017_kds_sla_alert_marker.sql`: opening `--` comment explaining why; `CREATE TABLE IF NOT
EXISTS`, `CREATE UNIQUE INDEX IF NOT EXISTS`, CHECK constraints added in the create (new
table, so no widening trap); `--> statement-breakpoint` separators; append `{idx, version:'7',
when (> last), tag, breakpoints:true}` to `meta/_journal.json`. `migration-integrity.spec.ts`
and the `check-migration-journal` hook gate this.

### Ingestion path

Extend `SyncService.applyEvent` with `case 'fiscal.document.created'` →
`applyFiscalDocumentCreated(tenantId, deviceId, dto, deviceLocationId)` in a new
`FiscalMirrorService` (own module under `modules/fiscal/`, injected into `SyncService`).

- Add a `PAYLOAD_ID_RULES` entry: `locationId` → payload field `location_id` is snake_case, so
  the handler validates its own shape (extend `findMalformedPayloadId` rules only for uuid
  fields: `location_id` required, `order_id` optional). Malformed → 400 (dead-letter), same as
  other events. Gateway rows with `tenant_id=''` / non-uuid ids (the gateway default) are
  **refused loudly with a recorded rejected event**, never inserted with a guessed tenant.
- Tenant = authenticated device tenant (parameter), ignore `payload.tenant_id` except as a
  mismatch check → `SYNC_EVENT_TENANT_MISMATCH`. Location: if `deviceLocationId` set and
  differs from `payload.location_id` → `refuseEvent(... 'SYNC_EVENT_LOCATION_MISMATCH' ...)`.
- Idempotent upsert as above. If the existing row's `invoice_number` differs from the
  incoming one (same gateway id, different content) → record rejected, never overwrite
  (a fiscal number must not change).
- Backfill: the inbox already holds past `fiscal.document.created` rows. A one-shot
  `INSERT ... SELECT` in the migration is **not** recommended (jsonb parsing of unvalidated
  history in SQL); instead a guarded admin script/endpoint replays inbox rows through the same
  handler (Task A4, optional, Q8).
- **Failure visibility** (gap): terminal failures are invisible to cloud. Add gateway emit
  `fiscal.document.failed` from `fail()` when `decision.terminal` (payload: id, ids, types,
  total, `last_error`); mirror stores `status='failed_terminal'`. Without it the owner's
  report says "all fiscalized" while the till shows "not issued". Recommended in v1 (Q7).

### Read endpoints

Only what a report needs; module `analytics`, permission `analytics.reports.view` (existing
pattern in `analytics.controller.ts`; owner-mobile/admin-web consume):

- `GET /analytics/fiscal/documents?locationId&from&to&type&status&cursor` — paged list, always
  `WHERE tenant_id = :authTenant`; `locationId` from the client is a **filter**, validated to
  belong to the tenant, not authorization.
- `GET /analytics/fiscal/summary?locationId&from&to` — per day: counts and sums by
  `invoice_type × transaction_type`, `tax_items` totals by label, refund total, failed count.
  No write endpoints. UI screens in admin-web are out of scope for this spec (separate task
  after the endpoints, Task A5 optional).

### Tests (per CLAUDE.md)

- Jest unit (`fiscal-mirror.service.spec.ts`) with the repo's fake-DB style: accepted,
  replay → no second row, tenant mismatch 403, location mismatch refused, malformed ids 400,
  `invoice_number` change refused. Per CLAUDE.md "testing traps": delete the tenant predicate
  / the conflict clause and confirm the spec fails (run `test-vacuity-auditor`).
- `test/postgres/fiscal-mirror.postgres.spec.ts` (real PG tier, PGlite fallback): migration
  applies and re-applies (IF NOT EXISTS), unique index rejects duplicate `(tenant,
gateway_document_id)`, CHECKs reject `invoice_number NULL` when succeeded and bad enums,
  two tenants with the same `gateway_document_id` coexist, list query never returns another
  tenant's rows. Say plainly in the report if only PGlite ran.
- e2e (`*.e2e-spec.ts`, in-memory doubles): endpoints enforce `RequirePermission` and module.
- `tenant-isolation-reviewer` agent over the diff; `check-tenant-scoping` hook must stay quiet.
- Gateway: test that `fail()` terminal emits exactly one `fiscal.document.failed`.

## 3. Parts B / C / D — till flows

### Shared design: gateway builds from the stored original

The till does not rebuild items/amounts for B and C. Two new gateway routes, device-authed and
tenant/location-scoped like the others (404 cross-tenant, never 403):

- `GET /fiscal/invoices?orderId=<id>` → documents for the order (`invoice_number`, type,
  status, `sdc_date_time`, total, `referent_document_number`, `refundedBy` (id of a succeeded
  Refund referencing it, or null)). Answers "what is the original?" without the till knowing
  numbers.
- `POST /fiscal/invoices/:id/refund` and `POST /fiscal/invoices/:id/copy`: the gateway loads
  document `:id`, requires `status='succeeded'`, `invoice_type='Normal'`,
  `transaction_type='Sale'` (refund) / any succeeded Sale-or-Refund (copy), reads items and
  payments from `request_payload`, and calls the existing `issue()` with
  `referentDocumentNumber = invoice_number` and `referentDocumentDT = sdc_date_time` taken
  from the original. This removes the till-side lookup and the sum-mismatch class of error,
  and makes "refund something that was never fiscalized" unrepresentable. Response contract is
  the existing `{ document }` with 201/202; so `resolveFiscalUiOutcome` is reused as-is.
  Note `referentDocumentDT` format must equal what the PFR returned — we pass it through
  unmodified (stored `sdc_date_time`); whether PFR wants a different format is Q4.

Single shared UI helper: extend `fiscalComplianceUi.ts` with an `action: 'sale' | 'refund' |
'copy' | 'advance'` parameter on the message table only; the `kind` union stays
(`success | retry-later | not-issued | unknown | blocked`). Messages below are Serbian, in
that file, with tests like `fiscalComplianceUi.test.ts`.

Where it lives on the till: a closed/paid order in `OrdersPage` (history) gets a "Fiskalni
račun" panel (shows number, time, status) with buttons Kopija and Storno (refund), the latter
shown only with permission. Advance is started from a table/new-bill screen (see D).

### B — Refund (Storno)

- **Eligible:** a document with `status='succeeded'`, `Normal`+`Sale`, no succeeded Refund
  referencing it (`refundedBy == null`). Not eligible: Copy, Advance, Proforma, Training,
  documents `pending`/`failed_*` (show "Račun još nije fiskalizovan — storno nije moguć",
  not an error), and documents already refunded ("Račun je već storniran, br. …").
- **Who:** permission `pos.payments.refund` (already seeded); plus a re-prompt of the
  employee PIN is out of scope unless owner wants it (Q6). Button hidden without permission,
  and gateway refuses without a cloud-verified employee assertion if one already exists in
  the gateway (implementer checks `EmployeeAssertionService` use for voids and mirrors it —
  **not verified here**; do not rely on UI hiding alone, per "location ids/client claims are
  not authorization").
- **Full vs partial — recommend FULL refund only in v1.** Reasons, all verified: the unique
  index makes a second Refund per order impossible; `issue()` would silently return the first
  (fake-success shape); partial needs an index change keyed on the referent plus a "remaining
  refundable" computation across several Refund documents, plus the PFR-side rule for partial
  refunds which our Grounding does not state. Partial refund (select items) is Q1; if the
  owner wants it, the plan is: unique key adds `referent_document_number`, `refundable =
original.total − Σ succeeded refunds`, item selection with quantity, CHECK that refund ≤
  remaining — a separate follow-up task.
- **Journey (Serbian copy):** Orders → closed order → "Storno računa" → modal: "Storniraćete
  fiskalni račun br. {invoiceNumber} od {datum}, iznos {iznos} RSD. Ova radnja se ne može
  poništiti." → buttons "Storniraj" / "Odustani". While waiting: "Fiskalizacija storna…".
  Success: "Storno račun izdat. Br. {n}" + print. Refund of money itself (cash-out) is
  a separate cash-session movement (`payment.controller` `refund` movement type exists); v1
  makes the fiscal storno and the cash movement **two explicit steps** in one confirmation
  screen: after fiscal success, prompt "Evidentirajte povraćaj novca" which calls the existing
  movement endpoint; the fiscal doc never claims money moved (Q3).
- **Idempotency:** gateway-side the unique index (order, Refund) + reuse of `:id` route; the
  UI also single-flights the button (disabled while in flight) and sends no client key. A
  repeat tap after a lost response returns the same document (201/202), then the UI shows its
  real status.
- **Offline / PFR down:** gateway local → till works if gateway is up. PFR unreachable →
  document `pending`/`failed_retryable`, outcome `retry-later`: "Storno će biti izdat
  naknadno. Ne storniraj ponovo." (the storno is registered, the worker issues it). Terminal →
  `not-issued`: "Storno nije izdat. Obavestite supervizora." — nothing retries it. Gateway
  unreachable → `unknown`: "Ne znamo da li je storno izdat, jer veza sa fiskalnim servisom
  nije uspela. Proverite listu računa pre nego što pokušate ponovo." (the till then re-opens
  the panel which re-reads `GET /fiscal/invoices?orderId`). In `required` mode a
  blocked outcome is NOT used here: a refund is not part of closing a sale, so there is nothing
  to block; refunds always show the honest state and never claim success. Cloud unreachable has
  no effect (mirror is async via outbox).
- **Print:** only the gateway-returned fiscal image (`invoice_image_base64`) goes to the
  printer through the existing fiscal print path; `journal` never (rule from the 08-17 spec).
  Verify at implementation how PaymentPage prints today and reuse it.

### C — Copy (Kopija)

- **Eligible:** any `succeeded` Sale/Refund document of the location. Copy is exempt from the
  once-per-order index and each Copy is its own document (separately audited, like
  `print_jobs.is_reprint`). Not for `pending`/`failed`: "Original još nije fiskalizovan."
- **Who:** `pos.payments.refund` is too strong for a reprint. Recommend a new permission key
  `pos.fiscal.copy` (cashier+ by default; seeded in `seed.ts` and `permission.service.ts`
  like other keys) — Q6.
- **Journey:** order → "Kopija računa" → confirmation "Izdaćete KOPIJU računa br. {n}. Kopija
  se štampa sa oznakom KOPIJA i evidentira kod Poreske uprave." → "Izdaj kopiju" → success
  "Kopija izdata. Br. {n}" + print.
- **Idempotency:** unlike others, repeated Copies are legitimate but a double-tap or lost
  response would create a duplicate fiscal document. UI single-flight; gateway adds a short
  dedupe: reuse an identical Copy (same referent) created within the last N seconds (recommend
  30 s), returning it (Task C1). Choose N with owner? No — implementation detail, documented
  and tested.
- **Offline/errors:** same three outcomes as B with Copy wording ("Kopija će biti izdata
  naknadno." / "Kopija nije izdata." / "Ne znamo da li je kopija izdata ...").
- **Open:** whether a Copy of an Advance or Refund is allowed by PFR (Q4).

### D — Advance (Avans)

- **What it is on the till:** a prepayment taken before the final bill (table reservation
  deposit, catering). Journey: "Novi avans" → enter amount (RSD) and payment type(s), optional
  buyer note → confirmation "Izdajete AVANSNI račun na {iznos} RSD. Ovo nije konačan račun." →
  issue → print.
- **Document shape:** `invoiceType='Advance'`, `transactionType='Sale'`, one item line "Avans"
  with the advance amount and the tax label per the profile (default
  `config.fiscal.defaultTaxLabel`; whether an advance uses a different/zero label is Q5),
  payments as entered. **Order id:** must not be the real order's id (index collision above).
  Recommend a generated `advance:<uuid>` order key owned by a new small gateway table
  `fiscal_advances(id, tenant_id, location_id, document_id, order_id NULL, status)` linking an
  advance to its eventual order; or, simpler v1, store the link in the till only through
  `referent_document_number` on the final invoice (Q5). The gateway route
  `POST /fiscal/invoices` already supports `invoiceType:'Advance'`; the unique index
  covers the generated key, giving idempotency.
- **Final invoice after advance:** **not designed here** — the Grounding mentions
  `advancePayment` in the request, but the package/route/IssueInput lack it and how the final
  invoice must reference/deduct the advance is a Serbian rule we have not verified. D v1
  therefore delivers advance **issuance + listing + refund of an unconsumed advance** only
  (Refund with referent = the advance), and the final-invoice integration is gated on Q5.
- **Eligible for refund:** an Advance with no linked final invoice and no Refund.
- **Permission:** new `pos.fiscal.advance` (default manager), Q6.
- **Errors:** as B ("Avans će biti fiskalizovan naknadno." / "Avansni račun nije izdat." /
  unknown wording). An Advance is a sale-side receipt of money, so in `required` mode we
  reuse the blocked state: do not hand the customer a receipt-less advance silently — show
  the existing REQUIRED messages and keep the screen until retry/supervisor.
- **Offline:** gateway up + PFR down → pending; the till shows the advance as "čeka
  fiskalizaciju" in the panel (never as issued).

## 4. Task breakdown

Dependencies: G1 (gateway routes) → B, C, D UI. A is independent of G1/B/C/D except A2's
`failed` emit (touches the same gateway service file as G1 — sequence them).

| #   | Task                                                                              | Files                                                                                   | Interface / tests                                                                                                                   | Runs                                                    |
| --- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| A1  | Migration + Drizzle schema for `fiscal_documents` mirror                          | `cloud-api/src/database/migrations/00NN_*.sql`, `meta/_journal.json`, `schema/index.ts` | table above; `migration-integrity.spec`; PG-tier spec (index, CHECK, re-apply)                                                      | parallel start                                          |
| A2  | `FiscalMirrorService` + `applyEvent` case + dto validation                        | `modules/fiscal/*`, `modules/sync/sync.service.ts`, `sync.dto.ts`, `sync.module.ts`     | `applyFiscalDocumentCreated`; unit spec (tenant/location/replay/mismatch)                                                           | after A1                                                |
| A3  | Gateway `fiscal.document.failed` outbox + mirror handling                         | `site-gateway .../fiscalization.service.ts` (+test), A2 handler                         | one emit per terminal doc                                                                                                           | after A2 and G1 (same file)                             |
| A4  | Inbox replay of historic events (guarded script)                                  | `cloud-api/scripts` or admin route                                                      | re-uses A2 handler; idempotent re-run test                                                                                          | optional, after A2                                      |
| A5  | Read endpoints `/analytics/fiscal/*`                                              | `modules/analytics/*`                                                                   | list + summary; e2e permission test; PG-tier tenant-isolation spec                                                                  | after A2 (parallel to B/C/D)                            |
| G1  | Gateway routes: list by order, `:id/refund`, `:id/copy`, refunded-by, Copy dedupe | `fiscal-routes.ts`, `fiscalization.service.ts`, tests                                   | route schemas + 404 cross-tenant, 409-style messages for ineligible; characterisation test                                          | first for B/C/D                                         |
| P1  | pos-web service layer + UI-outcome extension                                      | `services/fiscal.ts`, `services/fiscalComplianceUi.ts` (+tests)                         | `listFiscalDocuments(orderId)`, `refundFiscalInvoice(id)`, `copyFiscalInvoice(id)`, `issueAdvance(...)`; `action` param on messages | after G1 contract fixed (can start on the agreed types) |
| B1  | Refund UI                                                                         | `routes/OrdersPage.tsx` (+ new `features/fiscal/RefundDialog.tsx`)                      | permission gating, 3 outcomes, single-flight; component tests incl. "button absent without permission" mutated                      | after P1                                                |
| C2  | Copy UI                                                                           | same panel, `CopyDialog.tsx`                                                            | idem                                                                                                                                | after P1, parallel to B1                                |
| D1  | Advance gateway key/linking + UI                                                  | `features/fiscal/AdvanceDialog.tsx`, gateway `fiscal_advances` if chosen                | advance issued without colliding with a later Normal Sale (regression test for the index collision)                                 | after P1; final-invoice part blocked on Q5              |
| S1  | Seed/permission keys `pos.fiscal.copy`, `pos.fiscal.advance`                      | `seed.ts`, `permission.service.ts`                                                      | seeded per role defaults                                                                                                            | parallel, before B1/C2/D1 UI gating                     |

Parallel lanes: [A1→A2→(A5, A4)] ‖ [G1→P1→(B1, C2, D1)] ‖ [S1]. Each implementer owns one
lane's files; A3 waits for G1 to merge. Do not edit `schema/index.ts` or the journal from two
branches at once.

Verification for every task: build `packages/module-registry` and `packages/contracts` first
(`CLAUDE.md`); `tsc` + jest per app; the PG tier locally (note PGlite vs PG16). Nothing here
can be proven against a real PFR (08-17 spec); say so in every report. `fake-success-auditor`
over A2/G1/B1.

## 5. Open questions for the owner (max 8)

1. **Partial refund (select items)?** Recommend full-refund only in v1 (index + unverified PFR
   rules); partial as a follow-up.
2. **Mirror terminal failures?** Recommend yes (`fiscal.document.failed`) so the owner report
   shows unfiscalized sales.
3. **Does Storno also move the money?** Recommend two explicit steps (fiscal storno, then the
   existing cash-out movement) so a fiscal failure never implies a payout and vice versa.
4. **Referent format and Copy-of-Advance/Refund.** Is the stored `sdc_date_time` accepted
   unchanged as `referentDocumentDT`, and may a Copy reference an Advance or a Refund? Not in
   our Grounding; needs the tax-admin/PFR vendor doc or a sandbox before go-live. Recommend
   restricting Copy to Normal Sale/Refund until confirmed.
5. **Advance → final invoice.** How must the final invoice reference/deduct the advance
   (`advancePayment`, tax label of the advance)? Recommend D v1 = issue/list/refund advances
   only; final-invoice integration after the rule is confirmed.
6. **Permissions and re-auth.** Recommend: refund = existing `pos.payments.refund`, new
   `pos.fiscal.copy` (cashier+) and `pos.fiscal.advance` (manager+), and supervisor PIN
   re-entry on Storno.
7. **Backfill history into the mirror** (inbox replay A4)? Recommend yes if any production
   tenant already has fiscal documents; skip otherwise.
8. **Copy dedupe window.** Recommend 30 s identical-Copy reuse; confirm no business case for
   two intentional copies seconds apart.

## 5a. Owner decisions (2026-12-08)

Answered by the owner: Q1 full refund only in v1; Q2 yes, mirror terminal failures via
`fiscal.document.failed`; Q3 two explicit steps (fiscal storno, then the existing cash-out);
Q5 Advance v1 = issue, list and refund only (final-invoice deduction deferred).
Not asked, taken as the recommendations above (owner may overrule): Q4 Copy limited to Normal
Sale and Refund until the tax-admin/sandbox answer; Q6 permissions and supervisor PIN as
recommended; Q7 backfill only if a production tenant already has documents; Q8 30 s Copy dedupe.
Consequence for the breakdown: D1 is no longer blocked on Q5 and excludes any final-invoice
integration; A3 (failed event) is in scope.

## 6. Out of scope and risks

Out of scope: real production PFR credentials/certification; partial refund (Q1); final
invoice after advance (Q5); admin-web/owner-mobile fiscal screens beyond the endpoints;
Proforma/Training UI; mirroring the printable image/QR to cloud; fiscal-rs 0.1.2 bump (tracked
separately in `.superpowers/sdd/fiscal-next-plan.md`).

Risks: (1) the existing unique index already lets Advance shadow a later Sale — fix in D1, add
the regression test first. (2) Mirror payloads contain buyer-adjacent/commercial data: log
none of `request_payload`/`journal`. (3) `fiscal_documents.tenant_id` defaults to `''` on the
gateway — the mirror must refuse, not coerce. (4) Migration number race with the uncommitted
`0050` in the main checkout. (5) Everything is dev-safe/unproven against a real PFR; Storno and
Copy wording and referent handling must be re-verified in the tax sandbox before production.
(6) Sync ordering: a document can arrive before its order — hence no FK on `order_id`.
