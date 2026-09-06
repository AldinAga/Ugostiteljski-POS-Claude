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
  createEmailProvider,
  createPushProvider,
  type DeliveryScope,
  type DeliveryStore,
  type EmailProvider,
  type PushDeliveryResult,
  type PushProvider,
  type ReceiptScheduler,
} from '../notifications/index.js';
import type { JobMetadata } from '../types/jobs.js';

/**
 * Supported notification channels.
 *
 * Mirrors notification_channel in apps/cloud-api/src/database/schema/index.ts
 * (`in_app` | `push` | `email`). `push` and `email` are both enqueued onto
 * this queue as distinct job names (`notification:push` / `notification:email`)
 * — cloud-api writes in-app deliveries straight to the DB, so `in_app` must
 * never arrive here.
 */
export type NotificationChannel = 'in_app' | 'push' | 'email';

/**
 * Job payload as produced by
 * apps/cloud-api/src/modules/notifications/providers/bullmq-queue.provider.ts.
 * The field names below are load-bearing — they must match that producer
 * exactly (job names 'notification:push' / 'notification:email' on queue
 * 'notification'). This shape is declared a second time there as
 * NotificationQueueJob; a change to either side must be applied to both.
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
    /** Push only. Tokens as of ENQUEUE time. Informational only — see below. */
    tokens?: Array<{ token: string; platform: string }>;
    /** notification_deliveries.id — the row this job must reconcile. */
    notificationDeliveryId?: string;
    /** Email only. The recipient address resolved by cloud-api at enqueue time. */
    to?: string;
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
 * ever sent it. This worker sends push via a real PushProvider and email via
 * a real EmailProvider, reconciling the notification_deliveries row to
 * `sent` or `failed` in both cases.
 *
 * createWorker() binds ONE processor to the whole `notification` queue —
 * there is no per-job-name dispatch at the BullMQ layer — so both
 * 'notification:push' and 'notification:email' jobs land here and this
 * class routes on `payload.channel` itself. Any channel this switch does not
 * recognise (in_app, or a future one nobody wired up yet) must fail loudly:
 * a delivery that silently never reconciles is worse than one that dies
 * visibly in the DLQ.
 *
 * Retry policy is BullMQ's, not ours: transient failures propagate a normal
 * Error so the job's own attempts/backoff (attempts=3, exponential 1000ms,
 * set by the producer) apply; permanent failures propagate
 * UnrecoverableError so BullMQ stops retrying immediately. Both push and
 * email classify their own failures (push: invalid token / transient /
 * permanent; email: EmailDeliveryResult.retryable, see email.types.ts) so a
 * deterministically-doomed send — no provider configured, a rejected
 * address — fails once instead of burning the full retry budget first.
 */
export class NotificationWorker extends JobProcessor<NotificationPayload, NotificationResult> {
  readonly queueName = QUEUE_NAMES.NOTIFICATION;
  // Descriptive only: createWorker() does not dispatch on this (see class
  // doc above). It names the job type this worker was first built for.
  readonly jobType = JOB_TYPES.NOTIFICATION_PUSH;

  private readonly log: Logger;
  private readonly provider: PushProvider;
  private readonly emailProvider: EmailProvider;
  private readonly store: DeliveryStore | null;
  /**
   * Absent by default ON PURPOSE: constructing a BullMQ Queue here would open
   * a Redis connection just to build the worker (and break unit construction).
   * buildWorkerRegistry() supplies the real one; without it deliveries are
   * still sent and reconciled to `sent`, they just never reach `delivered`.
   * Push-only: email has no receipts pass to schedule.
   */
  private readonly receiptScheduler: ReceiptScheduler | undefined;

  /**
   * Dependencies are injectable so the job logic is unit-testable without
   * Redis, Postgres or network access. Defaults wire the real ones.
   */
  constructor(
    options: {
      provider?: PushProvider;
      emailProvider?: EmailProvider;
      store?: DeliveryStore | null;
      logger?: Logger;
      receiptScheduler?: ReceiptScheduler;
    } = {}
  ) {
    super();
    this.log = options.logger ?? rootLogger.child({ worker: 'NotificationWorker' });
    this.provider = options.provider ?? createPushProvider();
    this.emailProvider = options.emailProvider ?? createEmailProvider();
    this.receiptScheduler = options.receiptScheduler;
    if (options.store !== undefined) {
      this.store = options.store;
    } else {
      const db = getDb();
      this.store = db ? new DrizzleDeliveryStore(db) : null;
    }
  }

  async process(payload: NotificationPayload, metadata: JobMetadata): Promise<NotificationResult> {
    if (payload.channel === 'email') {
      return this.processEmail(payload, metadata);
    }

    if (payload.channel !== 'push') {
      // cloud-api never enqueues these; if one shows up it is a contract
      // break, not something a retry can fix.
      throw new UnrecoverableError(
        `Channel '${payload.channel}' is not deliverable by cloud-worker; only 'push' and 'email' are queued (in_app is written directly by cloud-api).`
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

  /**
   * Email half of process(). Kept inline rather than split into a
   * PushDeliveryService-style class: email has none of the fan-out
   * (multiple tokens), revocation, or delayed-receipts complexity that
   * justified pulling push's logic out, so a second service class would
   * just be indirection around one send() call and two DB writes.
   */
  private async processEmail(
    payload: NotificationPayload,
    metadata: JobMetadata
  ): Promise<NotificationResult> {
    const deliveryId = payload.transport?.notificationDeliveryId;
    if (!deliveryId) {
      // No id at all means no row to reconcile even as 'failed' — mirrors
      // the push worker's identical guard above.
      throw new UnrecoverableError(
        'Email job carries no notificationDeliveryId; there is no delivery row to reconcile.'
      );
    }

    if (!this.store) {
      // Same reasoning as the push path: sending without being able to
      // record the outcome would leave the row 'queued' forever.
      throw new Error(
        'DATABASE_URL is not configured for cloud-worker; email deliveries cannot be reconciled. Job left for retry.'
      );
    }

    const scope: DeliveryScope = {
      deliveryId,
      tenantId: payload.tenant_id,
      employeeId: payload.recipient_id,
    };

    // --- Idempotency ---------------------------------------------------
    // A BullMQ retry (or a duplicated job) must not double-send an email.
    const currentStatus = await this.store.getDeliveryStatus(scope);
    if (currentStatus === null) {
      // Covers both "the row is gone" and "the row belongs to another
      // tenant/employee" — neither is this job's to reconcile.
      throw new UnrecoverableError(
        `No notification_deliveries row ${deliveryId} for tenant ${payload.tenant_id} / employee ${payload.recipient_id}; nothing to reconcile.`
      );
    }
    if (currentStatus === 'sent' || currentStatus === 'delivered') {
      this.log.info(
        { delivery_id: deliveryId, status: currentStatus },
        'Email delivery already reconciled; skipping re-send'
      );
      return {
        notification_id: deliveryId,
        channel: 'email',
        status: 'skipped',
        accepted_tokens: 0,
        revoked_tokens: 0,
        sent_at: new Date().toISOString(),
      };
    }

    const to = payload.transport?.to;
    if (typeof to !== 'string' || to.length === 0) {
      // Malformed job, but the row IS reachable — fail it honestly rather
      // than leaving it 'queued' forever (never fake success, never a
      // silent drop; see Global Constraint 3).
      const error = 'Email job carries no transport.to address; cannot send.';
      await this.store.markFailed(scope, error);
      throw new UnrecoverableError(error);
    }

    const { title, body } = splitVariables(payload.variables);

    let result;
    try {
      result = await this.emailProvider.send({ to, subject: title, body });
    } catch (error) {
      // A provider throwing is a bug or an unclassifiable infra failure —
      // same treatment as a push provider throw: let BullMQ retry via its
      // own backoff, never mark the row sent or failed on a bare throw.
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Email provider threw: ${reason}`);
    }

    if (result.status === 'sent') {
      await this.store.markSent(scope, result.providerMessageId);
      this.log.info(
        { delivery_id: deliveryId, provider_message_id: result.providerMessageId },
        'Email delivery reconciled to sent'
      );
      return {
        notification_id: deliveryId,
        channel: 'email',
        status: 'sent',
        accepted_tokens: 1,
        revoked_tokens: 0,
        ...(result.providerMessageId ? { provider_message_id: result.providerMessageId } : {}),
        sent_at: new Date().toISOString(),
      };
    }

    const error = result.error ?? 'Email provider reported failure with no reason.';

    // Mirrors the push path's PermanentPushError/TransientPushError split:
    // EmailProvider.send() now classifies WHY it failed via `retryable` (see
    // email.types.ts). EMAIL_PROVIDER=noop is the default on an unconfigured
    // deployment, and its failure is deterministic — retrying it three times
    // (the default BullMQ attempts) would only spend three delivery-status
    // reads, three markFailed writes and three error logs to arrive at the
    // exact same honest failure a single attempt already reached. So a
    // non-retryable result throws UnrecoverableError immediately, same as
    // push's PermanentPushError; only a genuinely retryable result (upstream
    // 5xx, 429, network error, timeout) gets a plain throw so BullMQ's own
    // attempts/backoff decides whether to try again.
    if (result.retryable !== false && metadata.attempt < metadata.max_attempts) {
      // Leave the row at 'queued' — it is genuinely still queued, another
      // attempt is scheduled. Do NOT write 'failed' yet, that would be a lie:
      // the row would read `failed` for the whole backoff window, and a later
      // successful attempt would call markSent(), which clears `error` but not
      // `failedAt` — leaving a row with BOTH sentAt and failedAt, a state the
      // push path can never produce. Same rule as PushDeliveryService's
      // `isFinalAttempt` guard.
      this.log.warn(
        {
          delivery_id: deliveryId,
          attempt: metadata.attempt,
          max_attempts: metadata.max_attempts,
          error,
        },
        'Email delivery transiently failed; will retry'
      );
      throw new Error(error);
    }

    await this.store.markFailed(scope, error);
    this.log.error({ delivery_id: deliveryId, error }, 'Email delivery reconciled to failed');
    // Either the failure is permanent, or it was retryable and the retry
    // budget is now spent. Both leave the row honestly `failed` and stop
    // BullMQ from scheduling further attempts — the same UnrecoverableError
    // PushDeliveryService raises in both of its final-outcome cases.
    throw new UnrecoverableError(error);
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
