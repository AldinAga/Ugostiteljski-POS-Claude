import { DEFAULT_COMPLIANCE_MODE } from '@platform/fiscal-rs';
import type { FiscalComplianceMode, FiscalDocumentStatus } from '@platform/fiscal-rs';
import { gatewayClient } from '@/api/gatewayClient';
import { apiClient } from '@/api/client';
import { getActiveTenantId } from '@/utils/tenant';

// The shared vocabulary lives in the package; the names stay the same for every importer here.
export type {
  FiscalComplianceMode,
  FiscalDocumentStatus,
  InvoiceType,
  PaymentType,
  TransactionType,
} from '@platform/fiscal-rs';
import type { InvoiceType, PaymentType, TransactionType } from '@platform/fiscal-rs';

/** One tender line of a document, in integer minor units (the gateway's own shape). */
export interface FiscalTender {
  paymentType: PaymentType;
  amountMinor: number;
}

export type TenderKind = 'cash-only' | 'non-cash' | 'mixed' | 'unknown';

/**
 * How a document was paid, from the `payments` the gateway returns: a parsed list on the list
 * routes, the stored JSON text on a full-row response. Anything that is not exactly that shape
 * (older gateway, pre-v25 row, damaged value) is 'unknown', which the till must never read as
 * cash: only a document that says Cash and nothing else is 'cash-only', and only when its Cash
 * lines add up to the document total (integer minor units). A list that disagrees with the total is
 * inconsistent data, and cash is never paid out on it.
 */
export function tenderKind(value: unknown, totalMinor: number): TenderKind {
  let list: unknown = value;
  if (typeof value === 'string') {
    try {
      list = JSON.parse(value);
    } catch {
      return 'unknown';
    }
  }
  if (!Array.isArray(list) || list.length === 0) return 'unknown';
  let cash = 0;
  let cashMinor = 0;
  for (const line of list as Array<{ paymentType?: unknown; amountMinor?: unknown }>) {
    if (
      !line ||
      typeof line.paymentType !== 'string' ||
      typeof line.amountMinor !== 'number' ||
      !Number.isInteger(line.amountMinor)
    ) {
      return 'unknown';
    }
    if (line.paymentType === 'Cash') {
      cash += 1;
      cashMinor += line.amountMinor;
    }
  }
  if (cash === list.length) {
    return Number.isInteger(totalMinor) && cashMinor === totalMinor ? 'cash-only' : 'unknown';
  }
  return cash === 0 ? 'non-cash' : 'mixed';
}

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
  /** What the gateway issued: a real receipt, or a training one. Absent on an older gateway. */
  receipt_kind?: 'fiscal' | 'training' | 'non_fiscal' | 'proforma' | null;
  sdc_date_time: string | null;
  referent_document_number: string | null;
  status: FiscalDocumentStatus;
  attempt_count: number;
  last_error: string | null;
  next_attempt_at: string | null;
  /** Tender: a list on the list routes, JSON text on a full row, absent/null = unknown. */
  payments?: FiscalTender[] | string | null;
  created_at: string;
  completed_at: string | null;
}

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
  /** A storno above this many minor units needs a supervisor; absent on a gateway older than v26. */
  stornoApprovalThresholdMinor?: number;
}

/**
 * Fail-closed default. A location with NO fiscal profile is not a location where fiscalization
 * is optional -- it is a location nobody has configured yet, and in Serbia the legal default for
 * an unconfigured till is that receipts must be fiscalized. The gateway now says exactly this
 * via `effectiveComplianceMode`; this constant only backstops an older gateway build.
 */
const UNKNOWN_COMPLIANCE_MODE: FiscalComplianceMode = DEFAULT_COMPLIANCE_MODE;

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

/**
 * The location's storno approval threshold in minor units, null when the gateway is older than
 * the feature (it cannot enforce one either, so the till asks for nothing), and 0 when the
 * gateway cannot be asked: fail closed, the cashier is asked for a PIN and the gateway decides.
 */
export async function getStornoApprovalThreshold(): Promise<number | null> {
  try {
    const response = await gatewayClient.get<ListFiscalProfilesResponse>('/fiscal/profiles');
    return typeof response.stornoApprovalThresholdMinor === 'number'
      ? response.stornoApprovalThresholdMinor
      : null;
  } catch {
    return 0;
  }
}

/** A refused or failed approval request; `message` is the Serbian text for the cashier. */
export class StornoApprovalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StornoApprovalError';
  }
}

export const APPROVAL_OFFLINE_MESSAGE = 'Odobrenje supervizora nije moguće bez veze sa oblakom.';
export const APPROVAL_REFUSED_MESSAGE = 'PIN nije prihvaćen ili ta osoba ne može da odobri storno.';

/**
 * Asks the cloud whether `pin` belongs to someone who may approve a storno, for document
 * `documentId` only. It opens no session. Returns the signed approval the gateway verifies.
 * Anything that is not a clear answer from the cloud (no response, a 5xx or proxy error) is
 * 'no connection': the storno is refused, never approved on a guess.
 */
export async function requestStornoApproval(pin: string, documentId: string): Promise<string> {
  try {
    const res = await apiClient.post<{ approval?: string }>('/auth/approval-assertion', {
      pin,
      documentId,
    });
    if (!res?.approval) throw new StornoApprovalError(APPROVAL_OFFLINE_MESSAGE);
    return res.approval;
  } catch (error) {
    if (error instanceof StornoApprovalError) throw error;
    const response = (
      error as {
        response?: { status?: number; data?: { code?: unknown; message?: unknown } };
      } | null
    )?.response;
    if (response?.status === 429 && typeof response.data?.message === 'string') {
      throw new StornoApprovalError(response.data.message);
    }
    if (response?.status === 403) throw new StornoApprovalError(APPROVAL_REFUSED_MESSAGE);
    throw new StornoApprovalError(APPROVAL_OFFLINE_MESSAGE);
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
 * retried in the background (status `pending` / `failed_retryable`). It must never roll back an
 * already-completed payment — callers treat fiscal issuance as fire-and-handle.
 *
 * Only one answer is retried here: the gateway's 503 `LockStateUnknown` (it could not read its
 * lock state, for example just after a restart). It writes nothing on that answer, so asking again
 * cannot create a second document. Up to 3 retries wait `retryAfter` seconds each (so the call can
 * take about 15 s); `onRetry` reports each wait and `signal` ends the wait (never a request that
 * is already sent: that one may still be issued). Every other failure,
 * including a network error with no response (where the request may have landed), is thrown at
 * once and never repeated: repeating that case is how a second receipt would be created.
 */
export async function issueFiscalInvoice(
  input: IssueFiscalInvoiceInput,
  options: IssueFiscalInvoiceOptions = {}
): Promise<FiscalDocument> {
  const { signal, onRetry, onResend } = options;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      // The signal is deliberately NOT passed to the request: once it is on its way the gateway may
      // issue the document, and cutting it off would leave a paid sale the till believes has none.
      const response = await gatewayClient.post<IssueFiscalInvoiceResponse>(
        '/fiscal/invoices',
        input
      );
      return response.document;
    } catch (error) {
      const wait = lockStateUnknownRetryMs(error);
      // 423 (a real hard lock) and every other failure are final here.
      if (wait === null || attempt >= LOCK_UNKNOWN_MAX_RETRIES) throw error;
      onRetry?.(attempt + 1, LOCK_UNKNOWN_MAX_RETRIES);
      await abortableDelay(wait, signal);
      onResend?.();
    }
  }
}

export interface IssueFiscalInvoiceOptions {
  /** Ends the wait between tries with an AbortError; a request already sent is never cut off. */
  signal?: AbortSignal;
  /** Called before each wait, with the retry number (1-based) and the most retries there will be. */
  onRetry?: (retry: number, maxRetries: number) => void;
  /** Called when a wait is over and the next request goes out (cancelling is no longer possible). */
  onResend?: () => void;
}

/** Retries after the first call; each waits the gateway's retryAfter. */
const LOCK_UNKNOWN_MAX_RETRIES = 3;

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function lockStateUnknownRetryMs(error: unknown): number | null {
  const response = (
    error as {
      response?: { status?: number; data?: { error?: unknown; retryAfter?: unknown } };
    } | null
  )?.response;
  if (response?.status !== 503 || response.data?.error !== 'LockStateUnknown') return null;
  const seconds = response.data.retryAfter;
  // The gateway asks for 5 s; clamp so a bad value can neither spin nor stall the counter.
  const clamped = typeof seconds === 'number' && Number.isFinite(seconds) ? seconds : 5;
  return Math.min(Math.max(clamped, 1), 10) * 1000;
}

/**
 * A fiscal document as the till list route returns it: the gateway row WITHOUT the bulky fields
 * (image, QR, signature, tax items, request payload), plus `refundedBy`, the id of a succeeded
 * Refund that references it (null when none). That makes "already refunded" visible without the
 * till knowing any numbers.
 */
type ListOmitted =
  | 'qr_code_base64'
  | 'signature'
  | 'tax_items'
  | 'invoice_image_base64'
  | 'verification_url'
  | 'tenant_id'
  | 'location_id'
  | 'attempt_count'
  | 'next_attempt_at';
export interface FiscalDocumentListItem
  extends Omit<FiscalDocument, ListOmitted>, Partial<Pick<FiscalDocument, ListOmitted>> {
  refundedBy: string | null;
  /**
   * Set by the gateway on a document it gave up on after a request may have reached the PFR: the
   * receipt may exist there, so the till must not say it was not issued. Absent on an older gateway.
   */
  needsPfrCheck?: boolean;
}

/** Documents of one order (or one advance key), so the till shows real state, not a guess. */
export async function listFiscalDocuments(orderId: string): Promise<FiscalDocumentListItem[]> {
  const response = await gatewayClient.get<{ documents: FiscalDocumentListItem[] }>(
    '/fiscal/invoices',
    { params: { orderId } }
  );
  return response.documents;
}

/**
 * The location's most recent fiscal documents, newest first (the gateway bounds it: default 50,
 * max 100). The gateway scopes by the paired till's tenant and location, so no ids are sent.
 * No image, QR or request payload comes back.
 */
export async function listRecentFiscalDocuments(limit = 50): Promise<FiscalDocumentListItem[]> {
  const response = await gatewayClient.get<{ documents: FiscalDocumentListItem[] }>(
    '/fiscal/invoices',
    { params: { limit } }
  );
  return response.documents;
}

/**
 * How many accepted fiscal documents of this till's location still wait for the PFR, how many gave
 * up, and whether the gateway counts that as an outage (3 failed attempts, 5 minutes, or one that
 * gave up). Counts and a category only; the gateway scopes by the paired till, so no ids are sent.
 */
export interface FiscalQueueStatus {
  waiting: number;
  failedTerminal: number;
  /** Receipts parked because the payment changed after a request that may have reached the PFR. Absent on an older gateway. */
  needsPfrCheck?: number;
  oldestWaitingSince?: string;
  lastError?: 'timeout' | 'no_connection' | 'rejected' | 'other';
  /** Receipts wait for the PFR and it has been long enough to call it an outage. */
  outage: boolean;
  degraded: boolean;
}

export async function getFiscalQueueStatus(): Promise<FiscalQueueStatus> {
  return gatewayClient.get<FiscalQueueStatus>('/fiscal/queue');
}

/**
 * Full storno of document `id`. The gateway builds items, payments and the referent from the
 * stored original, so the till sends only the id plus the acting employee (the gateway also
 * requires the cloud-signed X-Employee-Assertion, which gatewayClient attaches as for voids): a sum mismatch cannot be expressed.
 * 201 = succeeded, 202 = accepted and retried in the background (same as issuance).
 */
export async function refundFiscalInvoice(id: string, employeeId: string): Promise<FiscalDocument> {
  const response = await gatewayClient.post<IssueFiscalInvoiceResponse>(
    `/fiscal/invoices/${encodeURIComponent(id)}/refund`,
    { employeeId }
  );
  return response.document;
}

/**
 * Puts a receipt the gateway gave up on (`failed_terminal`) back in the send queue. It is the SAME
 * document (same RequestId), never a new one. Needs a supervisor approval header, like a storno.
 */
export async function resendFiscalInvoice(id: string, employeeId: string): Promise<FiscalDocument> {
  const response = await gatewayClient.post<IssueFiscalInvoiceResponse>(
    `/fiscal/invoices/${encodeURIComponent(id)}/resend`,
    { employeeId }
  );
  return response.document;
}

/** Copy (Kopija) of document `id`; same gateway-built shape as refund. */
export async function copyFiscalInvoice(id: string, employeeId: string): Promise<FiscalDocument> {
  const response = await gatewayClient.post<IssueFiscalInvoiceResponse>(
    `/fiscal/invoices/${encodeURIComponent(id)}/copy`,
    { employeeId }
  );
  return response.document;
}

export interface IssueAdvanceInput {
  tenantId?: string;
  locationId?: string;
  amountMinor: number;
  paymentType: PaymentType;
  /** Tax label of the single "Avans" line (config default until the tax rule is confirmed). */
  taxLabel: string;
  cashier?: string;
  /**
   * Caller-chosen fresh uuid (the gateway namespaces it as advance:<uuid>). The same id again is a retry the gateway's
   * once-per-order index answers with the same document, so an unknown outcome can be retried safely.
   */
  advanceKey?: string;
  /** Progress and cancel for the 503 LockStateUnknown retries (see issueFiscalInvoice). */
  options?: IssueFiscalInvoiceOptions;
}

/**
 * Issues an Advance (Avans) for `amountMinor`.
 *
 * It must NOT use a real order id: the gateway's once-per-order unique index would make a later
 * Normal Sale for that order return the advance instead of issuing (a silent fake success).
 * Every advance gets its own fresh uuid, which also lists it again later (GET ?orderId=<uuid>).
 */
export async function issueAdvance(
  input: IssueAdvanceInput
): Promise<{ document: FiscalDocument; advanceKey: string }> {
  if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
    throw new Error('Iznos avansa mora biti ceo broj veći od nule (minor jedinice).');
  }
  const advanceKey = input.advanceKey ?? crypto.randomUUID();
  const document = await issueFiscalInvoice(
    {
      tenantId: input.tenantId,
      locationId: input.locationId,
      orderId: advanceKey,
      totalAmountMinor: input.amountMinor,
      items: [
        {
          name: 'Avans',
          taxLabel: input.taxLabel,
          totalAmountMinor: input.amountMinor,
          unitPriceMinor: input.amountMinor,
          quantity: 1,
        },
      ],
      payments: [{ amountMinor: input.amountMinor, paymentType: input.paymentType }],
      transactionType: 'Sale',
      invoiceType: 'Advance',
      cashier: input.cashier,
    },
    input.options
  );
  return { document, advanceKey };
}

// ---------------------------------------------------------------------------------------------
// Fiscal profile (first venue): the manager enters the PFR device address and the NAME of the
// environment variable that holds its key. The key itself is never typed here, never sent, never
// shown: the gateway refuses anything that is not a variable name (API_KEY_REF_INVALID).
// ---------------------------------------------------------------------------------------------

export interface FiscalProfileForm {
  provider: 'mock' | 'http';
  baseUrl: string;
  apiKeyRef: string;
  pfrType: 'LPFR' | 'VPFR';
  tin: string;
  businessName: string;
  mode: FiscalComplianceMode;
  /** Dinars as typed ("1.500,00"); empty keeps the stored threshold, "0" means always ask. */
  stornoThreshold: string;
}

export type FiscalProfileField =
  'baseUrl' | 'apiKeyRef' | 'tin' | 'businessName' | 'stornoThreshold';

const ENV_VAR_NAME = /^[A-Z][A-Z0-9_]{0,127}$/;

function isPlainHttpUrl(value: string): boolean {
  if (/\s/.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.hostname !== '' &&
      url.username === '' &&
      url.password === ''
    );
  } catch {
    return false;
  }
}

/** The threshold in minor units: undefined = leave as stored, null = not a valid amount. */
export function parseStornoThreshold(text: string): number | undefined | null {
  const t = text.trim();
  if (t === '') return undefined;
  // Decimal keyboards can return a dot. Treat it as grouping only between valid thousands groups.
  const amount =
    /^(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?$/.exec(t) ?? /^(\d+)\.(\d{1,2})$/.exec(t);
  if (!amount) return null;
  const [, whole = '', fraction = ''] = amount;
  const minor = Number(whole.replace(/\./g, '')) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(minor) && minor <= 2_147_483_647 ? minor : null;
}

/**
 * Checks the entry before anything is sent, with the gateway's own rules. A messages never repeats
 * the typed value: a key pasted by mistake must not be echoed on screen.
 */
export function validateFiscalProfileForm(
  form: FiscalProfileForm
): Partial<Record<FiscalProfileField, string>> {
  const errors: Partial<Record<FiscalProfileField, string>> = {};
  if (form.provider === 'http') {
    if (!isPlainHttpUrl(form.baseUrl.trim())) {
      errors.baseUrl =
        'Upišite adresu uređaja kao http ili https, npr. http://192.168.1.50:8888, bez korisnika i lozinke.';
    }
    if (!ENV_VAR_NAME.test(form.apiKeyRef.trim())) {
      errors.apiKeyRef =
        'Upišite IME promenljive (velika slova, cifre i donja crta, npr. FISCAL_PFR_API_KEY), ne sam ključ.';
    }
    if (!/^\d{9}$/.test(form.tin.trim())) errors.tin = 'PIB ima tačno 9 cifara.';
    if (form.businessName.trim() === '')
      errors.businessName = 'Upišite poslovno ime kako stoji na računu.';
    else if (form.businessName.length > 200) errors.businessName = 'Poslovno ime je predugo.';
  }
  if (parseStornoThreshold(form.stornoThreshold) === null) {
    errors.stornoThreshold =
      'Upišite iznos u dinarima, npr. 1.500,00. Nula znači uvek traži supervizora.';
  }
  return errors;
}

export interface FiscalProfilesView {
  profile: FiscalProfile | null;
  effectiveComplianceMode: FiscalComplianceMode | null;
  stornoApprovalThresholdMinor: number | null;
}

/** The location's profiles as the gateway holds them; null when they could not be read. */
export async function readFiscalProfiles(): Promise<FiscalProfilesView | null> {
  try {
    const r = await gatewayClient.get<Partial<ListFiscalProfilesResponse>>('/fiscal/profiles');
    if (!r || !Array.isArray(r.profiles)) return null;
    const profile = r.profiles.find((p) => p.active === 1) ?? r.profiles[0] ?? null;
    return {
      profile,
      effectiveComplianceMode: r.effectiveComplianceMode ?? null,
      stornoApprovalThresholdMinor:
        typeof r.stornoApprovalThresholdMinor === 'number' ? r.stornoApprovalThresholdMinor : null,
    };
  } catch {
    return null;
  }
}

export class FiscalProfileSaveUnknownError extends Error {
  constructor() {
    super('Fiscal profile answer unreadable');
    this.name = 'FiscalProfileSaveUnknownError';
  }
}

/**
 * Writes the profile (POST /fiscal/profiles, a manager's signed assertion, attached by
 * gatewayClient). The gateway checks the revision read with the form before replacing its values.
 */
export async function saveFiscalProfile(
  id: string,
  locationId: string,
  form: FiscalProfileForm,
  expectedUpdatedAt: string | null
): Promise<FiscalProfile> {
  const threshold = parseStornoThreshold(form.stornoThreshold);
  const http = form.provider === 'http';
  const keep = {
    baseUrl: form.baseUrl.trim().length <= 500 && isPlainHttpUrl(form.baseUrl.trim()),
    apiKeyRef: ENV_VAR_NAME.test(form.apiKeyRef.trim()),
    tin: form.tin.trim() !== '' && form.tin.trim().length <= 32,
    businessName: form.businessName.trim() !== '' && form.businessName.length <= 200,
  };
  const r = await gatewayClient.post<{ profile?: FiscalProfile }>('/fiscal/profiles', {
    id,
    expectedUpdatedAt,
    tenantId: getActiveTenantId(),
    locationId,
    provider: form.provider,
    pfrType: form.pfrType,
    fiscalComplianceMode: form.mode,
    active: true,
    // Mock saves omit invalid hidden fields. The gateway keeps their stored values.
    ...(http || keep.baseUrl ? { baseUrl: form.baseUrl.trim() } : {}),
    ...(http || keep.apiKeyRef ? { apiKeyRef: form.apiKeyRef.trim() } : {}),
    ...(http || keep.tin ? { tin: form.tin.trim() } : {}),
    ...(http || keep.businessName ? { businessName: form.businessName.trim() } : {}),
    ...(typeof threshold === 'number' ? { stornoApprovalThresholdMinor: threshold } : {}),
  });
  if (!r?.profile || typeof r.profile.id !== 'string') throw new FiscalProfileSaveUnknownError();
  return r.profile;
}

const PROFILE_ERRORS: Record<string, string> = {
  API_KEY_REF_INVALID:
    'U polju za ključ mora biti IME promenljive (npr. FISCAL_PFR_API_KEY), ne sam ključ. Ključ se postavlja na računaru gateway-a.',
  BASE_URL_INVALID:
    'Adresa uređaja nije ispravna: mora biti http ili https adresa, bez korisnika i lozinke.',
  DEMO_NO_REAL_FISCAL:
    'Ovo je demo lokacija i ne može da dobije pravi fiskalni uređaj. Profil nije sačuvan.',
  FISCAL_PROFILE_CHANGED:
    'Fiskalni profil je izmenjen u međuvremenu. Učitajte ga ponovo pre čuvanja.',
};

function fiscalProfileErrorResponse(error: unknown) {
  return (error as { response?: { status?: number; data?: { code?: unknown } } } | null)?.response;
}

export function isFiscalProfileConflict(error: unknown): boolean {
  return fiscalProfileErrorResponse(error)?.data?.code === 'FISCAL_PROFILE_CHANGED';
}

export function fiscalProfileErrorMessage(error: unknown): string {
  if (error instanceof FiscalProfileSaveUnknownError) {
    return 'Odgovor gateway-a nije jasan, pa se ne zna da li je profil sačuvan. Učitajte stranicu ponovo da proverite.';
  }
  const response = fiscalProfileErrorResponse(error);
  const code = response?.data?.code;
  if (typeof code === 'string' && Object.hasOwn(PROFILE_ERRORS, code)) return PROFILE_ERRORS[code]!;
  if (response?.status === 401 || response?.status === 403) {
    return 'Profil može da menja samo menadžer ili vlasnik, posle prijave PIN-om.';
  }
  if (response?.status === 409)
    return 'Profil sa ovim ID-jem pripada drugom lokalu. Profil nije sačuvan.';
  if (!response || (response.status ?? 0) >= 500) {
    return 'Nema odgovora od gateway-a, pa se ne zna da li je profil sačuvan. Učitajte stranicu ponovo da proverite.';
  }
  return 'Gateway je odbio unos. Proverite polja i pokušajte ponovo.';
}

/** What a document or a payment answer says it is: the till prints by this, never by what it asked for. */
export type ReceiptKind = 'fiscal' | 'training' | 'non_fiscal' | 'proforma';

export interface ReceiptMode {
  trainingMode: boolean;
  /** The server's verdict: training mode on, compliance 'optional', bill still open. The till has no rule of its own. */
  canChooseNonFiscal: boolean;
  /**
   * Test mode is switched on but paused: a real receipt waits for the PFR or gave up, so new bills
   * are closed (and sent to the PFR) as real ones. Absent on an older gateway.
   */
  trainingSuspended: boolean;
  /** Test mode could still be switched on (no real fiscal receipt was issued here). Absent = unknown. */
  trainingAvailable?: boolean;
}

/** What the till assumes while it has no answer: real fiscal receipts only, no choice offered. */
export const FISCAL_ONLY: ReceiptMode = {
  trainingMode: false,
  canChooseNonFiscal: false,
  trainingSuspended: false,
};

function parseReceiptMode(r: Partial<ReceiptMode> | undefined): ReceiptMode {
  // The gateway decides (training mode OR an optional-fiscal location); the till trusts
  // canChooseNonFiscal alone rather than re-deriving it.
  return {
    trainingMode: r?.trainingMode === true,
    canChooseNonFiscal: r?.canChooseNonFiscal === true,
    // Strictly true, and never together with an active test mode.
    trainingSuspended: r?.trainingSuspended === true && r?.trainingMode !== true,
    ...(typeof r?.trainingAvailable === 'boolean'
      ? { trainingAvailable: r.trainingAvailable }
      : {}),
  };
}

/**
 * The location's receipt mode (GET /fiscal/receipt-mode). Fails closed: any failure or malformed
 * answer is FISCAL_ONLY, so a broken lookup can never open a way to close a bill without a
 * fiscal receipt.
 */
export async function getReceiptMode(): Promise<ReceiptMode> {
  return (await readReceiptMode()) ?? FISCAL_ONLY;
}

/** The same read, but null when it failed: the test-mode screen must not call an unknown state "off". */
export async function readReceiptMode(): Promise<ReceiptMode | null> {
  try {
    const r = await gatewayClient.get<Partial<ReceiptMode>>('/fiscal/receipt-mode');
    // No boolean trainingMode is no answer: a body that says nothing must not read as "off".
    return typeof r?.trainingMode === 'boolean' ? parseReceiptMode(r) : null;
  } catch {
    return null;
  }
}

/**
 * Switches the location's test mode (PUT /fiscal/training-mode). The gateway wants the employee's
 * signed assertion for it (gatewayClient attaches it) and answers with the new mode. A refusal is
 * thrown; `trainingModeErrorMessage` turns it into the sentence the owner reads.
 */
export async function setTrainingMode(enabled: boolean): Promise<ReceiptMode> {
  const r = await gatewayClient.put<Partial<ReceiptMode>>('/fiscal/training-mode', { enabled });
  // The request was accepted but the answer says nothing usable: the mode may have changed.
  if (typeof r?.trainingMode !== 'boolean') throw new TrainingModeUnknownError();
  return parseReceiptMode(r);
}

export class TrainingModeUnknownError extends Error {
  constructor() {
    super('Training mode answer unreadable');
    this.name = 'TrainingModeUnknownError';
  }
}

const TRAINING_ERRORS: Record<string, string> = {
  TRAINING_CLOSED:
    'Test režim više nije moguć: ovaj objekat je izdao pravi fiskalni račun. To se ne može vratiti.',
  REAL_RECEIPT_PENDING:
    'Test režim se ne može uključiti dok pravi fiskalni račun čeka slanje ili nije izdat. Sačekajte da se pošalje, pa pokušajte ponovo.',
};

export function trainingModeErrorMessage(error: unknown): string {
  if (error instanceof TrainingModeUnknownError) {
    return 'Odgovor gatewaya nije jasan, pa se ne zna da li je test režim promenjen.';
  }
  const response = (error as { response?: { status?: number; data?: { code?: unknown } } } | null)
    ?.response;
  const code = response?.data?.code;
  if (typeof code === 'string' && Object.hasOwn(TRAINING_ERRORS, code))
    return TRAINING_ERRORS[code]!;
  if (response?.status === 403 || response?.status === 401) {
    return 'Test režim može da uključi samo vlasnik, posle prijave PIN-om.';
  }
  // No answer or a server error: the switch may have gone through, so nothing is promised.
  if (!response || (response.status ?? 0) >= 500) {
    return 'Nema veze sa gatewayom, ne zna se da li je test režim promenjen.';
  }
  return 'Test režim nije promenjen. Pokušajte ponovo.';
}
