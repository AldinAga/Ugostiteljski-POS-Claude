import { UnrecoverableError } from 'bullmq';
import type { Logger } from 'pino';
import { JobProcessor } from '../queue/processor.js';
import { demoBlockedReason, demoMailRecipient } from '@pos/contracts';
import { JOB_TYPES, QUEUE_NAMES, demoMailConfig, pushConfig } from '../config/index.js';
import { logger as rootLogger } from '../config/logger.js';
import { getDb } from '../db/index.js';
import {
  DrizzleDeliveryStore,
  PermanentPushError,
  PushDeliveryService,
  createEmailProvider,
  createPushProvider,
  createWebhookProvider,
  type DeliveryScope,
  type DeliveryStore,
  type EmailProvider,
  type PushDeliveryResult,
  type PushProvider,
  type ReceiptScheduler,
  type WebhookProvider,
} from '../notifications/index.js';
import type { JobMetadata } from '../types/jobs.js';

/**
 * Supported notification channels.
 *
 * Mirrors notification_channel in apps/cloud-api/src/database/schema/index.ts
 * (`in_app` | `push` | `email` | `webhook`). The latter three are enqueued
 * onto this queue as distinct job names (`notification:push` /
 * `notification:email` / `notification:webhook`) — cloud-api writes in-app
 * deliveries straight to the DB, so `in_app` must never arrive here.
 */
export type NotificationChannel = 'in_app' | 'push' | 'email' | 'webhook';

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
  /**
   * employees.id of the recipient, or null for `webhook` — which is addressed
   * to the tenant's system and has no recipient employee. The producer sends
   * an explicit null rather than omitting the key, so this consumer can tell
   * "no recipient by design" from a producer that forgot to set it.
   */
  recipient_id: string | null;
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
    /** Webhook only. The tenant's endpoint, resolved tenant-scoped by cloud-api
     *  at enqueue time — never re-resolved here. */
    url?: string;
    /** Webhook only. That endpoint's signing secret. Never logged, and never
     *  written into notification_deliveries.error. */
    secret?: string;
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
 * ever sent it. This worker sends push via a real PushProvider, email via a
 * real EmailProvider and webhooks via a real WebhookProvider, reconciling the
 * notification_deliveries row to `sent` or `failed` in every case.
 *
 * createWorker() binds ONE processor to the whole `notification` queue —
 * there is no per-job-name dispatch at the BullMQ layer — so
 * 'notification:push', 'notification:email' and 'notification:webhook' jobs
 * all land here and this class routes on `payload.channel` itself. Any channel this switch does not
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
  private readonly webhookProvider: WebhookProvider;
  private readonly demoMailAllowlist: string | null;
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
      webhookProvider?: WebhookProvider;
      store?: DeliveryStore | null;
      logger?: Logger;
      receiptScheduler?: ReceiptScheduler;
      /** Canonical DEMO_MAIL_ALLOWLIST address; defaults to the validated env value. */
      demoMailAllowlist?: string | null;
    } = {}
  ) {
    super();
    this.log = options.logger ?? rootLogger.child({ worker: 'NotificationWorker' });
    this.demoMailAllowlist =
      options.demoMailAllowlist !== undefined
        ? options.demoMailAllowlist
        : demoMailConfig.allowlist;
    if (options.demoMailAllowlist === undefined && demoMailConfig.problem) {
      this.log.error(demoMailConfig.problem);
    }
    this.provider = options.provider ?? createPushProvider();
    this.emailProvider = options.emailProvider ?? createEmailProvider();
    this.webhookProvider = options.webhookProvider ?? createWebhookProvider();
    this.receiptScheduler = options.receiptScheduler;
    if (options.store !== undefined) {
      this.store = options.store;
    } else {
      const db = getDb();
      this.store = db ? new DrizzleDeliveryStore(db) : null;
    }
  }

  async process(payload: NotificationPayload, metadata: JobMetadata): Promise<NotificationResult> {
    payload = await this.refuseDemoTenant(payload, metadata);

    if (payload.channel === 'email') {
      return this.processEmail(payload, metadata);
    }

    if (payload.channel === 'webhook') {
      return this.processWebhook(payload, metadata);
    }

    if (payload.channel !== 'push') {
      // cloud-api never enqueues these; if one shows up it is a contract
      // break, not something a retry can fix.
      throw new UnrecoverableError(
        `Channel '${payload.channel}' is not deliverable by cloud-worker; only 'push', 'email' and 'webhook' are queued (in_app is written directly by cloud-api).`
      );
    }

    const deliveryId = payload.transport?.notificationDeliveryId ?? metadata.job_id;
    if (!deliveryId) {
      throw new UnrecoverableError(
        'Push job carries no notificationDeliveryId; there is no delivery row to reconcile.'
      );
    }

    // `recipient_id` became nullable when webhook joined this payload, and a
    // webhook legitimately has none. Push does not: it resolves device tokens
    // FOR an employee, so a push job without one is malformed and no retry can
    // repair it. Asserted rather than coerced — passing `undefined` through
    // would make PushDeliveryService look up tokens for nobody and report an
    // empty, successful-looking fan-out.
    const pushRecipientId = payload.recipient_id;
    if (!pushRecipientId) {
      throw new UnrecoverableError(
        'Push job carries no recipient_id; there is no employee whose device tokens could be resolved.'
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
        employeeId: pushRecipientId,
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
   * Second line of defence behind cloud-api's dispatch guard: a job that names a demo
   * tenant (tenants.is_demo, read from the database by the job's tenant id) must never
   * reach a real provider, whatever put it on the queue. The delivery row is failed with
   * a reason and the job stops retrying. E-mail to the single DEMO_MAIL_ALLOWLIST address
   * is the only exception. No store means the channel methods below refuse anyway.
   */
  private async refuseDemoTenant(
    payload: NotificationPayload,
    metadata: JobMetadata
  ): Promise<NotificationPayload> {
    if (!this.store || !['push', 'email', 'webhook'].includes(payload.channel)) return payload;
    // A throwing lookup propagates: nothing was sent and BullMQ retries (fail closed).
    const state = await this.store.getTenantDemoState(payload.tenant_id);
    if (state === 'live') return payload;

    // Only a known demo tenant gets the e-mail exception, and then the provider is handed the
    // canonical allowlist address, never the job's own string.
    if (state === 'demo' && payload.channel === 'email') {
      const to = payload.transport?.to;
      const allowed = typeof to === 'string' ? demoMailRecipient(to, this.demoMailAllowlist) : null;
      if (allowed) return { ...payload, transport: { ...payload.transport, to: allowed } };
    }

    const error = demoBlockedReason(payload.channel, state === 'demo' ? 'demo' : 'unknown');
    const deliveryId =
      payload.transport?.notificationDeliveryId ??
      (payload.channel === 'push' ? metadata.job_id : undefined);
    // Claim, don't overwrite: a row already sent/delivered/failed by another attempt stays.
    const claimed = deliveryId
      ? await this.store.markFailedIfQueued(
          {
            deliveryId,
            tenantId: payload.tenant_id,
            employeeId: payload.recipient_id ?? undefined,
          },
          error
        )
      : false;
    this.log.warn(
      { delivery_id: deliveryId, channel: payload.channel, state, row_failed: claimed },
      error
    );
    throw new UnrecoverableError(error);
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
      employeeId: payload.recipient_id ?? undefined,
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

  /**
   * Webhook half of process(). Same structure as processEmail, deliberately:
   * one send() and two DB writes, with the identical idempotency guard,
   * malformed-job guard and final-attempt rule. Divergence between the two
   * would be a defect, not a feature.
   *
   * The one real difference is the scope: a webhook delivery row has
   * employee_id NULL, so `scope.employeeId` is undefined and the store simply
   * omits that predicate (delivery.store.ts builds it conditionally). The
   * delivery id and tenant id still scope the row, and the tenant id is the
   * predicate that matters — it is what stops one tenant's job reconciling
   * another tenant's row.
   */
  private async processWebhook(
    payload: NotificationPayload,
    metadata: JobMetadata
  ): Promise<NotificationResult> {
    const deliveryId = payload.transport?.notificationDeliveryId;
    if (!deliveryId) {
      throw new UnrecoverableError(
        'Webhook job carries no notificationDeliveryId; there is no delivery row to reconcile.'
      );
    }

    if (!this.store) {
      throw new Error(
        'DATABASE_URL is not configured for cloud-worker; webhook deliveries cannot be reconciled. Job left for retry.'
      );
    }

    const scope: DeliveryScope = {
      deliveryId,
      tenantId: payload.tenant_id,
      // Undefined by design — see the method comment.
      employeeId: payload.recipient_id ?? undefined,
    };

    // --- Idempotency ---------------------------------------------------
    // A BullMQ retry (or a duplicated job) must not POST the same event twice.
    // This matters more here than for email: the receiving system may create
    // an order, a ticket or a stock movement from what we send it.
    const currentStatus = await this.store.getDeliveryStatus(scope);
    if (currentStatus === null) {
      throw new UnrecoverableError(
        `No notification_deliveries row ${deliveryId} for tenant ${payload.tenant_id}; nothing to reconcile.`
      );
    }
    if (currentStatus === 'sent' || currentStatus === 'delivered') {
      this.log.info(
        { delivery_id: deliveryId, status: currentStatus },
        'Webhook delivery already reconciled; skipping re-send'
      );
      return {
        notification_id: deliveryId,
        channel: 'webhook',
        status: 'skipped',
        accepted_tokens: 0,
        revoked_tokens: 0,
        sent_at: new Date().toISOString(),
      };
    }

    const url = payload.transport?.url;
    const secret = payload.transport?.secret;
    if (typeof url !== 'string' || url.length === 0 || typeof secret !== 'string') {
      // Malformed job, but the row IS reachable — fail it honestly rather than
      // leaving it 'queued' forever. The error text names which half is
      // missing without quoting either value: this string is readable through
      // the API and both are sensitive.
      const missing =
        typeof url !== 'string' || url.length === 0 ? 'transport.url' : 'transport.secret';
      const error = `Webhook job carries no ${missing}; cannot send.`;
      await this.store.markFailed(scope, error);
      throw new UnrecoverableError(error);
    }

    const { title, body, data } = splitVariables(payload.variables);

    let result;
    try {
      result = await this.webhookProvider.send({
        url,
        secret,
        payload: {
          event_id: payload.template_id,
          tenant_id: payload.tenant_id,
          title,
          body,
          ...data,
        },
      });
    } catch (error) {
      // A provider throwing is a bug or an unclassifiable infra failure — let
      // BullMQ retry, never mark the row sent or failed on a bare throw.
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Webhook provider threw: ${reason}`);
    }

    if (result.status === 'sent') {
      await this.store.markSent(scope, result.providerMessageId);
      this.log.info({ delivery_id: deliveryId }, 'Webhook delivery reconciled to sent');
      return {
        notification_id: deliveryId,
        channel: 'webhook',
        status: 'sent',
        // One endpoint, one POST. These two fields are push-shaped and carry
        // no meaning here; they are reported as 1/0 rather than omitted
        // because NotificationResult requires them.
        accepted_tokens: 1,
        revoked_tokens: 0,
        ...(result.providerMessageId ? { provider_message_id: result.providerMessageId } : {}),
        sent_at: new Date().toISOString(),
      };
    }

    const error = result.error ?? 'Webhook provider reported failure with no reason.';

    // Identical rule to the email path: a failure is written to the row only
    // when it is final. Writing it while retries are pending would make the
    // row read `failed` through the whole backoff window, and a later success
    // would call markSent(), which clears `error` but not `failedAt` — leaving
    // a row carrying both sentAt and failedAt.
    if (result.retryable !== false && metadata.attempt < metadata.max_attempts) {
      this.log.warn(
        {
          delivery_id: deliveryId,
          attempt: metadata.attempt,
          max_attempts: metadata.max_attempts,
          error,
        },
        'Webhook delivery transiently failed; will retry'
      );
      throw new Error(error);
    }

    await this.store.markFailed(scope, error);
    this.log.error({ delivery_id: deliveryId, error }, 'Webhook delivery reconciled to failed');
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
