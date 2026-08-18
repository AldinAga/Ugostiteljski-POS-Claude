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
  created_at: string;
  completed_at: string | null;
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
  private readonly providerCache = new Map<string, FiscalizationProvider>();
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
      void this.tick();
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
          'Fiscal document already exists for order (idempotent issue); returning existing document',
        );
        return existing;
      }
    }

    const id = randomUUID().replace(/-/g, ''); // 32 hex chars -- also the PFR RequestId
    const itemsJson = JSON.stringify(input.items);
    const paymentsJson = JSON.stringify(input.payments);

    try {
      this.db
        .prepare(
          `INSERT INTO fiscal_documents (
             id, tenant_id, location_id, order_id, invoice_type, transaction_type,
             total_amount_minor, referent_document_number, status, attempt_count
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0)`,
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
        );
    } catch {
      const winner = this.findOriginal(tenantId, locationId, input.orderId, transactionType);
      if (winner) return winner;
      throw new Error('Failed to create fiscal document');
    }

    // Stash the raw items/payments alongside the document only for the duration of the first
    // attempt (not persisted as columns -- attempt rows keep the audit trail of what was sent).
    this.pendingInput.set(id, { ...input, transactionType, invoiceType, itemsJson, paymentsJson });

    await this.attemptById(id);

    const created = this.getById(id);
    if (!created) throw new Error('Failed to read back fiscal document');
    return created;
  }

  private pendingInput = new Map<
    string,
    IssueInput & { itemsJson: string; paymentsJson: string }
  >();

  private findOriginal(
    tenantId: string,
    locationId: string,
    orderId: string,
    transactionType: TransactionType,
  ): FiscalDocumentRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM fiscal_documents
         WHERE tenant_id = ? AND location_id = ? AND order_id = ? AND transaction_type = ?
           AND invoice_type != 'Copy'`,
      )
      .get(tenantId, locationId, orderId, transactionType) as FiscalDocumentRow | undefined;
    return row ?? null;
  }

  getById(id: string): FiscalDocumentRow | null {
    const row = this.db.prepare('SELECT * FROM fiscal_documents WHERE id = ?').get(id) as
      | FiscalDocumentRow
      | undefined;
    return row ?? null;
  }

  getActiveProfile(tenantId: string, locationId: string): FiscalProfileRow | null {
    const row = this.db
      .prepare(`SELECT * FROM fiscal_profiles WHERE tenant_id = ? AND location_id = ? AND active = 1 LIMIT 1`)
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
           updated_at = datetime('now')`,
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
        profile.fiscal_compliance_mode ?? 'optional',
      );
    const row = this.db.prepare('SELECT * FROM fiscal_profiles WHERE id = ?').get(profile.id) as FiscalProfileRow;
    return row;
  }

  listProfiles(tenantId?: string, locationId?: string): FiscalProfileRow[] {
    if (tenantId && locationId) {
      return this.db
        .prepare(`SELECT * FROM fiscal_profiles WHERE tenant_id = ? AND location_id = ? ORDER BY created_at ASC`)
        .all(tenantId, locationId) as FiscalProfileRow[];
    }
    return this.db.prepare(`SELECT * FROM fiscal_profiles ORDER BY created_at ASC`).all() as FiscalProfileRow[];
  }

  private resolveProvider(profile: FiscalProfileRow): FiscalizationProvider {
    if (this.explicitProvider) return this.explicitProvider;
    const cached = this.providerCache.get(profile.id);
    if (cached) return cached;
    const provider =
      profile.provider === 'http' ? new HttpFiscalizationProvider() : new MockFiscalizationProvider();
    this.providerCache.set(profile.id, provider);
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
           LIMIT ?`,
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
      this.recordAttempt(doc.id, attemptCount, this.pendingInput.get(id)?.itemsJson ?? '{}', null, 'FISCAL_PROFILE_NOT_CONFIGURED');
      this.fail(doc.id, attemptCount, 'FISCAL_PROFILE_NOT_CONFIGURED', false);
      return;
    }

    const input = this.pendingInput.get(id);
    const request = this.buildRequest(doc, input);
    const requestJson = JSON.stringify(request);

    try {
      const provider = this.resolveProvider(profile);
      const result = await provider.issueInvoice(profile, request);
      this.recordAttempt(doc.id, attemptCount, requestJson, 200, null);
      this.succeed(doc.id, result);
      this.enqueueOutboxEvent(doc);
      this.pendingInput.delete(id);
    } catch (error) {
      const err =
        error instanceof FiscalProviderError
          ? error
          : new FiscalProviderError(error instanceof Error ? error.message : 'Unknown fiscal error', true);
      this.recordAttempt(doc.id, attemptCount, requestJson, err.httpStatus ?? null, err.message);
      this.fail(doc.id, attemptCount, err.message, err.retryable);
    }
  }

  /**
   * Reconstructs the invoice request from the document row when the in-memory pendingInput
   * (set only during the same-process issue() call) is unavailable -- e.g. a retry picked up
   * by tick() after a process restart. In that case we can only retry with what's durably
   * stored on the document row itself (no full item list survives a restart mid-flight), so we
   * fall back to a single synthetic line item carrying the total. This is a known limitation:
   * a full-fidelity crash-safe retry would require persisting the item list on the row, which
   * is deferred (see design doc's "out of scope" list) since orders/payments already remain
   * the source of truth for what was sold.
   */
  private buildRequest(doc: FiscalDocumentRow, input: (IssueInput & { itemsJson: string; paymentsJson: string }) | undefined): FiscalInvoiceRequest {
    const amount = minorToDecimal(doc.total_amount_minor);
    if (input) {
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
        payment: input.payments.map((p) => ({ amount: minorToDecimal(p.amountMinor), paymentType: p.paymentType })),
      };
    }
    return {
      requestId: doc.id,
      invoiceType: doc.invoice_type,
      transactionType: doc.transaction_type,
      referentDocumentNumber: doc.referent_document_number ?? undefined,
      items: [{ name: `Order ${doc.order_id}`, labels: ['Đ'], totalAmount: amount, unitPrice: amount, quantity: 1 }],
      payment: [{ amount, paymentType: 'Cash' }],
    };
  }

  private recordAttempt(
    documentId: string,
    attemptCount: number,
    requestPayload: string,
    httpStatus: number | null,
    errorMessage: string | null,
  ): void {
    this.db
      .prepare(
        `INSERT INTO fiscal_attempts (id, fiscal_document_id, attempt_count, request_payload, http_status, error_message, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`,
      )
      .run(randomUUID(), documentId, attemptCount, requestPayload, httpStatus, errorMessage);
  }

  private succeed(
    documentId: string,
    result: Awaited<ReturnType<FiscalizationProvider['issueInvoice']>>,
  ): void {
    this.db
      .prepare(
        `UPDATE fiscal_documents SET
           status = 'succeeded', invoice_number = ?, verification_url = ?, qr_code_base64 = ?,
           signature = ?, tax_items = ?, invoice_image_base64 = ?, sdc_date_time = ?,
           attempt_count = attempt_count + 1, last_error = NULL, next_attempt_at = NULL,
           completed_at = datetime('now')
         WHERE id = ?`,
      )
      .run(
        result.invoiceNumber,
        result.verificationUrl,
        result.qrCodeBase64,
        result.signature,
        JSON.stringify(result.taxItems),
        result.invoiceImageBase64,
        result.sdcDateTime,
        documentId,
      );
    this.logger.info({ documentId, invoiceNumber: result.invoiceNumber }, 'Fiscal document issued');
  }

  private fail(documentId: string, attemptCount: number, errorMessage: string, retryable: boolean): void {
    const terminal = !retryable || attemptCount >= this.maxAttempts;
    if (terminal) {
      this.db
        .prepare(
          `UPDATE fiscal_documents SET status = 'failed_terminal', attempt_count = ?, last_error = ?, next_attempt_at = NULL WHERE id = ?`,
        )
        .run(attemptCount, errorMessage, documentId);
      this.pendingInput.delete(documentId);
      this.logger.error({ documentId, attemptCount, error: errorMessage }, 'Fiscal document failed terminally');
      return;
    }

    const backoffMs = Math.min(this.baseBackoffMs * Math.pow(2, attemptCount - 1), this.maxBackoffMs);
    const nextAttemptAt = new Date(Date.now() + backoffMs).toISOString();
    this.db
      .prepare(
        `UPDATE fiscal_documents SET status = 'failed_retryable', attempt_count = ?, last_error = ?, next_attempt_at = ? WHERE id = ?`,
      )
      .run(attemptCount, errorMessage, nextAttemptAt, documentId);
    this.logger.warn({ documentId, attemptCount, error: errorMessage, nextAttemptAt }, 'Fiscal document failed, will retry');
  }

  /** Reports a succeeded fiscal document to cloud-api via the existing outbox sync path. */
  private enqueueOutboxEvent(doc: FiscalDocumentRow): void {
    const fresh = this.getById(doc.id);
    if (!fresh) return;
    this.db
      .prepare(
        `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
         VALUES (?, 'fiscal_document', ?, 'fiscal.document.created', ?)`,
      )
      .run(randomUUID(), fresh.id, JSON.stringify(fresh));
  }
}
