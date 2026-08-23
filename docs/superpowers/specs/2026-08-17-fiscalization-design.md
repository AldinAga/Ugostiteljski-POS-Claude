# Fiscalization (Phase 5) — Design

**Status:** dev-safe integration layer, NOT production-certified. No real PFR/ESIR
device, tax certificate, or `RS...` TIN is available in this environment — the
real HTTP provider talks to the _shape_ of the Serbian eFiskalizacija PFR API
(verified against public integrator docs), but has never been run against a real
Poreska uprava sandbox. Going live requires: a certified L-PFR/V-PFR product,
business fiscalization registration, and a real API key issued to that device.

## Grounding (verified against public PFR/ESIR API docs, not guessed)

- The local security element (L-PFR) or its cloud counterpart (V-PFR) is
  reached through a **local HTTP JSON API on the restaurant's own network**
  (typically `http://127.0.0.1:<port>`), exposed by an ESIR/PFR agent process
  running at the location — never called directly from the cloud. This matches
  our existing architecture: `Site Gateway <-> fiskalni adapter <-> FPFR`
  (`docs/architecture/system-context.md`).
- `POST /api/invoices`, header `Authorization: Bearer <API_KEY>` (issued per
  device by the PFR vendor/tax admin), optional header `RequestId` (client-
  generated, **max 32 hex chars**) — the PFR uses this for idempotent retry:
  resending the same `RequestId` returns the original result instead of
  double-issuing. This maps directly onto our existing idempotency-key
  pattern (`apps/cloud-api/.../idempotency.interceptor.ts`).
- Request body: `{ invoiceRequest: { invoiceType, transactionType, payment[],
items[], cashier, buyerId?, referentDocumentNumber?, referentDocumentDT?,
advancePayment? } }`.
  - `invoiceType`: `Normal | Copy | Advance | Training | Proforma`.
  - `transactionType`: `Sale | Refund`.
  - `items[]`: `{ name, labels: string[] (tax rate labels, e.g. "Ђ"/"Е"/"А" —
assigned per-business by the tax admin, never hardcoded), totalAmount,
unitPrice, quantity }`.
  - `payment[]`: `{ amount, paymentType: Cash|Card|WireTransfer|Check|Voucher|Other }`.
  - `Copy`/`Refund` add `referentDocumentNumber` + `referentDocumentDT`
    pointing at the original fiscal invoice.
- Response: `invoiceNumber` (canonical PFR invoice number — the legal
  identifier), `verificationUrl`, `verificationQRCode` (base64 image),
  `signature`, `taxItems[]` (per-rate breakdown), `journal` (human-readable
  text), `invoiceImagePngBase64`/`invoiceImageHtml` (the only content legally
  allowed to be printed as the receipt), `sdcDateTime`, `totalAmount`.
  - **Compliance rule: `journal` must never be sent to a printer** — it's an
    internal/audit rendering. Only the provider's returned image/HTML may be
    printed as the customer's fiscal receipt.
- `GET /api/attention` — availability/API-key check before issuing.
- `GET /api/status` — security element presence / PIN-required signalling.
- Success: HTTP 200/204. Failure: 4xx/5xx with an error body — must never be
  interpreted as "maybe succeeded"; retries always reuse the same `RequestId`.

## Scope decision

Fiscalization is **local-first**, owned by the Site Gateway, not cloud-api —
consistent with `docs/architecture/local-cloud-ownership.md`
("Fiscal Documents/Attempts — Gateway (Location) — Gateway → Cloud").
cloud-api only ever _sees the result_ via the existing outbox/inbox sync path,
mirroring how `print_jobs` already works in `apps/site-gateway`.

This phase builds:

1. **`apps/site-gateway`** — `fiscal_profiles`, `fiscal_documents`,
   `fiscal_attempts` tables (SQLite, same migration mechanism as
   `print_jobs`); a `FiscalizationProvider` interface with two
   implementations:
   - `MockFiscalizationProvider` — deterministic, offline, clearly
     dev-only; used by default and by all tests.
   - `HttpFiscalizationProvider` — real PFR JSON client per the schema
     above, disabled unless `FISCAL_PROVIDER=http` + `FISCAL_API_KEY` +
     `FISCAL_BASE_URL` are configured.
     `FiscalizationService.issue()`: idempotent by `(tenant, location,
order_id, transaction_type)` — mirrors `PrintQueueService`'s partial
     unique index pattern — generates a stable `RequestId`, calls the
     provider, persists the result, and enqueues a `fiscal.document.created`
     outbox event for cloud-api. Never issues a second invoice for the same
     order on retry.
     A local route `POST /fiscal/invoices` (device-authenticated, like
     `/print/jobs`) so pos-web can trigger issuance right after payment
     capture.
2. **`apps/pos-web`** — after a successful cash/card payment, call the
   gateway's `/fiscal/invoices` endpoint and show the resulting invoice
   number / QR on the payment confirmation screen. Fiscalization failure
   must not block the already-completed payment — it surfaces as a retryable
   banner (`failed_retryable`, matching the print-job state machine), never
   silently drops the sale.

Out of scope this session (explicitly deferred, will confirm with user before
touching): cloud-api's `fiscal_documents` mirror/read model for reporting,
Advance/Copy/Refund invoice UI flows, real production credentials/hosting.
