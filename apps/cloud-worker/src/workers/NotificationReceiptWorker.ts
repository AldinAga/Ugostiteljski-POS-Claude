import { UnrecoverableError } from 'bullmq';
import type { Logger } from 'pino';
import { JobProcessor } from '../queue/processor.js';
import { JOB_TYPES, QUEUE_NAMES, pushConfig } from '../config/index.js';
import { logger as rootLogger } from '../config/logger.js';
import { getDb } from '../db/index.js';
import {
  DrizzleDeliveryStore,
  PushReceiptService,
  createPushReceiptProvider,
  type DeliveryStore,
  type PushReceiptProvider,
  type ReceiptCheckPayload,
  type ReceiptCheckResult,
  type ReceiptScheduler,
} from '../notifications/index.js';
import type { JobMetadata } from '../types/jobs.js';

export interface NotificationReceiptResult {
  notification_id: string;
  status: ReceiptCheckResult['status'];
  revoked_tokens: number;
  pending_tickets: number;
  reason?: string;
  checked_at: string;
}

/**
 * NotificationReceiptWorker — consumer for the `notification-receipts` queue.
 *
 * Runs the delayed second half of the Expo handshake. Jobs land here because
 * PushDeliveryService enqueued a DELAYED BullMQ job after a successful send
 * (and because this worker re-enqueues another one when receipts are not
 * available yet) — there is no polling loop and no in-process timer.
 *
 * Failure policy mirrors NotificationWorker: a transient lookup failure throws
 * a plain Error so BullMQ's attempts/backoff apply; a contract break throws
 * UnrecoverableError. A receipt that simply is not published yet is NEITHER —
 * it is a successful job whose result is 'pending'.
 */
export class NotificationReceiptWorker extends JobProcessor<
  ReceiptCheckPayload,
  NotificationReceiptResult
> {
  readonly queueName = QUEUE_NAMES.NOTIFICATION_RECEIPTS;
  readonly jobType = JOB_TYPES.NOTIFICATION_RECEIPT_CHECK;

  private readonly log: Logger;
  private readonly provider: PushReceiptProvider;
  private readonly store: DeliveryStore | null;
  private readonly scheduler: ReceiptScheduler;
  private readonly recheckDelayMs: number;

  constructor(options: {
    /** Required in production: the scheduler used to arrange the NEXT poll. */
    scheduler: ReceiptScheduler;
    provider?: PushReceiptProvider;
    store?: DeliveryStore | null;
    logger?: Logger;
    recheckDelayMs?: number;
  }) {
    super();
    this.log = options.logger ?? rootLogger.child({ worker: 'NotificationReceiptWorker' });
    this.provider = options.provider ?? createPushReceiptProvider();
    this.scheduler = options.scheduler;
    this.recheckDelayMs = options.recheckDelayMs ?? pushConfig.receiptRecheckDelayMs;
    if (options.store !== undefined) {
      this.store = options.store;
    } else {
      const db = getDb();
      this.store = db ? new DrizzleDeliveryStore(db) : null;
    }
  }

  async process(
    payload: ReceiptCheckPayload,
    _metadata: JobMetadata
  ): Promise<NotificationReceiptResult> {
    if (!payload?.deliveryId || !payload?.tenantId) {
      throw new UnrecoverableError(
        'Receipt-check job carries no deliveryId/tenantId; there is no delivery row to reconcile.'
      );
    }

    if (!this.store) {
      // Same reasoning as NotificationWorker: without the database there is
      // nowhere to record the outcome, so completing the job would be a lie.
      throw new Error(
        'DATABASE_URL is not configured for cloud-worker; push receipts cannot be reconciled. Job left for retry.'
      );
    }

    const service = new PushReceiptService(this.provider, this.store, this.scheduler, this.log);

    const result = await service.check({
      deliveryId: payload.deliveryId,
      tenantId: payload.tenantId,
      check: payload.check > 0 ? payload.check : 1,
      maxChecks: payload.maxChecks > 0 ? payload.maxChecks : pushConfig.receiptMaxChecks,
      recheckDelayMs: this.recheckDelayMs,
    });

    return {
      notification_id: result.deliveryId,
      status: result.status,
      revoked_tokens: result.revokedTokens.length,
      pending_tickets: result.pendingTicketIds.length,
      ...(result.reason ? { reason: result.reason } : {}),
      checked_at: new Date().toISOString(),
    };
  }
}
