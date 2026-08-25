import { gatewayClient } from '@/api/gatewayClient';

export type FiscalDocumentStatus = 'pending' | 'succeeded' | 'failed_retryable' | 'failed_terminal';

export interface FiscalDocument {
  id: string;
  tenant_id: string;
  location_id: string;
  order_id: string;
  invoice_type: string;
  transaction_type: string;
  total_amount_minor: number;
  invoice_number: string | null;
  verification_url: string | null;
  qr_code_base64: string | null;
  signature: string | null;
  tax_items: string | null;
  invoice_image_base64: string | null;
  sdc_date_time: string | null;
  referent_document_number: string | null;
  status: FiscalDocumentStatus;
  attempt_count: number;
  last_error: string | null;
  next_attempt_at: string | null;
  created_at: string;
  completed_at: string | null;
}

export type PaymentType = 'Cash' | 'Card' | 'WireTransfer' | 'Check' | 'Voucher' | 'Other';
export type TransactionType = 'Sale' | 'Refund';
export type InvoiceType = 'Normal' | 'Copy' | 'Advance' | 'Training' | 'Proforma';

/**
 * `required`  -- fiscalization is legally mandatory at this location; checkout must fail
 *                closed when fiscal issuance genuinely (terminally) fails.
 * `optional`  -- default; best-effort, auto-continue banner on failure (today's behavior).
 * `disabled`  -- fiscalization not used at this location.
 */
export type FiscalComplianceMode = 'required' | 'optional' | 'disabled';

export interface FiscalProfile {
  id: string;
  tenant_id: string;
  location_id: string;
  provider: string;
  base_url: string | null;
  api_key_ref: string | null;
  pfr_type: string;
  business_name: string | null;
  tin: string | null;
  active: number;
  fiscal_compliance_mode: FiscalComplianceMode;
  created_at: string;
  updated_at: string;
}

interface ListFiscalProfilesResponse {
  profiles: FiscalProfile[];
  /**
   * The gateway's AUTHORITATIVE answer, including the unconfigured case (see
   * apps/site-gateway/src/components/fiscal/fiscal-routes.ts). Optional here only so a terminal
   * pointed at an older gateway build still parses the response.
   */
  effectiveComplianceMode?: FiscalComplianceMode;
}

/**
 * Fail-closed default. A location with NO fiscal profile is not a location where fiscalization
 * is optional -- it is a location nobody has configured yet, and in Serbia the legal default for
 * an unconfigured till is that receipts must be fiscalized. The gateway now says exactly this
 * via `effectiveComplianceMode`; this constant only backstops an older gateway build.
 */
const UNKNOWN_COMPLIANCE_MODE: FiscalComplianceMode = 'required';

/**
 * Last mode this terminal successfully read from the gateway, per tenant+location.
 *
 * In memory, for the life of the page, on purpose. Persisting it would let a stale 'optional'
 * outlive the configuration change that revoked it -- and a persisted value is something an
 * attacker with local storage access could plant to re-open the fail-open path this module
 * exists to close. A page reload re-asks the gateway, which is cheap and always correct.
 */
const lastKnownModes = new Map<string, FiscalComplianceMode>();

/** Test-only escape hatch, mirroring __resetPrinterCacheForTests in ./print.ts. */
export function __resetComplianceModeCacheForTests(): void {
  lastKnownModes.clear();
}

/**
 * Resolves the location's fiscal compliance mode. This call must never block checkout on its
 * own -- it only informs how the UI reacts to a *later* fiscal failure -- but it must also stop
 * answering "optional" for things it does not know.
 *
 * THE `catch` BRANCH, which is the whole point of this function
 * ------------------------------------------------------------
 * It used to return 'optional' whenever the lookup threw. That is a client-side fail-open: it
 * re-opened, from the terminal, exactly the hole the gateway's own fail-closed default closed.
 * Worse, it is triggered by the single most likely real-world condition -- the gateway being
 * unreachable -- which is also precisely when fiscalization cannot happen. "I could not ask" is
 * not evidence that the answer is "optional".
 *
 * But flipping it to an unconditional 'required' trades one bad failure for another: a two-second
 * network blip during a lunch rush would put every subsequent sale behind the supervisor-override
 * banner, on a till that is otherwise working. That is an outage caused by a hiccup.
 *
 * The line drawn here, and the tradeoff being accepted:
 *
 *   - If this terminal has ALREADY read a mode for this location in this session, a failed
 *     re-read keeps it. Compliance mode is operator configuration that changes about never, so
 *     the last confirmed answer is far better evidence than a timed-out request. A transient blip
 *     therefore changes nothing.
 *
 *   - If it has never had an answer, it fails CLOSED to 'required'. We have no evidence at all,
 *     and the safe direction when the evidence is absent is the one that cannot silently produce
 *     unfiscalized sales.
 *
 * The cost of the second case is real and worth stating plainly: a till booted while the gateway
 * is down, at a location that genuinely is 'optional', shows the fail-closed banner on its first
 * sale. That is recoverable at the counter in one tap -- PaymentPage offers a manual retry and an
 * explicit supervisor override, and the payment itself is already captured either way -- whereas
 * a silently unfiscalized sale is recoverable only by the tax authority. It is also self-healing:
 * the next successful lookup caches the real mode and the banner stops.
 */
export async function getFiscalComplianceMode(
  tenantId: string,
  locationId: string
): Promise<FiscalComplianceMode> {
  const cacheKey = `${tenantId}\u0000${locationId}`;

  try {
    const response = await gatewayClient.get<ListFiscalProfilesResponse>('/fiscal/profiles', {
      params: { tenantId, locationId },
    });

    // Prefer the gateway's own field; only derive from `profiles` when talking to a build that
    // predates it. Re-deriving a default from an empty array is what produced the bug.
    const active = response.profiles.find((p) => p.active === 1) ?? response.profiles[0];
    const mode =
      response.effectiveComplianceMode ?? active?.fiscal_compliance_mode ?? UNKNOWN_COMPLIANCE_MODE;

    lastKnownModes.set(cacheKey, mode);
    return mode;
  } catch {
    return lastKnownModes.get(cacheKey) ?? UNKNOWN_COMPLIANCE_MODE;
  }
}

export interface IssueFiscalInvoiceItem {
  name: string;
  taxLabel: string;
  totalAmountMinor: number;
  unitPriceMinor: number;
  quantity: number;
}

export interface IssueFiscalInvoicePayment {
  amountMinor: number;
  paymentType: PaymentType;
}

export interface IssueFiscalInvoiceInput {
  tenantId?: string;
  locationId?: string;
  orderId: string;
  totalAmountMinor: number;
  items: IssueFiscalInvoiceItem[];
  payments: IssueFiscalInvoicePayment[];
  transactionType?: TransactionType;
  invoiceType?: InvoiceType;
  cashier?: string;
  referentDocumentNumber?: string;
  referentDocumentDT?: string;
}

interface IssueFiscalInvoiceResponse {
  document: FiscalDocument;
}

/**
 * Calls site-gateway's local fiscalization endpoint to issue a fiscal invoice
 * for an order. All money fields are passed in INTEGER MINOR units — the
 * gateway does its own minor->decimal conversion internally.
 *
 * The gateway attempts delivery synchronously once: a 201 response means the
 * document is already `succeeded`, a 202 means it was accepted and will be
 * retried in the background (status `pending` / `failed_retryable`). Either
 * way this call must never block or roll back an already-completed payment —
 * callers are responsible for treating fiscal issuance as fire-and-handle.
 */
export async function issueFiscalInvoice(input: IssueFiscalInvoiceInput): Promise<FiscalDocument> {
  const response = await gatewayClient.post<IssueFiscalInvoiceResponse>('/fiscal/invoices', input);
  return response.document;
}
