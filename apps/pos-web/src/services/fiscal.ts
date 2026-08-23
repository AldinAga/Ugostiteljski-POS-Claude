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
}

/**
 * Fetches the fiscal profile(s) configured for a location and returns the active one's
 * compliance mode. Defaults to 'optional' (today's behavior, unchanged) whenever no active
 * profile is configured or the lookup itself fails -- this call must never block or alter
 * checkout on its own; it only informs how the UI should react to a *later* fiscal failure.
 */
export async function getFiscalComplianceMode(
  tenantId: string,
  locationId: string
): Promise<FiscalComplianceMode> {
  try {
    const response = await gatewayClient.get<ListFiscalProfilesResponse>('/fiscal/profiles', {
      params: { tenantId, locationId },
    });
    const active = response.profiles.find((p) => p.active === 1) ?? response.profiles[0];
    return active?.fiscal_compliance_mode ?? 'optional';
  } catch {
    return 'optional';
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
