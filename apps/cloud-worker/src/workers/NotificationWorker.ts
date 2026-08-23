import { UnrecoverableError } from 'bullmq';
import type { Logger } from 'pino';
import { JobProcessor } from '../queue/processor.js';
import { JOB_TYPES, QUEUE_NAMES, pushConfig } from '../config/index.js';
import { logger as rootLogger } from '../config/logger.js';
import { getDb } from '../db/index.js';
import {
  DrizzleDeliveryStore,
  PermanentPushError,
  PushDeliveryService,
  createPushProvider,
  type DeliveryStore,
  type PushDeliveryResult,
  type PushProvider,
  type ReceiptScheduler,
} from '../notifications/index.js';
import type { JobMetadata } from '../types/jobs.js';

/**
 * Supported notification channels.
 *
 * Mirrors notification_channel in apps/cloud-api/src/database/schema/index.ts
 * (`in_app` | `push` | `email`). Only `push` is ever enqueued onto this queue
 * — cloud-api writes in-app deliveries straight to the DB and records email
 * as an honest "reserved adapter" failure (see notification-dispatch.service.ts).
 */
export type NotificationChannel = 'in_app' | 'push' | 'email';

/**
 * Job payload as produced by
 * apps/cloud-api/src/modules/notifications/providers/bullmq-queue.provider.ts.
 * The field names below are load-bearing — they must match that producer
 * exactly (job name 'notification:push' on queue 'notification').
 */
export interface NotificationPayload {
  channel: NotificationChannel;
  /** employees.id of the recipient. */
  recipient_id: string;
  tenant_id: string;
  /** notification_events.id (the producer names this template_id). */
  template_id: string;
  /** `{ title, body, ...event.data }` as flattened by the producer. */
  variables: Record<string, unknown>;
  transport?: {
    /** Tokens as of ENQUEUE time. Informational only — see below. */
    tokens?: Array<{ token: string; platform: string }>;
    /** notification_deliveries.id — the row this job must reconcile. */
    notificationDeliveryId?: string;
  } & Record<string, unknown>;
}

export interface NotificationResult {
  notification_id: string;
  channel: NotificationChannel;
  status: PushDeliveryResult['status'];
  accepted_tokens: number;
  revoked_tokens: number;
  provider_message_id?: string;
  /** How many provider tickets were persisted for the delayed receipts pass. */
  tickets?: number;
  /** True when the delayed receipts poll was enqueued (i.e. `delivered` is reachable). */
  receipt_check_scheduled?: boolean;
  sent_at: string;
}

/**
 * NotificationWorker — consumer for the `notification` queue.
 *
 * Before this existed the push channel was dead end to end: cloud-api
 * enqueued a job, honestly recorded the delivery as `queued`, and nothing
 * ever sent it. This worker sends via a real PushProvider and reconciles the
 * notification_deliveries row to `sent` or `failed`.
 *
 * Retry policy is BullMQ's, not ours: transient failures propagate a normal
 * Error so the job's own attempts/backoff (attempts=3, exponential 1000ms,
 * set by the producer) apply; permanent failures propagate
 * UnrecoverableError so BullMQ stops retrying immediately.
 */
export class NotificationWorker extends JobProcessor<NotificationPayload, NotificationResult> {
  readonly queueName = QUEUE_NAMES.NOTIFICATION;
  readonly jobType = JOB_TYPES.NOTIFICATION_PUSH;

  private readonly log: Logger;
  private readonly provider: PushProvider;
  private readonly store: DeliveryStore | null;
  /**
   * Absent by default ON PURPOSE: constructing a BullMQ Queue here would open
   * a Redis connection just to build the worker (and break unit construction).
   * buildWorkerRegistry() supplies the real one; without it deliveries are
   * still sent and reconciled to `sent`, they just never reach `delivered`.
   */
  private readonly receiptScheduler: ReceiptScheduler | undefined;

  /**
   * Dependencies are injectable so the job logic is unit-testable without
   * Redis, Postgres or network access. Defaults wire the real ones.
   */
  constructor(
    options: {
      provider?: PushProvider;
      store?: DeliveryStore | null;
      logger?: Logger;
      receiptScheduler?: ReceiptScheduler;
    } = {}
  ) {
    super();
    this.log = options.logger ?? rootLogger.child({ worker: 'NotificationWorker' });
    this.provider = options.provider ?? createPushProvider();
    this.receiptScheduler = options.receiptScheduler;
    if (options.store !== undefined) {
      this.store = options.store;
    } else {
      const db = getDb();
      this.store = db ? new DrizzleDeliveryStore(db) : null;
    }
  }

  async process(payload: NotificationPayload, metadata: JobMetadata): Promise<NotificationResult> {
    if (payload.channel !== 'push') {
      // cloud-api never enqueues these; if one shows up it is a contract
      // break, not something a retry can fix.
      throw new UnrecoverableError(
        `Channel '${payload.channel}' is not deliverable by cloud-worker; only 'push' is queued (in_app is written directly by cloud-api, email is a reserved adapter).`
      );
    }

    const deliveryId = payload.transport?.notificationDeliveryId ?? metadata.job_id;
    if (!deliveryId) {
      throw new UnrecoverableError(
        'Push job carries no notificationDeliveryId; there is no delivery row to reconcile.'
      );
    }

    if (!this.store) {
      // No DATABASE_URL: we could technically fire the push, but we could
      // not record it, so the delivery would stay 'queued' forever and a
      // retry would re-send. Refuse loudly instead of half-working.
      throw new Error(
        'DATABASE_URL is not configured for cloud-worker; push deliveries cannot be reconciled. Job left for retry.'
      );
    }

    const { title, body, data } = splitVariables(payload.variables);

    const service = new PushDeliveryService(
      this.provider,
      this.store,
      this.log,
      this.receiptScheduler,
      {
        firstDelayMs: pushConfig.receiptFirstDelayMs,
        maxChecks: pushConfig.receiptMaxChecks,
      }
    );

    try {
      const result = await service.deliver({
        deliveryId,
        tenantId: payload.tenant_id,
        employeeId: payload.recipient_id,
        title,
        body,
        data: { ...data, notificationEventId: payload.template_id },
        attempt: metadata.attempt,
        maxAttempts: metadata.max_attempts,
      });

      return {
        notification_id: deliveryId,
        channel: 'push',
        status: result.status,
        accepted_tokens: result.acceptedTokens,
        revoked_tokens: result.revokedTokens.length,
        ...(result.providerMessageId ? { provider_message_id: result.providerMessageId } : {}),
        tickets: result.tickets?.length ?? 0,
        receipt_check_scheduled: result.receiptCheckScheduled ?? false,
        sent_at: new Date().toISOString(),
      };
    } catch (error) {
      if (error instanceof PermanentPushError) {
        // Delivery row is already reconciled to 'failed' by the service.
        // Tell BullMQ to stop retrying — this is its native mechanism.
        throw new UnrecoverableError(error.message);
      }
      // TransientPushError and anything unexpected: normal throw, BullMQ
      // reschedules with its configured exponential backoff.
      throw error;
    }
  }
}

/**
 * The producer flattens `{ title, body, ...event.data }` into `variables`.
 * Pull the two known keys back out and treat the rest as push data payload.
 */
function splitVariables(variables: Record<string, unknown> | undefined): {
  title: string;
  body: string;
  data: Record<string, unknown>;
} {
  const { title, body, ...rest } = variables ?? {};
  return {
    title: typeof title === 'string' && title.length > 0 ? title : 'Notification',
    body: typeof body === 'string' ? body : '',
    data: rest,
  };
}
