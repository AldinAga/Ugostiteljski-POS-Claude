/**
 * PrintQueueService — local, persistent print job queue for the Site Gateway Print Service.
 *
 * Responsibilities (Phase 2 spec §53-56):
 *   - enqueue an "original" print job, idempotently (duplicate-print protection, §55);
 *   - enqueue an explicit reprint, which intentionally bypasses that protection (§55);
 *   - a background worker that picks up queued/failed_retryable jobs and attempts delivery;
 *   - exponential-backoff retry, capped at a max attempt count before failed_terminal;
 *   - printer failure never throws out of the worker loop and never touches order/payment
 *     state — it only ever mutates print_jobs rows (§56).
 */

import { randomUUID, createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Logger } from '../../core/logger.js';
import type { PrinterSender } from './printer-adapter.js';
import { TcpPrinterAdapter } from './printer-adapter.js';
import { inFlightWork } from '../../core/in-flight.js';

export type PrintJobStatus =
  'queued' | 'printing' | 'printed' | 'failed_retryable' | 'failed_terminal';

export interface PrintJobRow {
  id: string;
  tenant_id: string;
  location_id: string;
  document_type: string;
  document_id: string;
  printer_id: string;
  payload: string;
  payload_hash: string;
  status: PrintJobStatus;
  attempt_count: number;
  created_at: string;
  started_at: string | null;
  printed_at: string | null;
  next_attempt_at: string | null;
  last_error: string | null;
  is_reprint: number;
  requested_by: string | null;
}

export interface PrinterRow {
  id: string;
  name: string;
  location_id: string;
  connection_type: string;
  connection_target: string;
  paper_width: number;
  is_default: number;
  active: number;
  created_at: string;
  updated_at: string;
}

export interface EnqueueInput {
  tenantId?: string;
  locationId?: string;
  documentType: string;
  documentId: string;
  printerId: string;
  /** Pre-rendered content (base64-encoded ESC/POS byte stream). */
  payload: string;
  requestedBy?: string;
}

export interface ReprintInput {
  requestedBy?: string;
  reason?: string;
}

export interface RegisterPrinterInput {
  id?: string;
  name: string;
  locationId?: string;
  connectionType: 'network' | 'usb';
  connectionTarget: string;
  paperWidth: 58 | 80;
  isDefault?: boolean;
  active?: boolean;
}

export interface PrintQueueServiceOptions {
  maxAttempts?: number;
  pollIntervalMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  batchSize?: number;
  sender?: PrinterSender;
}

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_BASE_BACKOFF_MS = 2000;
const DEFAULT_MAX_BACKOFF_MS = 60000;
const DEFAULT_BATCH_SIZE = 5;

export class PrintQueueService {
  private readonly db: Database.Database;
  private readonly logger: Logger;
  private readonly sender: PrinterSender;
  private readonly maxAttempts: number;
  private readonly pollIntervalMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly batchSize: number;
  private intervalId: NodeJS.Timeout | null = null;
  private running = false;
  private ticking = false;

  constructor(db: Database.Database, logger: Logger, options: PrintQueueServiceOptions = {}) {
    this.db = db;
    this.logger = logger;
    this.sender = options.sender ?? new TcpPrinterAdapter().send;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.intervalId = setInterval(() => {
      void inFlightWork.track('print-queue', this.tick());
    }, this.pollIntervalMs);
    if (typeof this.intervalId.unref === 'function') {
      this.intervalId.unref();
    }
    this.logger.info('Print queue worker started');
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.logger.info('Print queue worker stopped');
  }

  hashPayload(payload: string): string {
    return createHash('sha256').update(payload).digest('hex');
  }

  /**
   * Enqueue an "original" print job. Idempotent: a stable identity of
   * (tenant, location, document_type, document_id) with is_reprint = 0 is enforced by a partial
   * unique index in the schema (see schema.sql) — mirroring the IdempotencyService pattern used
   * in apps/cloud-api, adapted to a queue where the job row itself is the idempotent record
   * rather than a separate idempotency-key table. Calling this repeatedly for the same document
   * (e.g. on client retry) returns the existing job instead of creating a duplicate.
   */
  enqueue(input: EnqueueInput): PrintJobRow {
    const tenantId = input.tenantId ?? '';
    const locationId = input.locationId ?? '';

    const existing = this.findOriginal(tenantId, locationId, input.documentType, input.documentId);
    if (existing) {
      this.logger.info(
        { jobId: existing.id, documentType: input.documentType, documentId: input.documentId },
        'Print job already exists for document (idempotent enqueue); returning existing job'
      );
      return existing;
    }

    const id = randomUUID();
    const payloadHash = this.hashPayload(input.payload);

    try {
      this.db
        .prepare(
          `INSERT INTO print_jobs (
             id, tenant_id, location_id, document_type, document_id, printer_id,
             payload, payload_hash, status, attempt_count, is_reprint, requested_by
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, 0, ?)`
        )
        .run(
          id,
          tenantId,
          locationId,
          input.documentType,
          input.documentId,
          input.printerId,
          input.payload,
          payloadHash,
          input.requestedBy ?? null
        );
    } catch {
      // Race: a concurrent request inserted the original job between our lookup and insert.
      // The unique index rejects the duplicate — fetch and return the winner instead of erroring.
      const winner = this.findOriginal(tenantId, locationId, input.documentType, input.documentId);
      if (winner) return winner;
      throw new Error('Failed to enqueue print job');
    }

    const created = this.getById(id);
    if (!created) throw new Error('Failed to read back enqueued print job');
    this.logger.info(
      { jobId: id, documentType: input.documentType, documentId: input.documentId },
      'Print job enqueued'
    );
    return created;
  }

  private findOriginal(
    tenantId: string,
    locationId: string,
    documentType: string,
    documentId: string
  ): PrintJobRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM print_jobs
         WHERE tenant_id = ? AND location_id = ? AND document_type = ? AND document_id = ? AND is_reprint = 0`
      )
      .get(tenantId, locationId, documentType, documentId) as PrintJobRow | undefined;
    return row ?? null;
  }

  /**
   * Explicit reprint (Phase 2 §55). Always inserts a new job row with is_reprint = 1 — this is a
   * deliberate user action and is exempt from the original-job duplicate-print protection.
   */
  reprint(originalJobId: string, input: ReprintInput = {}): PrintJobRow | null {
    const original = this.getById(originalJobId);
    if (!original) return null;

    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO print_jobs (
           id, tenant_id, location_id, document_type, document_id, printer_id,
           payload, payload_hash, status, attempt_count, is_reprint, requested_by, last_error
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, 1, ?, ?)`
      )
      .run(
        id,
        original.tenant_id,
        original.location_id,
        original.document_type,
        original.document_id,
        original.printer_id,
        original.payload,
        original.payload_hash,
        input.requestedBy ?? null,
        input.reason ? `REPRINT reason: ${input.reason}` : null
      );

    this.logger.info(
      { jobId: id, originalJobId, requestedBy: input.requestedBy, reason: input.reason },
      'Reprint job created (explicit user action, audited)'
    );

    return this.getById(id);
  }

  getById(id: string): PrintJobRow | null {
    const row = this.db.prepare('SELECT * FROM print_jobs WHERE id = ?').get(id) as
      PrintJobRow | undefined;
    return row ?? null;
  }

  listPrinters(): PrinterRow[] {
    return this.db.prepare('SELECT * FROM printers ORDER BY created_at ASC').all() as PrinterRow[];
  }

  getPrinter(id: string): PrinterRow | null {
    const row = this.db.prepare('SELECT * FROM printers WHERE id = ?').get(id) as
      PrinterRow | undefined;
    return row ?? null;
  }

  registerPrinter(input: RegisterPrinterInput): PrinterRow {
    const id = input.id ?? randomUUID();
    this.db
      .prepare(
        `INSERT INTO printers (id, name, location_id, connection_type, connection_target, paper_width, is_default, active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           location_id = excluded.location_id,
           connection_type = excluded.connection_type,
           connection_target = excluded.connection_target,
           paper_width = excluded.paper_width,
           is_default = excluded.is_default,
           active = excluded.active,
           updated_at = datetime('now')`
      )
      .run(
        id,
        input.name,
        input.locationId ?? '',
        input.connectionType,
        input.connectionTarget,
        input.paperWidth,
        input.isDefault ? 1 : 0,
        input.active === false ? 0 : 1
      );
    const printer = this.getPrinter(id);
    if (!printer) throw new Error('Failed to read back registered printer');
    return printer;
  }

  /** Exponential backoff, capped at maxBackoffMs. attemptCount is 1-based (first failed attempt = 1). */
  private computeBackoffMs(attemptCount: number): number {
    const backoff = this.baseBackoffMs * Math.pow(2, Math.max(0, attemptCount - 1));
    return Math.min(backoff, this.maxBackoffMs);
  }

  /** One worker tick: pick up due queued/failed_retryable jobs and attempt delivery. */
  async tick(): Promise<void> {
    if (this.ticking) return; // avoid overlapping ticks if a send is slow
    this.ticking = true;
    try {
      const nowIso = new Date().toISOString();
      const due = this.db
        .prepare(
          `SELECT * FROM print_jobs
           WHERE status = 'queued'
              OR (status = 'failed_retryable' AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
           ORDER BY created_at ASC
           LIMIT ?`
        )
        .all(nowIso, this.batchSize) as PrintJobRow[];

      for (const job of due) {
        await this.attempt(job);
      }
    } catch (error) {
      this.logger.error({ err: error }, 'Print queue tick failed');
    } finally {
      this.ticking = false;
    }
  }

  private async attempt(job: PrintJobRow): Promise<void> {
    const printer = this.getPrinter(job.printer_id);
    const attemptCount = job.attempt_count + 1;

    this.db
      .prepare(
        `UPDATE print_jobs SET status = 'printing', started_at = datetime('now'), attempt_count = ? WHERE id = ?`
      )
      .run(attemptCount, job.id);

    if (!printer || !printer.active) {
      this.fail(job.id, attemptCount, printer ? 'PRINTER_INACTIVE' : 'PRINTER_NOT_FOUND', true);
      return;
    }

    if (printer.connection_type !== 'network') {
      // USB is a documented future extension point (needs a native driver binding) — fail
      // clearly and terminally rather than pretending to support it or crashing the process.
      this.fail(
        job.id,
        attemptCount,
        `UNSUPPORTED_CONNECTION_TYPE:${printer.connection_type}`,
        false
      );
      return;
    }

    let payload: Buffer;
    try {
      payload = Buffer.from(job.payload, 'base64');
    } catch {
      this.fail(job.id, attemptCount, 'INVALID_PAYLOAD_ENCODING', false);
      return;
    }

    try {
      const result = await this.sender(printer.connection_target, payload);
      if (result.success) {
        this.db
          .prepare(
            `UPDATE print_jobs SET status = 'printed', printed_at = datetime('now'), last_error = NULL, next_attempt_at = NULL WHERE id = ?`
          )
          .run(job.id);
        this.logger.info({ jobId: job.id, printerId: printer.id }, 'Print job delivered');
      } else {
        // Printer failure never rolls back order/payment state (Phase 2 §56) — this module has
        // no coupling to that state at all. It only records failure; retry/reprint policy owns
        // what happens next.
        this.fail(job.id, attemptCount, result.error ?? 'PRINTER_SEND_FAILED', true);
      }
    } catch (error) {
      // Defensive: the sender contract promises never to throw, but guarantee the gateway
      // process can never crash because a printer misbehaved.
      const message = error instanceof Error ? error.message : 'Unknown printer error';
      this.fail(job.id, attemptCount, message, true);
    }
  }

  private fail(
    jobId: string,
    attemptCount: number,
    errorMessage: string,
    retryable: boolean
  ): void {
    const terminal = !retryable || attemptCount >= this.maxAttempts;
    if (terminal) {
      this.db
        .prepare(
          `UPDATE print_jobs SET status = 'failed_terminal', last_error = ?, next_attempt_at = NULL WHERE id = ?`
        )
        .run(errorMessage, jobId);
      this.logger.warn({ jobId, attemptCount, error: errorMessage }, 'Print job failed terminally');
      return;
    }

    const backoffMs = this.computeBackoffMs(attemptCount);
    const nextAttemptAt = new Date(Date.now() + backoffMs).toISOString();
    this.db
      .prepare(
        `UPDATE print_jobs SET status = 'failed_retryable', last_error = ?, next_attempt_at = ? WHERE id = ?`
      )
      .run(errorMessage, nextAttemptAt, jobId);
    this.logger.warn(
      { jobId, attemptCount, error: errorMessage, nextAttemptAt },
      'Print job failed, will retry'
    );
  }
}
