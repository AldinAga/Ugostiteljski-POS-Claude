/**
 * Types for the Serbian eFiskalizacija PFR/ESIR local HTTP JSON API.
 *
 * Field names and shapes are taken from the publicly documented PFR/ESIR integrator API
 * (verified request/response examples), not guessed. See
 * docs/superpowers/specs/2026-08-17-fiscalization-design.md for the source grounding and the
 * explicit "not production-certified" caveat -- this is a dev-safe integration layer, not a
 * substitute for real certification.
 */

export type InvoiceType = 'Normal' | 'Copy' | 'Advance' | 'Training' | 'Proforma';
export type TransactionType = 'Sale' | 'Refund';
export type PaymentType = 'Cash' | 'Card' | 'WireTransfer' | 'Check' | 'Voucher' | 'Other';

export interface FiscalInvoiceItem {
  name: string;
  /** Tax rate labels (e.g. "Ђ", "Е"). Assigned per-business by the tax admin -- never hardcoded. */
  labels: string[];
  totalAmount: number;
  unitPrice: number;
  quantity: number;
}

export interface FiscalPayment {
  amount: number;
  paymentType: PaymentType;
}

export interface FiscalInvoiceRequest {
  /** 32-hex-char idempotency key, sent as the PFR `RequestId` header. */
  requestId: string;
  invoiceType: InvoiceType;
  transactionType: TransactionType;
  items: FiscalInvoiceItem[];
  payment: FiscalPayment[];
  cashier?: string;
  buyerId?: string;
  /** Original invoice number this one refers to. Required for Copy/Refund. */
  referentDocumentNumber?: string;
  referentDocumentDT?: string;
}

export interface FiscalTaxItem {
  label: string;
  categoryName: string;
  rate: number;
  amount: number;
}

export interface FiscalInvoiceResult {
  invoiceNumber: string;
  verificationUrl: string;
  qrCodeBase64: string;
  signature: string;
  taxItems: FiscalTaxItem[];
  /** The only content legally allowed to be printed as the customer's fiscal receipt. */
  invoiceImageBase64: string | null;
  sdcDateTime: string;
  totalAmount: number;
}

/**
 * `retryable = false` means the same request will never succeed as-is (e.g. a validation
 * error) and must not be retried automatically -- surfaced as failed_terminal.
 * `retryable = true` covers timeouts, connection failures, and 5xx/"element not ready"
 * responses -- the request is safe to retry with the *same* requestId (per PFR idempotency).
 */
export class FiscalProviderError extends Error {
  constructor(
    message: string,
    public readonly retryable: boolean,
    public readonly errorCode?: string,
    public readonly httpStatus?: number
  ) {
    super(message);
    this.name = 'FiscalProviderError';
  }
}

/**
 * `fiscal_compliance_mode` per Phase 5 spec section 6 (`fiscal_compliance_mode`) / 16 / 86 /
 * 113 / 147-148: governs what happens when fiscal issuance is unavailable at checkout time.
 * `required`  -- fiscalization is legally mandatory for this location; checkout must fail
 *                closed (block payment/order-close) when fiscal issuance genuinely fails.
 * `optional`  -- default; today's dev-safe behavior (best-effort, auto-continue banner).
 * `disabled`  -- fiscalization is not used at this location at all.
 */
export type FiscalComplianceMode = 'required' | 'optional' | 'disabled';

export interface FiscalProfileRow {
  id: string;
  tenant_id: string;
  location_id: string;
  provider: string; // 'mock' | 'http'
  base_url: string | null;
  /**
   * A REFERENCE to the real secret, never the secret itself -- per Phase 5 spec §49-51
   * ("Bez raw secret vrednosti u business bazi"). Concretely: the NAME of an environment
   * variable (e.g. "FISCAL_PROFILE_<id>_API_KEY") that holds the real API key at runtime.
   * The literal key value is never written to this SQLite row.
   */
  api_key_ref: string | null;
  pfr_type: string;
  business_name: string | null;
  tin: string | null;
  active: number;
  fiscal_compliance_mode: FiscalComplianceMode;
  created_at: string;
  updated_at: string;
}

export interface FiscalizationProvider {
  issueInvoice(
    profile: FiscalProfileRow,
    request: FiscalInvoiceRequest
  ): Promise<FiscalInvoiceResult>;
}
