import type { Logger } from 'pino';
import type { DeliveryScope, DeliveryStore } from './delivery.store.js';
import type { ReceiptScheduler } from './receipt-scheduler.js';
import type { DeliveryTicket } from './receipt-types.js';
import type { PushMessage, PushOutcome, PushProvider } from './types.js';

/**
 * Terminal outcome of one push delivery job, as reconciled onto the
 * notification_deliveries row.
 */
export interface PushDeliveryResult {
  deliveryId: string;
  /** What the delivery row now says. */
  status: 'sent' | 'failed' | 'skipped';
  /** Number of device tokens the provider accepted. */
  acceptedTokens: number;
  /** Tokens revoked during this attempt (push_tokens.revoked_at set). */
  revokedTokens: string[];
  providerMessageId?: string;
  /** (ticket id, token) pairs persisted for the delayed receipts pass. */
  tickets?: DeliveryTicket[];
  /** True when a delayed receipts poll was successfully enqueued. */
  receiptCheckScheduled?: boolean;
  error?: string;
}

export interface PushDeliveryRequest {
  deliveryId: string;
  tenantId: string;
  employeeId: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  /** 1-indexed attempt number supplied by BullMQ. */
  attempt: number;
  maxAttempts: number;
}

/**
 * Thrown when the failure is worth another BullMQ attempt. The worker lets
 * this propagate so BullMQ's own retry/backoff (configured on the job by
 * the producer: attempts=3, exponential 1000ms) handles it — no hand-rolled
 * retry loop, no sleep().
 */
export class TransientPushError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransientPushError';
  }
}

/**
 * Thrown when retrying cannot possibly help (bad credentials, unconfigured
 * provider, malformed message, every token dead). The worker converts this
 * into BullMQ's UnrecoverableError so no further attempts are scheduled.
 * The delivery row is ALWAYS reconciled to `failed` before this is thrown.
 */
export class PermanentPushError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentPushError';
  }
}

/**
 * The actual push half of the Phase 6 notification engine.
 *
 * cloud-api's NotificationDispatchService creates a notification_deliveries
 * row with status 'queued' and enqueues a job; until now nothing consumed it,
 * so every push delivery sat at 'queued' forever. This service closes that
 * loop: resolve tokens -> send -> write the real status back.
 *
 * Reconciliation contract (notification_delivery_status):
 *   - at least one token accepted  -> 'sent'   (+ sent_at, provider_message_id)
 *   - all tokens permanently bad   -> 'failed' (+ failed_at, error) and no retry
 *   - no active tokens             -> 'failed' (+ failed_at, error) and no retry
 *   - anything transient           -> row left at 'queued', job retried;
 *                                     on the final attempt -> 'failed'
 *   - row already sent/delivered   -> 'skipped', nothing re-sent (retry safety)
 *
 * `sent` is as far as a SEND can honestly go: an Expo ticket with status 'ok'
 * means Expo accepted the message, not that a device received it. Moving on to
 * `delivered` is the job of the delayed receipts pass
 * (./receipt-reconciliation.service.ts); this service hands it what it needs by
 * persisting the (ticket id, token) pairs and enqueueing the first poll.
 */
export class PushDeliveryService {
  constructor(
    private readonly provider: PushProvider,
    private readonly store: DeliveryStore,
    private readonly logger: Logger,
    /**
     * Optional: when absent no receipts poll is scheduled and deliveries stop
     * at 'sent'. Production wiring (buildWorkerRegistry) always supplies one;
     * it is optional so the send path stays constructible without a queue.
     */
    private readonly receiptScheduler?: ReceiptScheduler | undefined,
    private readonly receiptOptions: { firstDelayMs: number; maxChecks: number } = {
      firstDelayMs: 15 * 60 * 1000,
      maxChecks: 12,
    }
  ) {}

  async deliver(request: PushDeliveryRequest): Promise<PushDeliveryResult> {
    const { deliveryId, tenantId, employeeId } = request;
    const log = this.logger.child({
      delivery_id: deliveryId,
      tenant_id: tenantId,
      provider: this.provider.name,
    });

    // The tuple every write below is scoped to. The push itself goes to the
    // tokens of (tenantId, employeeId), so the row that records it must be
    // proven to belong to that same pair — otherwise a job carrying a
    // mismatched deliveryId would notify one employee and reconcile another
    // tenant's row.
    const scope: DeliveryScope = { deliveryId, tenantId, employeeId };

    // --- Idempotency -------------------------------------------------------
    // A BullMQ retry (or a duplicated job) must not double-send.
    const currentStatus = await this.store.getDeliveryStatus(scope);
    if (currentStatus === null) {
      // The row is the only place a result can be recorded. Without it there
      // is nothing to reconcile, so completing the job would be a lie. Note
      // this also covers "a row with that id exists but belongs to someone
      // else" — equally not this job's to write.
      throw new PermanentPushError(
        `No notification_deliveries row ${deliveryId} for tenant ${tenantId} / employee ${employeeId}; nothing to reconcile.`
      );
    }
    if (currentStatus === 'sent' || currentStatus === 'delivered') {
      log.info({ status: currentStatus }, 'Push delivery already reconciled; skipping re-send');
      return { deliveryId, status: 'skipped', acceptedTokens: 0, revokedTokens: [] };
    }

    // --- Resolve recipients ------------------------------------------------
    // Re-resolved at send time rather than trusting the tokens embedded in
    // the job payload: a token can be revoked between enqueue and send, and
    // the database is the source of truth for what is still active.
    const tokens = await this.store.listActiveTokens(tenantId, employeeId);
    if (tokens.length === 0) {
      const error = 'No active (non-revoked) push token registered for this employee at send time.';
      await this.store.markFailed(scope, error);
      log.warn('Push delivery failed: no active tokens');
      throw new PermanentPushError(error);
    }

    // --- Send --------------------------------------------------------------
    const messages: PushMessage[] = tokens.map((t) => ({
      token: t.token,
      platform: t.platform,
      title: request.title,
      body: request.body,
      data: request.data,
    }));

    let outcomes: PushOutcome[];
    try {
      outcomes = await this.provider.send(messages);
    } catch (error) {
      // A provider throwing is a bug or an unclassifiable infra failure.
      // Treat as transient so BullMQ retries; never mark sent.
      const reason = error instanceof Error ? error.message : String(error);
      throw new TransientPushError(`Push provider '${this.provider.name}' threw: ${reason}`);
    }

    // --- Revoke dead tokens ------------------------------------------------
    const revokedTokens: string[] = [];
    for (const outcome of outcomes) {
      if (outcome.status !== 'invalid_token') continue;
      try {
        await this.store.revokeToken(tenantId, outcome.token);
        revokedTokens.push(outcome.token);
        log.info({ reason: outcome.error }, 'Revoked dead push token');
      } catch (error) {
        // Revocation failure must not turn a successful send into a failure.
        log.error({ error }, 'Failed to revoke dead push token');
      }
    }

    // --- Reconcile ---------------------------------------------------------
    const accepted = outcomes.filter((o) => o.status === 'ok');
    if (accepted.length > 0) {
      const providerMessageId = accepted[0]?.providerMessageId;
      await this.store.markSent(scope, providerMessageId);

      // --- Hand off to the receipts pass ------------------------------------
      // Every accepted token yields its own ticket; provider_message_id only
      // holds the first, and carries no ticket -> token association, so the
      // full set is persisted separately.
      const tickets: DeliveryTicket[] = accepted
        .filter(
          (o): o is PushOutcome & { providerMessageId: string } =>
            typeof o.providerMessageId === 'string' && o.providerMessageId.length > 0
        )
        .map((o) => ({ ticketId: o.providerMessageId, token: o.token }));

      let receiptCheckScheduled = false;
      if (tickets.length > 0) {
        try {
          await this.store.saveProviderTickets(scope, tickets);
          if (this.receiptScheduler) {
            await this.receiptScheduler.schedule(
              { deliveryId, tenantId, check: 1, maxChecks: this.receiptOptions.maxChecks },
              this.receiptOptions.firstDelayMs
            );
            receiptCheckScheduled = true;
          }
        } catch (error) {
          // The send genuinely succeeded and the row genuinely says 'sent'.
          // Failing to arrange the follow-up poll must not turn that into a
          // failure or a retry (which would re-send). It only costs us the
          // ability to ever reach 'delivered' for this row — logged loudly.
          log.error(
            { error },
            'Push sent, but the receipts pass could not be scheduled; this delivery will stay at sent'
          );
        }
      } else {
        log.warn(
          'Push accepted but the provider returned no ticket ids; delivery cannot progress past sent'
        );
      }

      log.info(
        {
          accepted: accepted.length,
          total: outcomes.length,
          revoked: revokedTokens.length,
          tickets: tickets.length,
          receipt_check_scheduled: receiptCheckScheduled,
        },
        'Push delivery reconciled to sent'
      );
      return {
        deliveryId,
        status: 'sent',
        acceptedTokens: accepted.length,
        revokedTokens,
        tickets,
        receiptCheckScheduled,
        ...(providerMessageId ? { providerMessageId } : {}),
      };
    }

    const summary = summarize(outcomes);
    const hasTransient = outcomes.some((o) => o.status === 'transient_failure');
    const isFinalAttempt = request.attempt >= request.maxAttempts;

    if (hasTransient && !isFinalAttempt) {
      // Leave the row at 'queued' — it is genuinely still queued, another
      // attempt is scheduled. Do NOT write 'failed' yet, that would be a lie.
      log.warn(
        { attempt: request.attempt, max_attempts: request.maxAttempts, summary },
        'Push delivery transiently failed; will retry'
      );
      throw new TransientPushError(`Push delivery transiently failed: ${summary}`);
    }

    const error = hasTransient
      ? `Push delivery failed after ${request.attempt} attempt(s): ${summary}`
      : `Push delivery permanently failed: ${summary}`;
    await this.store.markFailed(scope, error);
    log.error({ summary, revoked: revokedTokens.length }, 'Push delivery reconciled to failed');
    throw new PermanentPushError(error);
  }
}

function summarize(outcomes: PushOutcome[]): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const o of outcomes) {
    const line = `${o.status}${o.error ? `: ${o.error}` : ''}`;
    if (seen.has(line)) continue;
    seen.add(line);
    parts.push(line);
  }
  return parts.join(' | ');
}
