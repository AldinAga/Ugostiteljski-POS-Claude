/**
 * FiscalizationService -- local, persistent fiscal-invoice issuance for the Site Gateway.
 *
 * Mirrors PrintQueueService's shape on purpose (idempotent enqueue via a partial unique
 * index, attempt/backoff/retry state machine, worker tick never throwing out of the process)
 * because the reliability requirements are the same, just higher-stakes: a retry after a
 * timeout must never risk issuing a second real fiscal invoice for the same sale.
 *
 * `fiscal_documents.id` doubles as the PFR `RequestId` (32 hex chars, no dashes) -- reusing
 * the same id on every retry is what makes retries idempotent at the PFR itself, not just in
 * our own database.
 */

import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Logger } from '../../core/logger.js';
import type {
  FiscalizationProvider,
  FiscalInvoiceRequest,
  FiscalProfileRow,
  InvoiceType,
  TransactionType,
  PaymentType,
} from './types.js';
import { FiscalProviderError } from './types.js';
import { MockFiscalizationProvider } from './mock-provider.js';
import { HttpFiscalizationProvider } from './http-provider.js';
import { inFlightWork } from '../../core/in-flight.js';

export type FiscalDocumentStatus = 'pending' | 'succeeded' | 'failed_retryable' | 'failed_terminal';

export interface FiscalDocumentRow {
  id: string;
  tenant_id: string;
  location_id: string;
  order_id: string;
  invoice_type: InvoiceType;
  transaction_type: TransactionType;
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
  /** JSON PersistedRequestInput -- see buildRequest / schema.sql. Null only for pre-v10 rows. */
  request_payload: string | null;
  created_at: string;
  completed_at: string | null;
}

/**
 * The subset of IssueInput needed to rebuild a faithful PFR request, persisted on the
 * document row (schema v10). Everything else on the request is derivable from the row itself.
 */
export interface PersistedRequestInput {
  items: IssueItemInput[];
  payments: IssuePaymentInput[];
  cashier?: string;
  referentDocumentDT?: string;
}

export interface IssueItemInput {
  name: string;
  /** Serbia currently taxes each item at a single rate, hence a single label. */
  taxLabel: string;
  totalAmountMinor: number;
  unitPriceMinor: number;
  quantity: number;
}

export interface IssuePaymentInput {
  amountMinor: number;
  paymentType: PaymentType;
}

export interface IssueInput {
  tenantId?: string;
  locationId?: string;
  orderId: string;
  totalAmountMinor: number;
  items: IssueItemInput[];
  payments: IssuePaymentInput[];
  transactionType?: TransactionType;
  invoiceType?: InvoiceType;
  cashier?: string;
  /** Required when transactionType = 'Refund' or invoiceType = 'Copy'. */
  referentDocumentNumber?: string;
  referentDocumentDT?: string;
}

export interface FiscalizationServiceOptions {
  maxAttempts?: number;
  pollIntervalMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  batchSize?: number;
  /** Override provider resolution entirely (tests). Defaults to resolving per fiscal_profiles.provider. */
  provider?: FiscalizationProvider;
}

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_BASE_BACKOFF_MS = 3000;
const DEFAULT_MAX_BACKOFF_MS = 120000;
const DEFAULT_BATCH_SIZE = 5;

function minorToDecimal(minor: number): number {
  return Math.round(minor) / 100;
}

export class FiscalizationService {
  private readonly db: Database.Database;
  private readonly logger: Logger;
  private readonly maxAttempts: number;
  private readonly pollIntervalMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly batchSize: number;
  private readonly explicitProvider: FiscalizationProvider | undefined;
  private readonly providerCache = new Map<
    string,
    { kind: FiscalProfileRow['provider']; provider: FiscalizationProvider }
  >();
  private intervalId: NodeJS.Timeout | null = null;
  private running = false;
  private ticking = false;

  constructor(db: Database.Database, logger: Logger, options: FiscalizationServiceOptions = {}) {
    this.db = db;
    this.logger = logger;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    this.explicitProvider = options.provider;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.intervalId = setInterval(() => {
      void inFlightWork.track('fiscalization', this.tick());
    }, this.pollIntervalMs);
    if (typeof this.intervalId.unref === 'function') {
      this.intervalId.unref();
    }
    this.logger.info('Fiscalization worker started');
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.logger.info('Fiscalization worker stopped');
  }

  /**
   * Issue (or return the existing) fiscal document for this order. Idempotent by
   * (tenant, location, order_id, transaction_type) via a partial unique index -- callers that
   * retry after a network error or timeout will always get back the same document instead of
   * ever risking a second real fiscal invoice.
   *
   * Attempts delivery once, synchronously, so the caller can show the invoice number
   * immediately in the common case. On failure the document is left `failed_retryable` (or
   * `failed_terminal`) for the background tick() to retry -- issuance failure never rolls back
   * or blocks the payment that already completed.
   */
  async issue(input: IssueInput): Promise<FiscalDocumentRow> {
    const tenantId = input.tenantId ?? '';
    const locationId = input.locationId ?? '';
    const transactionType = input.transactionType ?? 'Sale';
    const invoiceType = input.invoiceType ?? 'Normal';

    if (invoiceType !== 'Copy') {
      const existing = this.findOriginal(tenantId, locationId, input.orderId, transactionType);
      if (existing) {
        this.logger.info(
          { documentId: existing.id, orderId: input.orderId },
          'Fiscal document already exists for order (idempotent issue); returning existing document'
        );
        return existing;
      }
    }

    const id = randomUUID().replace(/-/g, ''); // 32 hex chars -- also the PFR RequestId
    // Persisted in the SAME statement that creates the document: a crash between the two
    // would leave a pending document that can never be faithfully retried.
    const requestPayloadJson = JSON.stringify({
      items: input.items,
      payments: input.payments,
      cashier: input.cashier,
      referentDocumentDT: input.referentDocumentDT,
    } satisfies PersistedRequestInput);

    try {
      this.db
        .prepare(
          `INSERT INTO fiscal_documents (
             id, tenant_id, location_id, order_id, invoice_type, transaction_type,
             total_amount_minor, referent_document_number, request_payload, status, attempt_count
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0)`
        )
        .run(
          id,
          tenantId,
          locationId,
          input.orderId,
          invoiceType,
          transactionType,
          input.totalAmountMinor,
          input.referentDocumentNumber ?? null,
          requestPayloadJson
        );
    } catch {
      const winner = this.findOriginal(tenantId, locationId, input.orderId, transactionType);
      if (winner) return winner;
      throw new Error('Failed to create fiscal document');
    }

    await this.attemptById(id);

    const created = this.getById(id);
    if (!created) throw new Error('Failed to read back fiscal document');
    return created;
  }

  /**
   * Reads back the persisted IssueInput snapshot for a document. Returns null for rows
   * created before schema v10 (or with unparseable JSON) -- those cannot be faithfully
   * retried and must fail loudly rather than be reconstructed by guesswork.
   */
  private loadRequestInput(doc: FiscalDocumentRow): PersistedRequestInput | null {
    if (!doc.request_payload) return null;
    try {
      const parsed = JSON.parse(doc.request_payload) as PersistedRequestInput;
      if (!Array.isArray(parsed.items) || !Array.isArray(parsed.payments)) return null;
      if (parsed.items.length === 0 || parsed.payments.length === 0) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  private findOriginal(
    tenantId: string,
    locationId: string,
    orderId: string,
    transactionType: TransactionType
  ): FiscalDocumentRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM fiscal_documents
         WHERE tenant_id = ? AND location_id = ? AND order_id = ? AND transaction_type = ?
           AND invoice_type != 'Copy'`
      )
      .get(tenantId, locationId, orderId, transactionType) as FiscalDocumentRow | undefined;
    return row ?? null;
  }

  getById(id: string): FiscalDocumentRow | null {
    const row = this.db.prepare('SELECT * FROM fiscal_documents WHERE id = ?').get(id) as
      FiscalDocumentRow | undefined;
    return row ?? null;
  }

  getActiveProfile(tenantId: string, locationId: string): FiscalProfileRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM fiscal_profiles WHERE tenant_id = ? AND location_id = ? AND active = 1 LIMIT 1`
      )
      .get(tenantId, locationId) as FiscalProfileRow | undefined;
    return row ?? null;
  }

  /**
   * Persists a fiscal profile. `profile.api_key_ref` must be a REFERENCE (an environment
   * variable NAME) -- never the raw secret value. The raw key itself is never written to
   * this SQLite row (Phase 5 spec §49-51); see HttpFiscalizationProvider for how the ref is
   * resolved to the real value from process.env at call time.
   */
  upsertProfile(profile: Omit<FiscalProfileRow, 'created_at' | 'updated_at'>): FiscalProfileRow {
    this.db
      .prepare(
        `INSERT INTO fiscal_profiles (id, tenant_id, location_id, provider, base_url, api_key_ref, pfr_type, business_name, tin, active, fiscal_compliance_mode)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           provider = excluded.provider, base_url = excluded.base_url, api_key_ref = excluded.api_key_ref,
           pfr_type = excluded.pfr_type, business_name = excluded.business_name, tin = excluded.tin,
           active = excluded.active, fiscal_compliance_mode = excluded.fiscal_compliance_mode,
           updated_at = datetime('now')`
      )
      .run(
        profile.id,
        profile.tenant_id,
        profile.location_id,
        profile.provider,
        profile.base_url,
        profile.api_key_ref,
        profile.pfr_type,
        profile.business_name,
        profile.tin,
        profile.active,
        // Fail closed (schema v11): an omitted mode means "not configured", and the not-
        // configured state must be the BLOCKING one for a legally-mandated receipt.
        profile.fiscal_compliance_mode ?? 'required'
      );
    // Evict the memoised provider instance: base_url / api_key_ref / provider may all have
    // changed, and a stale instance would keep talking to the old backend (or keep issuing
    // MOCK- invoices after a switch to real fiscalization) until the process restarted.
    this.providerCache.delete(profile.id);
    const row = this.db
      .prepare('SELECT * FROM fiscal_profiles WHERE id = ?')
      .get(profile.id) as FiscalProfileRow;
    return row;
  }

  listProfiles(tenantId?: string, locationId?: string): FiscalProfileRow[] {
    if (tenantId && locationId) {
      return this.db
        .prepare(
          `SELECT * FROM fiscal_profiles WHERE tenant_id = ? AND location_id = ? ORDER BY created_at ASC`
        )
        .all(tenantId, locationId) as FiscalProfileRow[];
    }
    return this.db
      .prepare(`SELECT * FROM fiscal_profiles ORDER BY created_at ASC`)
      .all() as FiscalProfileRow[];
  }

  /**
   * Resolves (and memoises) the provider instance for a profile.
   *
   * The cache is keyed by profile id AND validated against the profile's CURRENT `provider`
   * value: switching a location from 'mock' to 'http' (or back) must take effect immediately,
   * without a gateway restart. Caching on id alone meant a location switched to real
   * fiscalization silently kept issuing fake `MOCK-` invoices until the process was
   * restarted -- unacceptable on a system whose purpose is legally-mandated invoice issuance.
   * `upsertProfile()` additionally evicts the entry, so this check is belt-and-braces for
   * profiles mutated by any other writer.
   */
  private resolveProvider(profile: FiscalProfileRow): FiscalizationProvider {
    if (this.explicitProvider) return this.explicitProvider;
    const cached = this.providerCache.get(profile.id);
    if (cached && cached.kind === profile.provider) return cached.provider;
    const provider =
      profile.provider === 'http'
        ? new HttpFiscalizationProvider()
        : new MockFiscalizationProvider();
    this.providerCache.set(profile.id, { kind: profile.provider, provider });
    return provider;
  }

  /** One worker tick: pick up due pending/failed_retryable documents and attempt delivery. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const nowIso = new Date().toISOString();
      const due = this.db
        .prepare(
          `SELECT * FROM fiscal_documents
           WHERE status = 'pending'
              OR (status = 'failed_retryable' AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
           ORDER BY created_at ASC
           LIMIT ?`
        )
        .all(nowIso, this.batchSize) as FiscalDocumentRow[];

      for (const doc of due) {
        await this.attemptById(doc.id);
      }
    } catch (error) {
      this.logger.error({ err: error }, 'Fiscalization tick failed');
    } finally {
      this.ticking = false;
    }
  }

  private async attemptById(id: string): Promise<void> {
    const doc = this.getById(id);
    if (!doc) return;

    const profile = this.getActiveProfile(doc.tenant_id, doc.location_id);
    const attemptCount = doc.attempt_count + 1;

    if (!profile) {
      this.recordAttempt(
        doc.id,
        attemptCount,
        doc.request_payload ?? '{}',
        null,
        'FISCAL_PROFILE_NOT_CONFIGURED'
      );
      this.fail(doc.id, attemptCount, 'FISCAL_PROFILE_NOT_CONFIGURED', false);
      return;
    }

    const input = this.loadRequestInput(doc);
    if (!input) {
      // No faithful request can be rebuilt. Fail TERMINALLY and loudly instead of submitting
      // a fabricated item breakdown / payment type to the tax authority.
      this.recordAttempt(
        doc.id,
        attemptCount,
        doc.request_payload ?? '{}',
        null,
        'FISCAL_REQUEST_PAYLOAD_UNAVAILABLE'
      );
      this.fail(doc.id, attemptCount, 'FISCAL_REQUEST_PAYLOAD_UNAVAILABLE', false);
      this.logger.error(
        { documentId: doc.id, orderId: doc.order_id },
        'Fiscal document has no persisted request payload (pre-v10 row or corrupted JSON); manual intervention required — refusing to submit a fabricated invoice to the PFR'
      );
      return;
    }
    const request = this.buildRequest(doc, input);
    const requestJson = JSON.stringify(request);

    try {
      const provider = this.resolveProvider(profile);
      const result = await provider.issueInvoice(profile, request);
      this.recordAttempt(doc.id, attemptCount, requestJson, 200, null);
      this.succeed(doc.id, result);
      this.enqueueOutboxEvent(doc);
    } catch (error) {
      const err =
        error instanceof FiscalProviderError
          ? error
          : new FiscalProviderError(
              error instanceof Error ? error.message : 'Unknown fiscal error',
              true
            );
      this.recordAttempt(doc.id, attemptCount, requestJson, err.httpStatus ?? null, err.message);
      this.fail(doc.id, attemptCount, err.message, err.retryable);
    }
  }

  /**
   * Builds the PFR invoice request from the document row plus its persisted request payload
   * (schema v10). Because the payload is written in the same INSERT that creates the document,
   * a retry picked up by tick() after a process restart rebuilds the SAME request -- the real
   * item breakdown and the real payment types.
   *
   * There is deliberately NO synthetic fallback: an earlier version fabricated a single line
   * item named `Order <id>` with a hardcoded `Cash` payment type, which silently reported a
   * wrong payment method and a wrong (differently-taxed) item breakdown to the tax authority.
   * Callers must handle a missing payload by failing the document -- see attemptById.
   */
  private buildRequest(doc: FiscalDocumentRow, input: PersistedRequestInput): FiscalInvoiceRequest {
    return {
      requestId: doc.id,
      invoiceType: doc.invoice_type,
      transactionType: doc.transaction_type,
      cashier: input.cashier,
      referentDocumentNumber: doc.referent_document_number ?? undefined,
      referentDocumentDT: input.referentDocumentDT,
      items: input.items.map((item) => ({
        name: item.name,
        labels: [item.taxLabel],
        totalAmount: minorToDecimal(item.totalAmountMinor),
        unitPrice: minorToDecimal(item.unitPriceMinor),
        quantity: item.quantity,
      })),
      payment: input.payments.map((p) => ({
        amount: minorToDecimal(p.amountMinor),
        paymentType: p.paymentType,
      })),
    };
  }

  private recordAttempt(
    documentId: string,
    attemptCount: number,
    requestPayload: string,
    httpStatus: number | null,
    errorMessage: string | null
  ): void {
    this.db
      .prepare(
        `INSERT INTO fiscal_attempts (id, fiscal_document_id, attempt_count, request_payload, http_status, error_message, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`
      )
      .run(randomUUID(), documentId, attemptCount, requestPayload, httpStatus, errorMessage);
  }

  private succeed(
    documentId: string,
    result: Awaited<ReturnType<FiscalizationProvider['issueInvoice']>>
  ): void {
    this.db
      .prepare(
        `UPDATE fiscal_documents SET
           status = 'succeeded', invoice_number = ?, verification_url = ?, qr_code_base64 = ?,
           signature = ?, tax_items = ?, invoice_image_base64 = ?, sdc_date_time = ?,
           attempt_count = attempt_count + 1, last_error = NULL, next_attempt_at = NULL,
           completed_at = datetime('now')
         WHERE id = ?`
      )
      .run(
        result.invoiceNumber,
        result.verificationUrl,
        result.qrCodeBase64,
        result.signature,
        JSON.stringify(result.taxItems),
        result.invoiceImageBase64,
        result.sdcDateTime,
        documentId
      );
    this.logger.info({ documentId, invoiceNumber: result.invoiceNumber }, 'Fiscal document issued');
  }

  private fail(
    documentId: string,
    attemptCount: number,
    errorMessage: string,
    retryable: boolean
  ): void {
    const terminal = !retryable || attemptCount >= this.maxAttempts;
    if (terminal) {
      this.db
        .prepare(
          `UPDATE fiscal_documents SET status = 'failed_terminal', attempt_count = ?, last_error = ?, next_attempt_at = NULL WHERE id = ?`
        )
        .run(attemptCount, errorMessage, documentId);
      this.logger.error(
        { documentId, attemptCount, error: errorMessage },
        'Fiscal document failed terminally'
      );
      return;
    }

    const backoffMs = Math.min(
      this.baseBackoffMs * Math.pow(2, attemptCount - 1),
      this.maxBackoffMs
    );
    const nextAttemptAt = new Date(Date.now() + backoffMs).toISOString();
    this.db
      .prepare(
        `UPDATE fiscal_documents SET status = 'failed_retryable', attempt_count = ?, last_error = ?, next_attempt_at = ? WHERE id = ?`
      )
      .run(attemptCount, errorMessage, nextAttemptAt, documentId);
    this.logger.warn(
      { documentId, attemptCount, error: errorMessage, nextAttemptAt },
      'Fiscal document failed, will retry'
    );
  }

  /** Reports a succeeded fiscal document to cloud-api via the existing outbox sync path. */
  private enqueueOutboxEvent(doc: FiscalDocumentRow): void {
    const fresh = this.getById(doc.id);
    if (!fresh) return;
    this.db
      .prepare(
        `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
         VALUES (?, 'fiscal_document', ?, 'fiscal.document.created', ?)`
      )
      .run(randomUUID(), fresh.id, JSON.stringify(fresh));
  }
}
