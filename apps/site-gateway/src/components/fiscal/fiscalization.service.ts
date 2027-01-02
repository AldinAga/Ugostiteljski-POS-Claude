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
import {
  buildInvoiceRequest,
  DEFAULT_COMPLIANCE_MODE,
  DEFAULT_RETRY_POLICY,
  isFiscalProviderError,
  isOncePerOrder,
  newRequestId,
  parseIssuePayload,
  retryDecision,
  serializeIssuePayload,
  type FiscalDocumentStatus,
  type IssueItemInput,
  type IssuePayload as PersistedRequestInput,
  type IssuePaymentInput,
  type RetryPolicy,
} from '@platform/fiscal-rs';
import type Database from 'better-sqlite3';
import type { Logger } from '../../core/logger.js';
import type {
  FiscalizationProvider,
  FiscalProfileRow,
  InvoiceType,
  TransactionType,
  PaymentType,
} from './types.js';
import { FiscalProviderError } from './types.js';
import { MockFiscalizationProvider } from './mock-provider.js';
import { HttpFiscalizationProvider } from './http-provider.js';
import { FiscalLocationState, FiscalModeUnconfirmedError } from './fiscal-location-state.js';
import { lookupFiscalProfile } from './fiscal-profile-lookup.js';

/** How often a document waiting for the cloud's demo/live answer is looked at again (= the pull interval). */
const MODE_HOLD_DELAY_MS = 60_000;
import { inFlightWork } from '../../core/in-flight.js';

/** local_config key the hard lock stores its start time under (a test pins it to hard-lock.ts). */
const HARD_LOCK_LOCKED_AT_KEY = 'hard_lock_locked_at';
const HARD_LOCK_LAST_UNLOCKED_KEY = 'hard_lock_last_unlocked_at';
/** How recent "last seen unlocked" must be for a failed live read to count as unlocked. */
const LAST_UNLOCKED_FRESH_MS = 10 * 60 * 1000;
const MIN_PLAUSIBLE_LOCK_MS = Date.UTC(2020, 0, 1);

// Keep the revision advancing even when two changes land in one clock tick or the clock moves back.
const NEXT_PROFILE_UPDATED_AT = `MAX(strftime('%Y-%m-%d %H:%M:%f', 'now'),
  COALESCE(strftime('%Y-%m-%d %H:%M:%f', updated_at, '+0.001 seconds'), ''))`;

/** Only the environment variable's name belongs in a profile or its change record. */
export function isFiscalApiKeyRef(value: string): boolean {
  return /^[A-Z][A-Z0-9_]{0,127}$/.test(value);
}

export function isPlainHttpUrl(value: string): boolean {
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

// Moved to @platform/fiscal-rs; re-exported so existing importers keep their paths.
export type { FiscalDocumentStatus, IssueItemInput, IssuePaymentInput, PersistedRequestInput };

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
  /** JSON PersistedRequestInput -- see buildInvoiceRequest / schema.sql. Null only for pre-v10 rows. */
  request_payload: string | null;
  /** JSON [{paymentType, amountMinor}]; null = unknown tender (rows older than schema v25). */
  payments: string | null;
  /** 'fiscal' = a real receipt; 'training' = a marked test document that never reaches a real PFR. */
  receipt_kind: 'fiscal' | 'training';
  created_at: string;
  completed_at: string | null;
}

/** One tender line as it travels to the till and the cloud. */
export interface FiscalTender {
  paymentType: PaymentType;
  amountMinor: number;
}

function serializeTender(payments: IssuePaymentInput[]): string {
  return JSON.stringify(
    payments.map((p) => ({ paymentType: p.paymentType, amountMinor: p.amountMinor }))
  );
}

/** The stored tender, or null when unknown; never a guess. */
export function parseTender(raw: string | null): FiscalTender[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? (parsed as FiscalTender[]) : null;
  } catch {
    return null;
  }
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
  /**
   * How many MORE times a receipt is tried, OUTAGE_RETRY_MS apart, after `maxAttempts` failures that
   * all say "the PFR could not be reached or answered" (a retryable error). The first attempts are a
   * quick burst for a blip; this tail is what a restaurant with the PFR box switched off for the
   * evening needs, so the receipt is issued when the box returns instead of being given up on after
   * 45 s. A rejection (never retryable) is still terminal at once. Default 288 (24 h); 0 = the old
   * behaviour, give up after `maxAttempts`. Counted in attempts, not wall time, so it does not
   * depend on the clock.
   */
  outageRetries?: number;
  batchSize?: number;
  /** Override provider resolution entirely (tests). Defaults to resolving per fiscal_profiles.provider. */
  provider?: FiscalizationProvider;
  /** An identical Copy inside this window is reused instead of issued again. Default 30 s. */
  copyDedupeWindowSeconds?: number;
  /**
   * True on a real restaurant's gateway. A 'mock' profile there must not issue MOCK- documents
   * for a location the cloud confirmed live. Off by default, so staging keeps using mock.
   */
  production?: boolean;
  /**
   * True while the location is in training mode: new documents are then marked 'training' and go
   * to the mock provider only. Default: never.
   */
  isTraining?: (tenantId: string, locationId: string) => boolean;
  /** The hard-lock state, read on each worker tick only to log and report the draining. */
  lockState?: () => Promise<FiscalLockState>;
  /** How long the background lock read may take before /health says the state is unknown. */
  lockNoteTimeoutMs?: number;
  /** How long issue() waits for the lock state before it uses the last one it read. Default 5 s. */
  lockStateTimeoutMs?: number;
  /**
   * The clock the lock fallback compares "last seen unlocked" with. It must be the same clock the
   * hard lock writes that row with (the trusted clock); default is the local clock.
   */
  now?: () => Date;
  /** When true and no lockState is given, issue() refuses instead of treating the gateway as unlocked. */
  lockStateRequired?: boolean;
}

const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_BATCH_SIZE = 5;
const DEFAULT_COPY_DEDUPE_SECONDS = 30;
/** After the quick burst, an unreachable PFR is retried this often (see `outageRetries`). */
const OUTAGE_RETRY_MS = 5 * 60 * 1000;
const DEFAULT_OUTAGE_RETRIES = 288;

/** A document retried this many times, or waiting this long, means the PFR is down, not slow. */
const OUTAGE_AFTER_ATTEMPTS = 3;
const OUTAGE_AFTER_MS = 5 * 60 * 1000;
/** A document that gave up keeps the queue degraded for a day: it is a receipt nobody will send. */
const FAILED_TERMINAL_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * last_error prefix of a document whose payment was voided while an earlier attempt may already
 * have been taken by the PFR: it is not "never issued", a person must check the PFR first.
 */
export const PFR_CHECK_ERROR = 'PAYMENT_VOIDED_CHECK_PFR';

export interface FiscalScope {
  tenantId: string;
  locationId: string;
}

/** The PFR outage picture for /health and for the till (see FiscalizationService.queueStatus). */
export interface FiscalQueueStatus {
  waiting: number;
  failedTerminal: number;
  /**
   * Receipts whose payment was voided after an attempt that may have reached the PFR: not counted in
   * failedTerminal (the cloud was not told "never issued"), but the operator must check the PFR.
   * Same 24 h window as failedTerminal, counted from the moment it was parked.
   */
  needsPfrCheck: number;
  oldestWaitingSince?: string;
  /** A category, never the PFR's own message. */
  lastError?: 'timeout' | 'no_connection' | 'rejected' | 'other';
  /** Receipts are waiting for the PFR and it has been long enough to call it an outage. */
  outage: boolean;
  /** An outage, or a receipt gave up in the last 24 hours. */
  degraded: boolean;
}

/**
 * Reduces a stored error message to a category that is safe to publish. The PFR's own text can
 * carry device and tax-number details, so none of it leaves the gateway through these fields.
 */
export function classifyFiscalError(message: string): NonNullable<FiscalQueueStatus['lastError']> {
  const m = message.toLowerCase();
  if (/timeout|timed out|abort/.test(m)) return 'timeout';
  if (
    /econnrefused|econnreset|enotfound|ehostunreach|fetch failed|network|socket|nedostupan/.test(m)
  )
    return 'no_connection';
  if (/http 4\d\d|rejected|odbij|invalid|not_configured|payload_unavailable/.test(m))
    return 'rejected';
  return 'other';
}

/** A closed real bill that never got its fiscal receipt (see listUnfiscalized). */
export interface UnfiscalizedBill {
  orderId: string;
  tableId: string | null;
  closedAt: string;
  totalMinor: number;
}

/** A document as listed for the till: no image, QR or request payload. */
export interface FiscalDocumentSummary {
  id: string;
  order_id: string;
  invoice_type: InvoiceType;
  transaction_type: TransactionType;
  status: FiscalDocumentStatus;
  invoice_number: string | null;
  sdc_date_time: string | null;
  total_amount_minor: number;
  referent_document_number: string | null;
  last_error: string | null;
  created_at: string;
  completed_at: string | null;
  /** How the document was paid; null when unknown (the till must not assume cash). */
  payments: FiscalTender[] | null;
  refundedBy: string | null;
  /** The PFR may have issued this receipt although the till never saw it: check the PFR, do not say "not issued". */
  needsPfrCheck: boolean;
}

/** The verified employee (from the cloud-signed assertion) who performs a storno or a copy. */
export interface FiscalEmployee {
  employeeId: string;
  assertion: string;
  /** Who approved a storno with a supervisor PIN, and the verified raw approval token. */
  approval?: { approverId: string; assertion: string };
}

export type FlowResult =
  | { kind: 'document'; document: FiscalDocumentRow }
  | { kind: 'not_found' }
  | { kind: 'refused'; code: string; message: string; refundedBy?: string };

function refused(code: string, message: string, extra: { refundedBy?: string } = {}): FlowResult {
  return { kind: 'refused', code, message, ...extra };
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === 'SQLITE_CONSTRAINT_UNIQUE';
}

/**
 * An Advance lives in its own order-key namespace. It is a Sale, and the once-per-order index is
 * keyed on (order, transaction_type), so an advance stored under the real order id would be
 * handed back as "the final invoice" when the Normal Sale for that order is issued later. The
 * same orderId sent again is a retry of the same advance; the till sends a fresh id per advance.
 */
/** The order id the cloud knows: the stored key minus the advance: namespace. */
function realOrderId(orderKey: string): string {
  return orderKey.startsWith('advance:') ? orderKey.slice('advance:'.length) : orderKey;
}

function orderKeyFor(invoiceType: InvoiceType, orderId: string): string {
  return invoiceType === 'Advance' && !orderId.startsWith('advance:')
    ? `advance:${orderId}`
    : orderId;
}

/** What the hard lock tells the fiscal side. `lockedAt` is when the lock began (ISO). */
export interface FiscalLockState {
  isLocked: boolean;
  reasonCode?: string;
  lockedAt?: string;
  /** Same field as HardLockState.plainExpiry: how a till tells an expiry from a cancelled subscription. */
  plainExpiry?: boolean;
}

/**
 * A new fiscal document was refused because the gateway is hard-locked. Only a sale that was
 * already accepted before the lock may still get its receipt (the guest holds it), so the route
 * answers 423 for everything else, in the same shape as the hard-lock middleware.
 */
export class FiscalLockedError extends Error {
  constructor(
    readonly reasonCode: string | undefined,
    readonly why: string,
    readonly plainExpiry?: boolean
  ) {
    super(`Fiscal document refused while the gateway is locked: ${why}`);
  }
}

/**
 * The hard-lock state could not be read and nothing stored says the gateway is unlocked. This is
 * not a decision that the gateway is locked: the route answers 503 (try again) with its own code,
 * never the final 423, so a till does not treat a few seconds after a restart as a refused sale.
 */
export class FiscalLockStateUnknownError extends Error {
  constructor(readonly why: string) {
    super(`Fiscal document not issued, the hard-lock state is unknown: ${why}`);
  }
}

/** A SQLite datetime('now') value has no zone and is UTC; an ISO value carries its own. */
function toEpochMs(value: string): number {
  const iso = /[zZ]|[+-]\d{2}:?\d{2}$/.test(value) ? value : `${value.replace(' ', 'T')}Z`;
  return Date.parse(iso);
}
/** A profile id that is already used by another tenant or location. */
export class FiscalProfileOwnershipError extends Error {
  constructor(readonly profileId: string) {
    super(`Fiscal profile ${profileId} belongs to another tenant or location`);
  }
}

export class FiscalProfileConflictError extends Error {
  constructor() {
    super('Fiscal profile changed since it was read');
  }
}

export class FiscalizationService {
  private readonly db: Database.Database;
  private readonly logger: Logger;
  private readonly retryPolicy: RetryPolicy;
  private readonly isTraining?: (tenantId: string, locationId: string) => boolean;
  private readonly outageRetries: number;
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private readonly explicitProvider: FiscalizationProvider | undefined;
  private readonly copyDedupeWindowSeconds: number;
  private readonly production: boolean;
  private readonly lockState?: () => Promise<FiscalLockState>;
  private readonly lockStateTimeoutMs: number;
  private readonly lockStateRequired: boolean;
  private readonly now: () => Date;
  private readonly lockNoteTimeoutMs: number;
  private drain: { locked: boolean; reasonCode?: string; unknown?: boolean } = { locked: false };
  private lockNote: Promise<void> | null = null;
  private drainWarned: string | null = null;
  /** True once this outage has been logged, so a long one is one error line, not one per tick. */
  private outageLogged = false;
  private readonly providerCache = new Map<
    string,
    { kind: FiscalProfileRow['provider']; provider: FiscalizationProvider }
  >();
  private readonly locationState: FiscalLocationState;
  private forcedMock: FiscalizationProvider | undefined;
  private readonly forcedWarned = new Map<string, string>();
  private intervalId: NodeJS.Timeout | null = null;
  private running = false;
  private ticking = false;

  constructor(db: Database.Database, logger: Logger, options: FiscalizationServiceOptions = {}) {
    this.db = db;
    this.logger = logger;
    this.locationState = new FiscalLocationState(db);
    this.retryPolicy = {
      maxAttempts: options.maxAttempts ?? DEFAULT_RETRY_POLICY.maxAttempts,
      baseBackoffMs: options.baseBackoffMs ?? DEFAULT_RETRY_POLICY.baseBackoffMs,
      maxBackoffMs: options.maxBackoffMs ?? DEFAULT_RETRY_POLICY.maxBackoffMs,
    };
    this.isTraining = options.isTraining;
    this.outageRetries = Math.max(0, options.outageRetries ?? DEFAULT_OUTAGE_RETRIES);
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    this.explicitProvider = options.provider;
    this.copyDedupeWindowSeconds = options.copyDedupeWindowSeconds ?? DEFAULT_COPY_DEDUPE_SECONDS;
    this.production = options.production ?? false;
    this.lockState = options.lockState;
    this.lockNoteTimeoutMs = options.lockNoteTimeoutMs ?? 15_000;
    this.lockStateTimeoutMs = options.lockStateTimeoutMs ?? 5_000;
    this.lockStateRequired = options.lockStateRequired ?? false;
    this.now = options.now ?? (() => new Date());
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
    const orderId = orderKeyFor(invoiceType, input.orderId);
    // Decided before the idempotency lookup, because "the document already issued for this bill" is
    // per kind: a training document made while the bill was open must not stand in for the real
    // receipt once the bill is closed as a real one (it used to, and the real PFR was never called).
    const receiptKind = this.receiptKindFor(tenantId, locationId, input.orderId);

    if (isOncePerOrder(invoiceType)) {
      const existing = this.findIssued(
        tenantId,
        locationId,
        orderId,
        transactionType,
        invoiceType,
        input.orderId,
        receiptKind
      );
      if (existing) {
        this.logger.info(
          { documentId: existing.id, orderId },
          'Fiscal document already exists for order (idempotent issue); returning existing document'
        );
        return existing;
      }
    }

    await this.assertIssuableUnderLock({
      tenantId,
      locationId,
      orderId,
      totalAmountMinor: input.totalAmountMinor,
      invoiceType,
      transactionType,
    });

    const id = newRequestId(); // 32 hex chars -- also the PFR RequestId
    // Persisted in the SAME statement that creates the document: a crash between the two
    // would leave a pending document that can never be faithfully retried.
    const requestPayloadJson = serializeIssuePayload({
      items: input.items,
      payments: input.payments,
      cashier: input.cashier,
      referentDocumentDT: input.referentDocumentDT,
    });

    try {
      this.insertPending({
        id,
        tenantId,
        locationId,
        orderId,
        invoiceType,
        transactionType,
        totalAmountMinor: input.totalAmountMinor,
        referentDocumentNumber: input.referentDocumentNumber ?? null,
        requestPayloadJson,
        paymentsJson: serializeTender(input.payments),
        receiptKind,
      });
    } catch {
      const winner = this.findIssued(
        tenantId,
        locationId,
        orderId,
        transactionType,
        invoiceType,
        input.orderId,
        receiptKind
      );
      if (winner) return winner;
      throw new Error('Failed to create fiscal document');
    }

    await this.attemptById(id);

    const created = this.getById(id);
    if (!created) throw new Error('Failed to read back fiscal document');
    return created;
  }

  /**
   * Under a hard lock a NEW fiscal document is refused, with one exception: the receipt for a
   * sale the till already accepted. That is a Normal sale for an order that exists here for this
   * tenant and location, was created here before the lock began, and whose invoice total, order
   * total and captured payments are all the same amount. Everything the client sends (order id,
   * type, total) is only the key to look the order up or a figure that must agree; the decision
   * comes from the gateway's own rows. Fail-closed: a lock with no start time allows nothing.
   * An existing document is returned before this runs, so a retry never needs the exception twice.
   *
   * created_at is the time the till received the order: a QR bill taken over from the cloud
   * (POST /orders/:id/adopt, which stays open under a lock) gets the adoption time, so one adopted
   * during the lock is refused here even if it was opened in the cloud before.
   */
  private async assertIssuableUnderLock(input: {
    tenantId: string;
    locationId: string;
    orderId: string;
    totalAmountMinor: number;
    invoiceType: InvoiceType;
    transactionType: TransactionType;
  }): Promise<void> {
    if (!this.lockState) {
      // Only a service built without the lock wired in gets here. main.ts sets lockStateRequired:
      // the door in hard-lock.ts lets POST /fiscal/invoices through on the promise that this check
      // runs, so a gateway that forgot the wiring refuses rather than issues anything.
      if (this.lockStateRequired) {
        throw new FiscalLockedError(
          undefined,
          'the hard-lock state is not wired into fiscalization'
        );
      }
      return;
    }
    const state = await this.readLockState();
    if (!state.isLocked) return;
    const refuse = (why: string): never => {
      throw new FiscalLockedError(state.reasonCode, why, state.plainExpiry);
    };
    if (input.invoiceType !== 'Normal' || input.transactionType !== 'Sale') {
      refuse('only a Normal sale for an already accepted order may be issued');
    }
    const lockedAtMs = state.lockedAt ? toEpochMs(state.lockedAt) : Number.NaN;
    if (Number.isNaN(lockedAtMs)) refuse('the lock has no start time');
    // The order total is the gateway's own: the sum of the lines that are not voided, the figure
    // the till compares payments against. The request body only has to agree with it.
    const order = this.db
      .prepare(
        `SELECT o.created_at AS createdAt,
                COALESCE((SELECT SUM(i.line_total_minor) FROM local_order_items i
                           WHERE i.local_order_id = o.id AND i.status <> 'voided'), 0) AS totalMinor,
                COALESCE((SELECT SUM(p.amount_minor) FROM local_payments p
                           WHERE p.local_order_id = o.id AND p.status = 'captured'), 0) AS paidMinor
           FROM local_orders o
          WHERE o.id = ? AND o.tenant_id = ? AND o.location_id = ?
            AND o.stale_at IS NULL`
      )
      .get(input.orderId, input.tenantId, input.locationId) as
      { createdAt: string; totalMinor: number; paidMinor: number } | undefined;
    if (!order) refuse('no accepted order');
    // A receipt is for money that was taken, once, for exactly what was sold. The unique index on
    // (order, transaction type) allows ONE sale document per order, so a wrong first one could never
    // be replaced (storno is locked): the invoice, the order and the captured money must all agree.
    if (
      order!.paidMinor <= 0 ||
      order!.totalMinor <= 0 ||
      order!.paidMinor !== order!.totalMinor ||
      input.totalAmountMinor !== order!.totalMinor
    ) {
      refuse(
        'the invoice total, the order total and the captured payments are not the same amount'
      );
    }
    const createdMs = toEpochMs(order!.createdAt);
    // created_at has second precision (SQLite 'YYYY-MM-DD HH:MM:SS', UTC), so the bill may have been
    // created anywhere inside that second: count it as the END of the second (+1 s), per the
    // HardLockState.lockedAt contract. A bill created in the same second as the lock is refused.
    if (Number.isNaN(createdMs) || createdMs + 1000 >= lockedAtMs) {
      refuse('the order was opened after the lock began');
    }
  }

  /**
   * What the hard lock stored in local_config, used only when the live read failed or timed out.
   * Both rows are written by the hard lock itself (the 30 s timer in main.ts keeps evaluating) and
   * survive a restart, unlike anything held in memory here:
   *
   *   hard_lock_locked_at   hard_lock_last_unlocked_at   decision
   *   a plausible time      strictly older than a        UNKNOWN: a leftover row, unlocked since (503);
   *                         parseable last_unlocked      equal is a real lock (hard-lock.ts writes
   *                                                      locked_at = earliest(last_unlocked, expiry))
   *   a time                (otherwise)                  locked, dated by the row
   *   not a time            (any)                        locked, no usable start: everything refused
   *   absent                fresh (<= 10 min old)        unlocked: it was evaluated unlocked recently
   *   absent                absent / stale / not a time  UNKNOWN: refused (a locked gateway with no
   *                                                      known start never gets a locked_at row)
   *   unreadable            (any)                        UNKNOWN: refused
   *
   * "Unknown" is never "unlocked": a wrong answer would let a locked till issue anything. The cost
   * is a few seconds after a start (until the first evaluation writes last_unlocked) on a gateway
   * whose cloud check is also slow.
   */
  private persistedLockState(): FiscalLockState {
    let lockedAt: string | undefined;
    let lastUnlocked: string | undefined;
    try {
      const read = (key: string) =>
        (
          this.db.prepare(`SELECT value FROM local_config WHERE key = ?`).get(key) as
            { value: string } | undefined
        )?.value;
      lockedAt = read(HARD_LOCK_LOCKED_AT_KEY);
      lastUnlocked = read(HARD_LOCK_LAST_UNLOCKED_KEY);
    } catch {
      throw new FiscalLockStateUnknownError('the hard-lock state could not be read');
    }
    const nowMs = this.now().getTime();
    // A lock row is a lock. Its start is used only when it is a plausible time (2020 or later, not
    // ahead of the clock, as in HardLockManager); otherwise the lock has no usable start and
    // issue() refuses everything ("the lock has no start time"), like a live lock without one.
    const unlockedMs = lastUnlocked === undefined ? Number.NaN : Date.parse(lastUnlocked);
    if (lockedAt !== undefined) {
      const ms = Date.parse(lockedAt);
      const plausible = !Number.isNaN(ms) && ms >= MIN_PLAUSIBLE_LOCK_MS && ms <= nowMs + 60_000;
      // A lock row older than the last "seen unlocked" is a leftover (a crash between writing
      // last_unlocked and deleting locked_at, or a restart after the licence was renewed): the
      // gateway was unlocked after it began. That is not a final lock, so it is "unknown" (503).
      if (plausible && !Number.isNaN(unlockedMs) && ms < unlockedMs) {
        throw new FiscalLockStateUnknownError(
          'the stored lock is older than the last unlocked state'
        );
      }
      return plausible ? { isLocked: true, lockedAt } : { isLocked: true };
    }
    // last_unlocked is written with the TRUSTED clock (max of the local clock and a rollback floor),
    // so it is compared with the same clock here (the `now` option; main.ts passes the trusted one).
    // Known limits: (a) a licence that expires while the live read keeps failing is read as unlocked
    // until the next 30 s evaluation writes locked_at, but ONLY if that timer runs: if
    // getHardLockState itself throws or hangs, neither row is refreshed and the window is up to
    // LAST_UNLOCKED_FRESH_MS (10 min); (b) markUnlocked writes min(now, mark + mono + 60 s) while this
    // reader compares with the raw trusted clock, so a trusted clock jumping forward by more than
    // ~11 min sees the row as STALE (older than 10 min): unknown, 503, never wrongly unlocked.
    const ageMs = nowMs - unlockedMs;
    if (Number.isNaN(unlockedMs) || ageMs > LAST_UNLOCKED_FRESH_MS || ageMs < -60_000) {
      throw new FiscalLockStateUnknownError(
        'the hard-lock state is unknown (not readable and not recently seen unlocked)'
      );
    }
    return { isLocked: false };
  }

  /**
   * Reads the lock state for issue(), bounded in time. The hard lock may wait on the cloud, and a
   * till must not hang on a receipt. When the read fails or times out, the state the hard lock
   * persisted decides (see persistedLockState).
   */
  private async readLockState(): Promise<FiscalLockState> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('lock state read timed out')),
        this.lockStateTimeoutMs
      );
      timer.unref?.();
    });
    try {
      return await Promise.race([this.lockState!(), timeout]);
    } catch (error) {
      this.logger.warn({ err: error }, 'Reading the hard-lock state for an issue failed');
      return this.persistedLockState();
    } finally {
      clearTimeout(timer);
    }
  }

  private insertPending(row: {
    id: string;
    tenantId: string;
    locationId: string;
    orderId: string;
    invoiceType: InvoiceType;
    transactionType: TransactionType;
    totalAmountMinor: number;
    referentDocumentNumber: string | null;
    requestPayloadJson: string;
    paymentsJson: string;
    /** A storno or copy inherits its original's kind: a training document's follow-ups never go to a real PFR. */
    receiptKind: 'fiscal' | 'training';
    employee?: FiscalEmployee;
  }): void {
    this.db
      .prepare(
        `INSERT INTO fiscal_documents (
           id, tenant_id, location_id, order_id, invoice_type, transaction_type,
           total_amount_minor, referent_document_number, request_payload, status, attempt_count,
           employee_id, employee_assertion, payments, approved_by_employee_id, approval_assertion,
           receipt_kind
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.id,
        row.tenantId,
        row.locationId,
        row.orderId,
        row.invoiceType,
        row.transactionType,
        row.totalAmountMinor,
        row.referentDocumentNumber,
        row.requestPayloadJson,
        row.employee?.employeeId ?? null,
        row.employee?.assertion ?? null,
        row.paymentsJson,
        row.employee?.approval?.approverId ?? null,
        row.employee?.approval?.assertion ?? null,
        row.receiptKind
      );
  }

  /** The document, only if it belongs to this tenant AND location; otherwise null (-> 404). */
  getScoped(scope: FiscalScope, documentId: string): FiscalDocumentRow | null {
    const doc = this.getById(documentId);
    if (!doc || doc.tenant_id !== scope.tenantId || doc.location_id !== scope.locationId) {
      return null;
    }
    return doc;
  }

  /**
   * Documents of one order for the till (original, storno, copies and any advance sent with
   * that order id). The bulky image/QR/request columns are left out on purpose.
   * `refundedBy` is the id of a SUCCEEDED storno referencing the document, else null: a storno
   * that is still pending is not "refunded".
   */
  listByOrder(scope: FiscalScope, orderId: string): FiscalDocumentSummary[] {
    return this.summaries(`d.order_id IN (?, ?)`, 'ASC', -1, [
      scope.tenantId,
      scope.locationId,
      orderId,
      orderKeyFor('Advance', orderId),
    ]);
  }

  /**
   * The location's most recent documents, newest first, bounded by `limit` (the route caps it at
   * 100). Same summary shape as listByOrder: no image, QR or request payload. Scoped by tenant
   * AND location in SQL, exactly like listByOrder.
   */
  listRecent(scope: FiscalScope, limit: number): FiscalDocumentSummary[] {
    return this.summaries('1=1', 'DESC', limit, [scope.tenantId, scope.locationId]);
  }

  /**
   * Bills closed as real fiscal ones for which no fiscal sale document exists, older than
   * `olderThanMinutes`: the till closed the bill but never called POST /fiscal/invoices (a crash, a
   * power-off), so a real sale is on the books with no receipt. A training or non-fiscal bill is not
   * listed, nor is a bill closed before receipt_kind existed (NULL): it may have been rung up by hand
   * on a fiscal device, and a button would issue a second receipt for it. Neither is a bill whose document exists in ANY state (a waiting or given-up one is
   * already shown by the queue banner). Nothing is issued here: a person fiscalises each bill from
   * the till, which holds the items and tenders, so a retry can never issue a second receipt by
   * itself. Scoped by tenant and location in SQL; a zero-total bill has nothing to fiscalise.
   */
  listUnfiscalized(scope: FiscalScope, olderThanMinutes: number, limit = 100): UnfiscalizedBill[] {
    return this.db
      .prepare(
        `SELECT o.id AS orderId, o.table_id AS tableId, o.closed_at AS closedAt,
                (SELECT COALESCE(SUM(i.line_total_minor), 0) FROM local_order_items i
                  WHERE i.local_order_id = o.id AND i.status <> 'voided') AS totalMinor
           FROM local_orders o
          WHERE o.tenant_id = ? AND o.location_id = ? AND o.closed_at IS NOT NULL
            AND o.receipt_kind = 'fiscal'
            AND o.closed_at <= datetime('now', ?)
            AND NOT EXISTS (
              SELECT 1 FROM fiscal_documents d
               WHERE d.tenant_id = o.tenant_id AND d.location_id = o.location_id
                 AND d.order_id = o.id AND d.transaction_type = 'Sale'
                 AND d.invoice_type = 'Normal' AND d.receipt_kind = 'fiscal')
            AND (SELECT COALESCE(SUM(i.line_total_minor), 0) FROM local_order_items i
                  WHERE i.local_order_id = o.id AND i.status <> 'voided') > 0
          ORDER BY o.closed_at DESC, o.rowid DESC
          LIMIT ?`
      )
      .all(
        scope.tenantId,
        scope.locationId,
        `-${Math.floor(olderThanMinutes)} minutes`,
        limit
      ) as UnfiscalizedBill[];
  }

  private summaries(
    extraWhere: string,
    direction: 'ASC' | 'DESC',
    limit: number,
    params: unknown[]
  ): FiscalDocumentSummary[] {
    const [tenantId, locationId, ...rest] = params;
    return this.db
      .prepare(
        `SELECT d.id, d.order_id, d.invoice_type, d.transaction_type, d.status, d.invoice_number,
                d.sdc_date_time, d.total_amount_minor, d.referent_document_number, d.last_error,
                d.created_at, d.completed_at, d.payments,
                (SELECT r.id FROM fiscal_documents r
                  WHERE r.tenant_id = d.tenant_id AND r.location_id = d.location_id
                    AND r.transaction_type = 'Refund' AND r.invoice_type != 'Copy'
                    AND r.status = 'succeeded' AND d.invoice_number IS NOT NULL
                    AND r.referent_document_number = d.invoice_number
                  LIMIT 1) AS refundedBy
           FROM fiscal_documents d
          WHERE d.tenant_id = ? AND d.location_id = ? AND ${extraWhere}
          ORDER BY d.created_at ${direction}, d.rowid ${direction}
          LIMIT ?`
      )
      .all(tenantId, locationId, ...rest, limit)
      .map((row) => {
        const r = row as Omit<FiscalDocumentSummary, 'payments' | 'needsPfrCheck'> & {
          payments: string | null;
        };
        return {
          ...r,
          payments: parseTender(r.payments),
          needsPfrCheck:
            r.status === 'failed_terminal' && !!r.last_error?.startsWith(PFR_CHECK_ERROR),
        };
      });
  }

  /**
   * Full storno of a succeeded Normal/Advance sale, built from the stored original (items,
   * payments, cashier, referent number and time) so the till cannot send a mismatching one.
   *
   * The guard against a second storno is the INSERT itself: the unique index on (order,
   * transaction_type) refuses it, and only then is the winner read to say WHY. There is no
   * read-then-write status check that two concurrent taps could both pass.
   */
  async refund(
    scope: FiscalScope,
    documentId: string,
    employee: FiscalEmployee
  ): Promise<FlowResult> {
    const original = this.getScoped(scope, documentId);
    if (!original) return { kind: 'not_found' };
    if (
      original.transaction_type !== 'Sale' ||
      (original.invoice_type !== 'Normal' && original.invoice_type !== 'Advance')
    ) {
      return refused('NOT_REFUNDABLE', 'Ovaj dokument se ne može stornirati.');
    }
    if (original.status !== 'succeeded' || !original.invoice_number) {
      return refused('NOT_FISCALIZED', 'Račun još nije fiskalizovan — storno nije moguć.');
    }
    const stored = parseIssuePayload(original.request_payload);
    if (!stored) {
      return refused(
        'REQUEST_UNAVAILABLE',
        'Za ovaj račun nema sačuvanih stavki, storno nije moguć. Obavestite supervizora.'
      );
    }
    // Checked BEFORE the INSERT: without a profile the attempt would fail terminally and leave
    // a failed storno row behind for a problem the till can say in one sentence.
    if (!this.getActiveProfile(original.tenant_id, original.location_id)) {
      return refused(
        'FISCAL_PROFILE_NOT_CONFIGURED',
        'Fiskalizacija nije podešena za ovu lokaciju. Obavestite supervizora.'
      );
    }

    const id = newRequestId();
    try {
      this.insertPending({
        id,
        tenantId: original.tenant_id,
        locationId: original.location_id,
        orderId: original.order_id,
        invoiceType: original.invoice_type,
        transactionType: 'Refund',
        receiptKind: original.receipt_kind,
        totalAmountMinor: original.total_amount_minor,
        referentDocumentNumber: original.invoice_number,
        requestPayloadJson: serializeIssuePayload({
          items: stored.items,
          payments: stored.payments,
          // The person who performed the storno, not the original's cashier.
          cashier: employee.employeeId,
          referentDocumentDT: original.sdc_date_time ?? undefined,
        }),
        paymentsJson: serializeTender(stored.payments),
        employee,
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      // A terminally failed storno does not hold the slot (see the index predicate), so the
      // winner is a live one: pending, retrying or succeeded.
      const winner = this.db
        .prepare(
          `SELECT * FROM fiscal_documents
            WHERE tenant_id = ? AND location_id = ? AND order_id = ? AND transaction_type = 'Refund'
              AND invoice_type != 'Copy' AND status != 'failed_terminal' AND receipt_kind = ?`
        )
        .get(original.tenant_id, original.location_id, original.order_id, original.receipt_kind) as
        FiscalDocumentRow | undefined;
      if (!winner) throw error;
      if (winner.referent_document_number !== original.invoice_number) {
        return refused(
          'REFUND_CONFLICT',
          'Za ovu porudžbinu već postoji storno drugog računa. Obavestite supervizora.'
        );
      }
      if (winner.status === 'succeeded') {
        return refused(
          'ALREADY_REFUNDED',
          `Račun je već storniran, br. ${winner.invoice_number ?? ''}`.trim(),
          { refundedBy: winner.id }
        );
      }
      if (winner.status === 'failed_terminal') {
        return refused(
          'REFUND_FAILED',
          'Storno nije izdat i neće se ponoviti automatski. Obavestite supervizora.'
        );
      }
      // Still pending or retrying: the same storno, shown with its real (not issued) state.
      return { kind: 'document', document: winner };
    }

    await this.attemptById(id);
    const created = this.getById(id);
    if (!created) throw new Error('Failed to read back fiscal document');
    return { kind: 'document', document: created };
  }

  /**
   * A Copy of a succeeded Normal Sale or Refund. An identical Copy created within
   * `copyDedupeWindowSeconds` is returned instead of fiscalizing twice (double tap, lost
   * response). The dedupe is part of the INSERT (NOT EXISTS), not a separate look-first.
   */
  async copy(
    scope: FiscalScope,
    documentId: string,
    employee: FiscalEmployee
  ): Promise<FlowResult> {
    const original = this.getScoped(scope, documentId);
    if (!original) return { kind: 'not_found' };
    if (original.invoice_type !== 'Normal') {
      return refused('COPY_NOT_ALLOWED', 'Kopija se izdaje samo za običan račun ili storno.');
    }
    if (original.status !== 'succeeded' || !original.invoice_number) {
      return refused('NOT_FISCALIZED', 'Original još nije fiskalizovan.');
    }
    const stored = parseIssuePayload(original.request_payload);
    if (!stored) {
      return refused(
        'REQUEST_UNAVAILABLE',
        'Za ovaj račun nema sačuvanih stavki, kopija nije moguća. Obavestite supervizora.'
      );
    }
    if (!this.getActiveProfile(original.tenant_id, original.location_id)) {
      return refused(
        'FISCAL_PROFILE_NOT_CONFIGURED',
        'Fiskalizacija nije podešena za ovu lokaciju. Obavestite supervizora.'
      );
    }

    const id = newRequestId();
    const payloadJson = serializeIssuePayload({
      items: stored.items,
      payments: stored.payments,
      cashier: employee.employeeId,
      referentDocumentDT: original.sdc_date_time ?? undefined,
    });
    const inserted = this.db
      .prepare(
        `INSERT INTO fiscal_documents (
           id, tenant_id, location_id, order_id, invoice_type, transaction_type,
           total_amount_minor, referent_document_number, request_payload, status, attempt_count,
           employee_id, employee_assertion, payments, receipt_kind
         )
         SELECT ?, ?, ?, ?, 'Copy', ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?
          WHERE NOT EXISTS (
            SELECT 1 FROM fiscal_documents c
             WHERE c.tenant_id = ? AND c.location_id = ? AND c.invoice_type = 'Copy'
               AND c.referent_document_number = ? AND c.status != 'failed_terminal'
               AND (c.status != 'succeeded' OR c.created_at > datetime('now', ?))
          )`
      )
      .run(
        id,
        original.tenant_id,
        original.location_id,
        original.order_id,
        original.transaction_type,
        original.total_amount_minor,
        original.invoice_number,
        payloadJson,
        employee.employeeId,
        employee.assertion,
        serializeTender(stored.payments),
        original.receipt_kind,
        original.tenant_id,
        original.location_id,
        original.invoice_number,
        `-${this.copyDedupeWindowSeconds} seconds`
      );

    if (inserted.changes === 0) {
      const existing = this.db
        .prepare(
          `SELECT * FROM fiscal_documents
            WHERE tenant_id = ? AND location_id = ? AND invoice_type = 'Copy'
              AND referent_document_number = ? AND status != 'failed_terminal'
              AND (status != 'succeeded' OR created_at > datetime('now', ?))
            ORDER BY created_at DESC, rowid DESC LIMIT 1`
        )
        .get(
          original.tenant_id,
          original.location_id,
          original.invoice_number,
          `-${this.copyDedupeWindowSeconds} seconds`
        ) as FiscalDocumentRow | undefined;
      if (!existing) throw new Error('Copy was refused but no recent Copy exists');
      return { kind: 'document', document: existing };
    }

    await this.attemptById(id);
    const created = this.getById(id);
    if (!created) throw new Error('Failed to read back fiscal document');
    return { kind: 'document', document: created };
  }

  /**
   * The document already issued for this order key. An Advance is also looked up under the raw
   * order id: advances written before the advance: namespace existed are stored that way.
   */
  private findIssued(
    tenantId: string,
    locationId: string,
    orderKey: string,
    transactionType: TransactionType,
    invoiceType: InvoiceType,
    rawOrderId: string,
    receiptKind: 'fiscal' | 'training'
  ): FiscalDocumentRow | null {
    const found = this.findOriginal(tenantId, locationId, orderKey, transactionType, receiptKind);
    if (found || invoiceType !== 'Advance' || rawOrderId === orderKey) return found;
    const legacy = this.db
      .prepare(
        `SELECT * FROM fiscal_documents
          WHERE tenant_id = ? AND location_id = ? AND order_id = ? AND transaction_type = ?
            AND invoice_type = 'Advance' AND receipt_kind = ?`
      )
      .get(tenantId, locationId, rawOrderId, transactionType, receiptKind) as
      FiscalDocumentRow | undefined;
    return legacy ?? null;
  }

  private findOriginal(
    tenantId: string,
    locationId: string,
    orderId: string,
    transactionType: TransactionType,
    receiptKind: 'fiscal' | 'training'
  ): FiscalDocumentRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM fiscal_documents
         WHERE tenant_id = ? AND location_id = ? AND order_id = ? AND transaction_type = ?
           AND invoice_type != 'Copy' AND receipt_kind = ?`
      )
      .get(tenantId, locationId, orderId, transactionType, receiptKind) as
      FiscalDocumentRow | undefined;
    return row ?? null;
  }

  getById(id: string): FiscalDocumentRow | null {
    const row = this.db.prepare('SELECT * FROM fiscal_documents WHERE id = ?').get(id) as
      FiscalDocumentRow | undefined;
    return row ?? null;
  }

  /**
   * Whether a storno of this document needs a supervisor's approval: only when it could be issued
   * at all (a succeeded sale) and its total EXCEEDS the location's threshold. False for a document
   * outside the scope, so the refund itself answers 404 and the route never reveals that another
   * tenant's document exists. No profile is not a case for approval: the storno itself is refused.
   */
  stornoApprovalRequired(scope: FiscalScope, documentId: string): boolean {
    const original = this.getScoped(scope, documentId);
    if (!original) return false;
    if (
      original.transaction_type !== 'Sale' ||
      (original.invoice_type !== 'Normal' && original.invoice_type !== 'Advance') ||
      original.status !== 'succeeded' ||
      !original.invoice_number
    ) {
      return false;
    }
    // No profile: the storno answers FISCAL_PROFILE_NOT_CONFIGURED and issues nothing, so there
    // is nothing for a supervisor to approve.
    const profile = this.getActiveProfile(original.tenant_id, original.location_id);
    if (!profile) return false;
    return original.total_amount_minor > (profile.storno_approval_threshold_minor ?? 0);
  }

  /**
   * What a new document IS, taken from the bill it is for, not from the mode the location is in
   * right now: a bill closed in training stays a training bill after the owner switches training
   * off (its receipt must still never reach a real PFR), and a bill closed as a real one stays real
   * after training is switched on. Only a bill with no recorded kind (still open, an advance, one
   * this gateway does not hold) follows the current mode; a bill closed before the receipt choice
   * existed is a real one.
   */
  private receiptKindFor(
    tenantId: string,
    locationId: string,
    orderId: string
  ): 'fiscal' | 'training' {
    const order = this.db
      .prepare(
        `SELECT receipt_kind AS kind, closed_at AS closedAt FROM local_orders
          WHERE id = ? AND tenant_id = ? AND location_id = ?`
      )
      .get(orderId, tenantId, locationId) as
      { kind: string | null; closedAt: string | null } | undefined;
    if (order?.kind === 'training') return 'training';
    if (order?.kind === 'fiscal') return 'fiscal';
    if (order?.closedAt && !order.kind) return 'fiscal';
    return this.isTraining?.(tenantId, locationId) ? 'training' : 'fiscal';
  }

  /**
   * A person puts a receipt that gave up (`failed_terminal`) back in the queue. It is the SAME
   * document, so the worker sends the same RequestId and body (fiscal-retry-idempotency.test.ts):
   * if the PFR did take an earlier attempt, a device that deduplicates by RequestId answers with
   * that receipt instead of issuing a second one. No new row is created and nothing is sent from
   * here; the next worker tick does the sending, so a double tap and the worker cannot both send.
   *
   * The guard is the UPDATE itself (claim, don't check-then-write): it only matches a row that is
   * still `failed_terminal`, and `changes` says whether this call won. Only a sale can be resent;
   * a failed storno already gives up its slot and is simply issued again from the till.
   */
  resend(scope: FiscalScope, documentId: string, employee: FiscalEmployee): FlowResult {
    const doc = this.getScoped(scope, documentId);
    if (!doc) return { kind: 'not_found' };
    if (doc.transaction_type !== 'Sale' || doc.invoice_type === 'Copy') {
      return refused('NOT_RESENDABLE', 'Ovaj dokument se ne može poslati ponovo.');
    }
    if (!doc.request_payload) {
      return refused(
        'REQUEST_UNAVAILABLE',
        'Za ovaj račun nema sačuvanih stavki, ne može se poslati ponovo. Obavestite supervizora.'
      );
    }
    if (!this.getActiveProfile(doc.tenant_id, doc.location_id)) {
      return refused(
        'FISCAL_PROFILE_NOT_CONFIGURED',
        'Fiskalizacija nije podešena za ovu lokaciju. Obavestite supervizora.'
      );
    }
    // A payment that was voided after the receipt gave up: the money is no longer taken, so a
    // fiscal receipt for it would be a false one.
    if (doc.status === 'failed_terminal' && this.paymentNoLongerCovers(doc)) {
      return refused(
        'PAYMENT_VOIDED',
        'Uplata za ovaj račun je poništena ili promenjena, račun se ne šalje. Obavestite supervizora.'
      );
    }
    // The claim and its record are one transaction: no resend without who did it and who approved.
    const claimed = this.db.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE fiscal_documents
              SET status = 'failed_retryable', attempt_count = 0, next_attempt_at = NULL
            WHERE id = ? AND tenant_id = ? AND location_id = ? AND status = 'failed_terminal'`
        )
        .run(doc.id, doc.tenant_id, doc.location_id);
      if (result.changes === 1) {
        this.db
          .prepare(
            `INSERT INTO fiscal_resends (id, fiscal_document_id, tenant_id, location_id,
               resent_by_employee_id, approved_by_employee_id, approval_assertion,
               previous_attempt_count, previous_error)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            randomUUID(),
            doc.id,
            doc.tenant_id,
            doc.location_id,
            employee.employeeId,
            employee.approval?.approverId ?? '',
            employee.approval?.assertion ?? '',
            doc.attempt_count,
            doc.last_error
          );
      }
      return result;
    })();
    const now = this.getById(doc.id) ?? doc;
    if (claimed.changes !== 1) {
      // Lost the claim: someone else already resent it (or it was never given up).
      return now.status === 'succeeded'
        ? refused('ALREADY_FISCALIZED', 'Račun je već fiskalizovan.')
        : refused('ALREADY_QUEUED', 'Račun je već vraćen u red za slanje.');
    }
    this.logger.warn(
      {
        documentId: doc.id,
        employeeId: employee.employeeId,
        approverId: employee.approval?.approverId,
      },
      'Fiscal document put back in the queue by a person'
    );
    return { kind: 'document', document: now };
  }

  /**
   * True when this gateway has the order and its captured payments no longer reach the receipt's
   * total (a payment was voided). Only a normal SALE is judged: an advance has no order payments
   * here, and a storno (Refund, also invoice_type Normal) is issued precisely because the money was
   * given back, so the order's payments are expected to have changed. An order this gateway does not
   * know cannot be judged, so it is not refused on a guess.
   */
  private paymentNoLongerCovers(doc: FiscalDocumentRow): boolean {
    if (doc.invoice_type !== 'Normal' || doc.transaction_type !== 'Sale') return false;
    const orderId = realOrderId(doc.order_id);
    const known = this.db
      .prepare(`SELECT 1 AS x FROM local_orders WHERE id = ? AND tenant_id = ? AND location_id = ?`)
      .get(orderId, doc.tenant_id, doc.location_id);
    if (!known) return false;
    const captured = (
      this.db
        .prepare(
          `SELECT COALESCE(SUM(amount_minor), 0) AS s FROM local_payments
            WHERE local_order_id = ? AND tenant_id = ? AND location_id = ? AND status = 'captured'`
        )
        .get(orderId, doc.tenant_id, doc.location_id) as { s: number }
    ).s;
    if (captured < doc.total_amount_minor) return true;
    // The money may be there but taken another way since the receipt gave up (cash voided, paid by
    // card): the receipt names the old tender, so it would be false. Judged only when every tender
    // on the receipt is cash or card, the two methods this gateway records.
    const tender = parseTender(doc.payments);
    if (!tender || tender.some((t) => t.paymentType !== 'Cash' && t.paymentType !== 'Card')) {
      return false;
    }
    const sumOf = (type: 'Cash' | 'Card') =>
      tender.filter((t) => t.paymentType === type).reduce((s, t) => s + t.amountMinor, 0);
    // A QR bill taken over from the cloud carries its online card payment as 'online', which the
    // till fiscalizes as Card (paymentMath.ts), so Card counts both.
    const methods = { cash: ['cash'], card: ['card', 'online'] } as const;
    const taken = (method: 'cash' | 'card') => {
      const list = methods[method];
      return (
        this.db
          .prepare(
            `SELECT COALESCE(SUM(amount_minor), 0) AS s FROM local_payments
              WHERE local_order_id = ? AND tenant_id = ? AND location_id = ?
                AND status = 'captured' AND method_type IN (${list.map(() => '?').join(',')})`
          )
          .get(orderId, doc.tenant_id, doc.location_id, ...list) as { s: number }
      ).s;
    };
    return sumOf('Cash') !== taken('cash') || sumOf('Card') !== taken('card');
  }

  /**
   * Did an earlier attempt of this document leave without a definite answer? A request that timed
   * out or lost the connection (no status), an empty 204 or a 5xx may have been taken by the PFR
   * even though this gateway never saw the receipt. A 4xx is a refusal: nothing was issued.
   * Attempts this gateway recorded without sending anything (the markers below) do not count.
   */
  private earlierAttemptMayHaveReachedPfr(documentId: string): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 AS x FROM fiscal_attempts
          WHERE fiscal_document_id = ?
            AND (http_status IS NULL OR http_status >= 500 OR http_status = 204)
            AND COALESCE(error_message, '') NOT IN
                ('PAYMENT_VOIDED', 'FISCAL_PROFILE_NOT_CONFIGURED', 'FISCAL_REQUEST_PAYLOAD_UNAVAILABLE')
          LIMIT 1`
      )
      .get(documentId);
  }

  /**
   * Stops the worker for good on a document whose payment is gone but which the PFR may already
   * have issued. Terminal for the worker, but no fiscal.document.failed event: the cloud must not
   * be told "never issued" about a receipt that may exist. The status guard keeps a racing result.
   */
  private parkForPfrCheck(documentId: string, attemptCount: number): void {
    this.db
      .prepare(
        `UPDATE fiscal_documents
            SET status = 'failed_terminal', attempt_count = ?, next_attempt_at = NULL,
                last_error = 'PAYMENT_VOIDED_CHECK_PFR: uplata je poništena, a raniji pokušaj je možda stigao do PFR-a. Proverite u PFR-u da li je račun izdat.'
          WHERE id = ? AND status IN ('pending', 'failed_retryable')`
      )
      .run(attemptCount, documentId);
  }

  getActiveProfile(tenantId: string, locationId: string): FiscalProfileRow | null {
    return this.getFiscalProfileSettings(tenantId, locationId).activeProfile;
  }

  getFiscalProfileSettings(tenantId: string, locationId?: string) {
    return lookupFiscalProfile(this.db, tenantId, locationId);
  }

  /**
   * Writes the storno approval threshold the owner set in the cloud onto this location's profiles.
   * Every profile of the location, so activating another one later keeps the owner's value. Returns
   * the values it replaced and how many rows it wrote; zero rows means there is no profile to hold
   * the value yet, and the caller must not report it as applied. `tenantId` narrows the write when
   * the gateway knows its tenant (the cloud already scoped the value by the device credential).
   */
  applyStornoThreshold(
    locationId: string,
    thresholdMinor: number,
    tenantId?: string
  ): { written: number; previous: number[] } {
    const apply = this.db.transaction(() => {
      const scope = tenantId ? 'location_id = ? AND tenant_id = ?' : 'location_id = ?';
      const args = tenantId ? [locationId, tenantId] : [locationId];
      const before = this.db
        .prepare(`SELECT * FROM fiscal_profiles WHERE ${scope}`)
        .all(...args) as FiscalProfileRow[];
      if (before.length === 0) return { written: 0, previous: [] };
      const result = this.db
        .prepare(
          `UPDATE fiscal_profiles SET
             updated_at = CASE WHEN storno_approval_threshold_minor <> ?
               THEN ${NEXT_PROFILE_UPDATED_AT} ELSE updated_at END,
             storno_approval_threshold_minor = ?
           WHERE ${scope}`
        )
        .run(thresholdMinor, thresholdMinor, ...args);
      // One record per profile whose value actually changed, written with the change itself.
      for (const row of before) {
        if (row.storno_approval_threshold_minor === thresholdMinor) continue;
        this.recordProfileChange({
          source: 'cloud',
          before: row,
          after: { ...row, storno_approval_threshold_minor: thresholdMinor },
        });
      }
      return {
        written: result.changes,
        // The column is NOT NULL DEFAULT 0; the row type marks it optional, hence the fallback.
        previous: [...new Set(before.map((r) => r.storno_approval_threshold_minor ?? 0))],
      };
    });
    return apply.immediate();
  }

  /** The fields of a profile worth keeping in its change record: never a key, only the ref's NAME. */
  private profileSnapshot(p: FiscalProfileRow): string {
    return JSON.stringify({
      provider: p.provider,
      baseUrl: p.base_url && isPlainHttpUrl(p.base_url) ? p.base_url : null,
      apiKeyRef: p.api_key_ref && isFiscalApiKeyRef(p.api_key_ref) ? p.api_key_ref : null,
      pfrType: p.pfr_type,
      active: p.active,
      fiscalComplianceMode: p.fiscal_compliance_mode,
      stornoApprovalThresholdMinor: p.storno_approval_threshold_minor,
    });
  }

  private recordProfileChange(entry: {
    source: 'till' | 'cloud';
    employeeId?: string;
    deviceId?: string;
    before: FiscalProfileRow | null;
    after: FiscalProfileRow;
  }): void {
    this.db
      .prepare(
        `INSERT INTO fiscal_profile_changes (id, profile_id, tenant_id, location_id, source, employee_id, device_id, before_json, after_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        randomUUID(),
        entry.after.id,
        entry.after.tenant_id,
        entry.after.location_id,
        entry.source,
        entry.employeeId ?? null,
        entry.deviceId ?? null,
        entry.before ? this.profileSnapshot(entry.before) : null,
        this.profileSnapshot(entry.after)
      );
  }

  /**
   * upsertProfile plus the record of who changed what, in one transaction: a profile never changes
   * without its record, and a failed record rolls the change back.
   */
  changeProfile(
    profile: Parameters<FiscalizationService['upsertProfile']>[0],
    by: { employeeId: string; deviceId?: string },
    expectedUpdatedAt?: string | null
  ): { profile: FiscalProfileRow; before: FiscalProfileRow | undefined } {
    const change = this.db.transaction(() => {
      const before = this.listProfiles(profile.tenant_id, profile.location_id).find(
        (p) => p.id === profile.id
      );
      // The mock form hides device fields. Keep any omitted value, even a legacy value that
      // would fail validation if a manager entered it today.
      const after = this.upsertProfile(
        before && profile.provider === 'mock'
          ? {
              ...profile,
              base_url: profile.base_url ?? before.base_url,
              api_key_ref: profile.api_key_ref ?? before.api_key_ref,
              business_name: profile.business_name ?? before.business_name,
              tin: profile.tin ?? before.tin,
            }
          : profile,
        expectedUpdatedAt
      );
      this.recordProfileChange({
        source: 'till',
        employeeId: by.employeeId,
        deviceId: by.deviceId,
        before: before ?? null,
        after,
      });
      return { profile: after, before };
    });
    return change.immediate();
  }

  changeProfileThreshold(
    tenantId: string,
    locationId: string,
    id: string,
    expectedUpdatedAt: string,
    thresholdMinor: number,
    by: { employeeId: string; deviceId?: string }
  ): FiscalProfileRow {
    if (!tenantId || !locationId) throw new FiscalProfileConflictError();
    return this.db
      .transaction(() => {
        // An inactive profile can be edited while no profile is configured for issuance.
        // If issuance has since selected another profile, the editor must reload.
        const before =
          this.getActiveProfile(tenantId, locationId) ?? this.listProfiles(tenantId, locationId)[0];
        if (before?.id !== id) throw new FiscalProfileConflictError();
        const after = this.db
          .prepare(
            `UPDATE fiscal_profiles
              SET storno_approval_threshold_minor = ?, updated_at = ${NEXT_PROFILE_UPDATED_AT}
            WHERE tenant_id = ? AND location_id = ? AND id = ? AND updated_at = ?
            RETURNING *`
          )
          .get(thresholdMinor, tenantId, locationId, id, expectedUpdatedAt) as
          FiscalProfileRow | undefined;
        if (!after) throw new FiscalProfileConflictError();
        this.recordProfileChange({ source: 'till', ...by, before, after });
        return after;
      })
      .immediate();
  }

  /**
   * Persists a fiscal profile. `profile.api_key_ref` must be a REFERENCE (an environment
   * variable NAME) -- never the raw secret value. The raw key itself is never written to
   * this SQLite row (Phase 5 spec §49-51); see HttpFiscalizationProvider for how the ref is
   * resolved to the real value from process.env at call time.
   */
  upsertProfile(
    profile: Omit<
      FiscalProfileRow,
      'created_at' | 'updated_at' | 'storno_approval_threshold_minor'
    > & {
      /** Omitted on an update keeps the stored value; on insert it defaults to 0 (always). */
      storno_approval_threshold_minor?: number;
    },
    expectedUpdatedAt?: string | null
  ): FiscalProfileRow {
    const row = this.db
      .prepare(
        `INSERT INTO fiscal_profiles (id, tenant_id, location_id, provider, base_url, api_key_ref, pfr_type, business_name, tin, active, fiscal_compliance_mode, storno_approval_threshold_minor)
         SELECT @id, @tenant_id, @location_id, @provider, @base_url, @api_key_ref, @pfr_type,
           @business_name, @tin, @active, @fiscal_compliance_mode, COALESCE(@storno_threshold, 0)
         WHERE @check_revision = 0 OR CASE WHEN @expected_updated_at IS NULL THEN NOT EXISTS (
           SELECT 1 FROM fiscal_profiles WHERE tenant_id = @tenant_id AND location_id = @location_id
         ) ELSE EXISTS (
           SELECT 1 FROM fiscal_profiles WHERE tenant_id = @tenant_id AND location_id = @location_id AND id = @id
         ) END
         ON CONFLICT(id) DO UPDATE SET
           provider = excluded.provider, base_url = excluded.base_url, api_key_ref = excluded.api_key_ref,
           pfr_type = excluded.pfr_type, business_name = excluded.business_name, tin = excluded.tin,
           active = excluded.active, fiscal_compliance_mode = excluded.fiscal_compliance_mode,
           storno_approval_threshold_minor = COALESCE(@storno_threshold, storno_approval_threshold_minor),
           updated_at = ${NEXT_PROFILE_UPDATED_AT}
         WHERE fiscal_profiles.tenant_id = excluded.tenant_id
           AND fiscal_profiles.location_id = excluded.location_id
           AND (@check_revision = 0 OR fiscal_profiles.updated_at = @expected_updated_at)
         RETURNING *`
      )
      .get({
        ...profile,
        // Fail closed (schema v11): an omitted mode means "not configured", and the not-
        // configured state must be the BLOCKING one for a legally-mandated receipt.
        fiscal_compliance_mode: profile.fiscal_compliance_mode ?? DEFAULT_COMPLIANCE_MODE,
        storno_threshold: profile.storno_approval_threshold_minor ?? null,
        check_revision: expectedUpdatedAt === undefined ? 0 : 1,
        expected_updated_at: expectedUpdatedAt ?? null,
      }) as FiscalProfileRow | undefined;
    if (!row) {
      if (expectedUpdatedAt !== undefined) throw new FiscalProfileConflictError();
      throw new FiscalProfileOwnershipError(profile.id);
    }
    // Evict the memoised provider instance: base_url / api_key_ref / provider may all have
    // changed, and a stale instance would keep talking to the old backend (or keep issuing
    // MOCK- invoices after a switch to real fiscalization) until the process restarted.
    this.providerCache.delete(profile.id);
    return row;
  }

  listProfiles(tenantId?: string, locationId?: string): FiscalProfileRow[] {
    if (!tenantId || !locationId) return [];
    return this.db
      .prepare(
        `SELECT * FROM fiscal_profiles WHERE tenant_id = ? AND location_id = ? ORDER BY created_at ASC`
      )
      .all(tenantId, locationId) as FiscalProfileRow[];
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
    // A real provider is reachable only from a location the cloud has confirmed as live. This runs
    // before the test override on purpose: the override stands in for the real provider, so the
    // guard must cover it too.
    if (profile.provider === 'http') {
      const verdict = this.locationState.verdict();
      if (!verdict.real) {
        if (verdict.reason === 'demo') {
          // Demo: issue a clearly marked MOCK- document, never a real request.
          this.warnForcedOnce(profile, verdict.reason);
          this.providerCache.delete(profile.id);
          return (this.forcedMock ??= new MockFiscalizationProvider());
        }
        // Not confirmed or confirmation too old: the location may be a real restaurant, and a
        // MOCK- document there would look like a fiscal receipt that never was. attemptById holds
        // the document, without spending an attempt, until the cloud answers.
        this.warnForcedOnce(profile, verdict.reason);
        throw new FiscalModeUnconfirmedError(verdict.reason);
      }
      this.forcedWarned.delete(profile.id);
    }
    // Production only: a 'mock' profile on a live location would hand the guest a MOCK- receipt
    // that looks fiscal. Staging deliberately runs mock on a live location, so this stays off there.
    if (profile.provider === 'mock' && this.production) {
      const verdict = this.locationState.verdict();
      if (verdict.real) {
        // Terminal on purpose: retrying cannot fix a profile that needs to be changed by a person.
        throw new FiscalProviderError(
          'Fiskalni profil je podešen na probni režim (mock), a lokacija je stvarna; račun nije izdat. Promenite profil na stvarnog provajdera.',
          false
        );
      }
      if (verdict.reason !== 'demo') {
        this.warnForcedOnce(profile, verdict.reason);
        throw new FiscalModeUnconfirmedError(verdict.reason);
      }
    }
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

  /** True only when the cloud has said this gateway is a demo. */
  isKnownDemo(): boolean {
    return this.locationState.isKnownDemo();
  }

  /** Logs when a profile first lands on the guarded path, not on every document. */
  private warnForcedOnce(profile: FiscalProfileRow, reason: string): void {
    if (this.forcedWarned.get(profile.id) === reason) return;
    this.forcedWarned.set(profile.id, reason);
    this.logger.warn(
      { profileId: profile.id, locationId: profile.location_id, reason },
      'Fiscal profile is set to the real provider but the location is not confirmed live; the real provider is not used'
    );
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

      this.noteLockStateInBackground();
      for (const doc of due) {
        await this.attemptById(doc.id);
      }
      this.noteOutage();
    } catch (error) {
      this.logger.error({ err: error }, 'Fiscalization tick failed');
    } finally {
      this.ticking = false;
    }
  }

  /**
   * A hard lock stops NEW work, not the sending of what was already accepted: the guest holds the
   * receipt, so the fiscal obligation stays. This worker never creates a document and never touches
   * a profile; documents only come from the HTTP issue routes, and those answer 423 while locked,
   * so everything it drains was accepted before the lock. It only makes the draining visible, and
   * it runs beside the sending, never in front of it (the count is taken before the first send): reading the lock state can wait on the cloud
   * for several seconds, and that wait must not delay a single document.
   */
  private noteLockStateInBackground(): void {
    if (!this.lockState || this.lockNote) return;
    // A read that never answers must not pin the note forever: after the timeout it is given up,
    // /health says the state is unknown (not "unlocked"), and the next tick tries again.
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('lock state read timed out')),
        this.lockNoteTimeoutMs
      );
      timer.unref?.();
    });
    this.lockNote = Promise.race([this.noteLockState(this.countWaiting()), timeout])
      .catch((error) => {
        this.drain = { ...this.drain, unknown: true };
        this.logger.warn({ err: error }, 'Reading the hard-lock state failed');
      })
      .finally(() => {
        clearTimeout(timer);
        this.lockNote = null;
      });
  }

  /** Resolves when the background lock note has finished (tests; production never waits on it). */
  async lockNoteSettled(): Promise<void> {
    await this.lockNote;
  }

  private async noteLockState(waiting: number): Promise<void> {
    if (!this.lockState) return;
    const state = await this.lockState();
    if (!state.isLocked) {
      this.drain = { locked: false, reasonCode: undefined };
      this.drainWarned = null;
      return;
    }
    this.drain = { locked: true, reasonCode: state.reasonCode };
    if (waiting > 0 && this.drainWarned !== (state.reasonCode ?? 'locked')) {
      this.drainWarned = state.reasonCode ?? 'locked';
      this.logger.warn(
        { reasonCode: state.reasonCode, waiting },
        `Gateway je zaključan, ispražnjavam ${waiting} već prihvaćenih fiskalnih dokumenata; novi se ne izdaju`
      );
    }
  }

  /** Every accepted document still waiting to be sent, due now or not. */
  private countWaiting(): number {
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM fiscal_documents WHERE status IN ('pending', 'failed_retryable')`
        )
        .get() as { c: number }
    ).c;
  }

  /**
   * What /health shows. `waiting` is counted when asked, so it falls as documents go out; it is 0
   * unless the gateway is locked. `unknown` means the last lock read failed or timed out, so
   * `locked` is the last value that was actually read, not a statement about now.
   */
  drainStatus(): { locked: boolean; reasonCode?: string; unknown?: boolean; waiting: number } {
    return { ...this.drain, waiting: this.drain.locked ? this.countWaiting() : 0 };
  }
  /**
   * What an operator needs to see while the PFR is down, whether or not the gateway is locked:
   * how many accepted documents are still waiting, how many gave up, how long the oldest has
   * waited and why. `degraded` is the one switch the till and /health act on: a document has been
   * retried 3 times, or the oldest has waited 5 minutes, or one gave up in the last 24 hours (that
   * receipt is not fiscalized and nothing will send it, so staying silent about it is wrong).
   *
   * `lastError` is a category, never the PFR's own message: those carry device and tax-number
   * text, and /health is read by monitoring that has no business with it.
   * Scoped by tenant and location when `scope` is given (the till), gateway-wide when not.
   */
  queueStatus(scope?: FiscalScope, nowMs: number = Date.now()): FiscalQueueStatus {
    const where = scope ? ' AND tenant_id = ? AND location_id = ?' : '';
    const params = scope ? [scope.tenantId, scope.locationId] : [];
    const waiting = this.db
      .prepare(
        `SELECT COUNT(*) AS c, MIN(created_at) AS oldest, MAX(attempt_count) AS maxAttempts
           FROM fiscal_documents WHERE status IN ('pending', 'failed_retryable')${where}`
      )
      .get(...params) as { c: number; oldest: string | null; maxAttempts: number | null };
    // The window runs from the moment the document GAVE UP, not from when it was created: an old
    // receipt that only now fails for good is a loss today. fiscal_documents has no such column;
    // the 'fiscal.document.failed' outbox event is written in the same transaction as the move
    // to failed_terminal (see fail()), so its created_at is that moment. SQLite's
    // 'YYYY-MM-DD HH:MM:SS' (UTC), so the bound has to be in that shape too.
    const sinceIso = new Date(nowMs - FAILED_TERMINAL_WINDOW_MS)
      .toISOString()
      .slice(0, 19)
      .replace('T', ' ');
    const failedTerminal = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM fiscal_documents
            WHERE status = 'failed_terminal'${where}
              AND id IN (SELECT aggregate_id FROM outbox
                          WHERE aggregate_type = 'fiscal_document'
                            AND event_type = 'fiscal.document.failed'
                            AND created_at >= ?)`
        )
        .get(...params, sinceIso) as { c: number }
    ).c;
    // Parked for a PFR check (see parkForPfrCheck): no failed event, so the window runs from the
    // PAYMENT_VOIDED attempt written in the same step.
    const needsPfrCheck = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM fiscal_documents
            WHERE status = 'failed_terminal' AND last_error LIKE ?${where}
              AND id IN (SELECT fiscal_document_id FROM fiscal_attempts
                          WHERE error_message = 'PAYMENT_VOIDED' AND completed_at >= ?)`
        )
        .get(`${PFR_CHECK_ERROR}%`, ...params, sinceIso) as { c: number }
    ).c;
    const last = this.db
      .prepare(
        `SELECT last_error FROM fiscal_documents
          WHERE status IN ('failed_retryable', 'failed_terminal') AND last_error IS NOT NULL${where}
          ORDER BY created_at DESC, rowid DESC LIMIT 1`
      )
      .get(...params) as { last_error: string } | undefined;

    // SQLite stores created_at as 'YYYY-MM-DD HH:MM:SS' in UTC; Date needs the T and the Z.
    const oldestMs = waiting.oldest ? Date.parse(`${waiting.oldest.replace(' ', 'T')}Z`) : NaN;
    const waitedMs = Number.isNaN(oldestMs) ? 0 : nowMs - oldestMs;
    const outage =
      waiting.c > 0 &&
      ((waiting.maxAttempts ?? 0) >= OUTAGE_AFTER_ATTEMPTS || waitedMs >= OUTAGE_AFTER_MS);
    return {
      waiting: waiting.c,
      failedTerminal,
      needsPfrCheck,
      ...(waiting.oldest && !Number.isNaN(oldestMs)
        ? { oldestWaitingSince: new Date(oldestMs).toISOString() }
        : {}),
      ...(last ? { lastError: classifyFiscalError(last.last_error) } : {}),
      // `outage` is only about receipts that are waiting for the PFR. A rejected receipt (a 4xx is
      // never retried) is a different problem: it makes the queue `degraded` but is not an
      // outage, so a fresh waiting receipt next to it must not read as "PFR nedostupan".
      outage,
      degraded: outage || failedTerminal > 0 || needsPfrCheck > 0,
    };
  }

  /**
   * One error line per outage, not one per tick: the first tick that sees the queue in outage
   * says so, and it stays quiet until the queue has fully drained and a new outage starts.
   */
  private noteOutage(): void {
    const status = this.queueStatus();
    if (status.waiting === 0) {
      this.outageLogged = false;
      return;
    }
    if (this.outageLogged || !status.outage) return;
    this.outageLogged = true;
    this.logger.error(
      {
        waiting: status.waiting,
        failedTerminal: status.failedTerminal,
        oldestWaitingSince: status.oldestWaitingSince,
        lastError: status.lastError,
      },
      `PFR nedostupan: ${status.waiting} fiskalnih računa čeka slanje`
    );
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

    const input = parseIssuePayload(doc.request_payload);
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
    // A receipt now waits up to 24 h for the PFR, so the money may be gone by the time it is sent.
    // Same test as resend(): a fiscal receipt for a voided or re-taken payment would be a false one.
    // No request is made. Terminal; the cloud is told it will never be issued ONLY when no earlier
    // attempt can have reached the PFR. An attempt that timed out, lost the connection or got a 5xx
    // may have been taken and the receipt issued, so that one is parked for a person to check at
    // the PFR first (no failed event, a distinct error), never declared "never issued".
    if (this.paymentNoLongerCovers(doc)) {
      this.recordAttempt(doc.id, attemptCount, doc.request_payload ?? '{}', null, 'PAYMENT_VOIDED');
      if (this.earlierAttemptMayHaveReachedPfr(doc.id)) {
        this.parkForPfrCheck(doc.id, attemptCount);
      } else {
        this.fail(doc.id, attemptCount, 'PAYMENT_VOIDED', false);
      }
      this.logger.error(
        { documentId: doc.id, orderId: doc.order_id },
        'Payment of a waiting fiscal document was voided or changed; the receipt was NOT sent to the PFR'
      );
      return;
    }
    const request = buildInvoiceRequest(
      {
        requestId: doc.id,
        invoiceType: doc.invoice_type,
        transactionType: doc.transaction_type,
        referentDocumentNumber: doc.referent_document_number,
      },
      input
    );
    const requestJson = JSON.stringify(request);

    // Written BEFORE the request leaves, so a process that dies mid-send still leaves an attempt with
    // no answer (http_status NULL). earlierAttemptMayHaveReachedPfr reads that as "may have been
    // issued", and the operator is told to check the PFR instead of "never issued".
    let attemptId: string | null = null;
    try {
      // A training document is chosen by the document, not by the profile or the current mode: the
      // owner may switch training off with one still waiting, and it must still never reach a real PFR.
      const provider =
        doc.receipt_kind === 'training'
          ? (this.forcedMock ??= new MockFiscalizationProvider())
          : this.resolveProvider(profile);
      attemptId = this.beginAttempt(doc.id, attemptCount, requestJson);
      const result = await provider.issueInvoice(profile, request);
      this.finishAttempt(attemptId, 200, null);
      if (this.succeed(doc.id, result)) this.enqueueOutboxEvent(doc);
    } catch (error) {
      if (error instanceof FiscalModeUnconfirmedError) {
        this.holdUntilModeKnown(doc.id, error.message);
        return;
      }
      // Any non-package throw (a stray runtime error) stays retryable. The package itself now maps a
      // 2xx without an invoice number, including a null body, to a terminal FiscalProviderError.
      const err = isFiscalProviderError(error)
        ? error
        : new FiscalProviderError(
            error instanceof Error ? error.message : 'Unknown fiscal error',
            true
          );
      if (attemptId) this.finishAttempt(attemptId, err.httpStatus ?? null, err.message);
      else
        this.recordAttempt(doc.id, attemptCount, requestJson, err.httpStatus ?? null, err.message);
      this.fail(doc.id, attemptCount, err.message, err.retryable);
    }
  }

  /** The attempt row for a request about to be sent: no status, no error, not completed. */
  private beginAttempt(documentId: string, attemptCount: number, requestPayload: string): string {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO fiscal_attempts (id, fiscal_document_id, attempt_count, request_payload)
         VALUES (?, ?, ?, ?)`
      )
      .run(id, documentId, attemptCount, requestPayload);
    return id;
  }

  private finishAttempt(
    attemptId: string,
    httpStatus: number | null,
    errorMessage: string | null
  ): void {
    this.db
      .prepare(
        `UPDATE fiscal_attempts SET http_status = ?, error_message = ?, completed_at = datetime('now')
          WHERE id = ?`
      )
      .run(httpStatus, errorMessage, attemptId);
  }

  /**
   * Parks a document while the cloud has not said whether this gateway is demo or live. No request
   * was made, so attempt_count and the attempt log stay untouched: counting this wait would push
   * the first receipts of a real restaurant into failed_terminal after the retry limit, which is
   * exactly the outage this guard must survive. The status guard keeps a racing attempt's result.
   */
  private holdUntilModeKnown(documentId: string, message: string): void {
    const nextAttemptAt = new Date(Date.now() + MODE_HOLD_DELAY_MS).toISOString();
    this.db
      .prepare(
        `UPDATE fiscal_documents SET status = 'failed_retryable', last_error = ?, next_attempt_at = ?
          WHERE id = ? AND status IN ('pending', 'failed_retryable')`
      )
      .run(message, nextAttemptAt, documentId);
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
  ): boolean {
    // Only a document still waiting for its answer may become succeeded: a row that already
    // settled (terminal failure, or issued by a racing attempt) must keep its number and state.
    const settled = this.db
      .prepare(
        `UPDATE fiscal_documents SET
           status = 'succeeded', invoice_number = ?, verification_url = ?, qr_code_base64 = ?,
           signature = ?, tax_items = ?, invoice_image_base64 = ?, sdc_date_time = ?,
           attempt_count = attempt_count + 1, last_error = NULL, next_attempt_at = NULL,
           completed_at = datetime('now')
         WHERE id = ? AND status IN ('pending', 'failed_retryable')`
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
    if (settled.changes === 0) {
      this.logger.error(
        { documentId, invoiceNumber: result.invoiceNumber },
        'PFR issued an invoice for a document that had already settled; the stored row was NOT overwritten — manual reconciliation required'
      );
      return false;
    }
    this.logger.info({ documentId, invoiceNumber: result.invoiceNumber }, 'Fiscal document issued');
    return true;
  }

  private fail(
    documentId: string,
    attemptCount: number,
    errorMessage: string,
    retryable: boolean
  ): void {
    let decision = retryDecision(attemptCount, retryable, this.retryPolicy);
    // The burst of attempts is spent, but the PFR was only unreachable (retryable): keep the receipt
    // in the queue and try again slowly rather than lose it. A rejection (retryable=false) never
    // gets here, it stays terminal.
    if (
      decision.terminal &&
      retryable &&
      attemptCount < this.retryPolicy.maxAttempts + this.outageRetries
    ) {
      decision = { terminal: false, delayMs: OUTAGE_RETRY_MS };
    }
    if (decision.terminal) {
      // The status guard makes the UPDATE the claim: only the call that actually moves the
      // document into failed_terminal emits the event, so it is sent once per document.
      const markTerminal = this.db.transaction(() => {
        const claimed = this.db
          .prepare(
            `UPDATE fiscal_documents SET status = 'failed_terminal', attempt_count = ?, last_error = ?, next_attempt_at = NULL
              WHERE id = ? AND status NOT IN ('failed_terminal', 'succeeded')`
          )
          .run(attemptCount, errorMessage, documentId);
        if (claimed.changes === 1) this.enqueueFailedEvent(documentId);
      });
      markTerminal();
      this.logger.error(
        { documentId, attemptCount, error: errorMessage },
        'Fiscal document failed terminally'
      );
      return;
    }

    const nextAttemptAt = new Date(Date.now() + decision.delayMs).toISOString();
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

  /**
   * Tells the cloud a document will never be issued, so owner reports do not show every sale
   * as fiscalized. Deliberately small: no request payload, image or items.
   */
  private enqueueFailedEvent(documentId: string): void {
    const doc = this.getById(documentId);
    if (!doc) return;
    // A training document is not a sale to report: its number is a mock one and the cloud has no
    // field to tell it apart, so nothing about it leaves this gateway.
    if (doc.receipt_kind === 'training') return;
    this.db
      .prepare(
        `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
         VALUES (?, 'fiscal_document', ?, 'fiscal.document.failed', ?)`
      )
      .run(
        randomUUID(),
        doc.id,
        JSON.stringify({
          id: doc.id,
          tenant_id: doc.tenant_id,
          location_id: doc.location_id,
          order_id: realOrderId(doc.order_id),
          invoice_type: doc.invoice_type,
          transaction_type: doc.transaction_type,
          total_amount_minor: doc.total_amount_minor,
          referent_document_number: doc.referent_document_number,
          last_error: doc.last_error,
          payments: parseTender(doc.payments),
        })
      );
  }

  /** Reports a succeeded fiscal document to cloud-api via the existing outbox sync path. */
  private enqueueOutboxEvent(doc: FiscalDocumentRow): void {
    const fresh = this.getById(doc.id);
    if (!fresh) return;
    // Same reason as enqueueFailedEvent: a MOCK- receipt must not reach the cloud as a fiscal one.
    if (fresh.receipt_kind === 'training') return;
    this.db
      .prepare(
        `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
         VALUES (?, 'fiscal_document', ?, 'fiscal.document.created', ?)`
      )
      .run(
        randomUUID(),
        fresh.id,
        // order_id is the order the cloud knows; order_key is the key stored here (differs only
        // for an Advance, which lives under advance:<orderId>).
        JSON.stringify({
          ...fresh,
          order_id: realOrderId(fresh.order_id),
          order_key: fresh.order_id,
          // A list, not the stored JSON text; null when the tender is unknown.
          payments: parseTender(fresh.payments),
        })
      );
  }
}
