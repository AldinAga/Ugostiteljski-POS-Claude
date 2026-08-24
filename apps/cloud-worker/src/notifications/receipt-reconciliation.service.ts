import type { Logger } from 'pino';
import type { DeliveryScope, DeliveryStore } from './delivery.store.js';
import type { ReceiptScheduler } from './receipt-scheduler.js';
import {
  RECEIPT_INVALID_TOKEN_ERRORS,
  type DeliveryTicket,
  type PushReceiptProvider,
} from './receipt-types.js';

/**
 * Thrown when the receipts lookup failed in a way another poll could fix.
 * The worker lets it propagate so BullMQ's own retry/backoff applies. The
 * delivery row is left exactly as it was — never guessed at.
 */
export class TransientReceiptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransientReceiptError';
  }
}

export interface ReceiptCheckRequest {
  deliveryId: string;
  tenantId: string;
  /** 1-indexed poll number, supplied by the job payload. */
  check: number;
  maxChecks: number;
  /** Delay applied when re-scheduling because receipts are not ready yet. */
  recheckDelayMs: number;
}

export type ReceiptCheckStatus =
  /** At least one receipt came back `ok` — the row is now `delivered`. */
  | 'delivered'
  /** Every receipt resolved and none were ok — the row is now `failed`. */
  | 'failed'
  /** Some receipts are not available yet — another poll has been scheduled. */
  | 'pending'
  /** Nothing to do (row gone, already terminal, no tickets, provider n/a). */
  | 'skipped'
  /** Poll budget exhausted / provider refused permanently — row left at `sent`. */
  | 'abandoned';

export interface ReceiptCheckResult {
  deliveryId: string;
  status: ReceiptCheckStatus;
  /** Tokens revoked during this pass (push_tokens.revoked_at set). */
  revokedTokens: string[];
  /** Ticket ids still awaiting a receipt, when status is 'pending'/'abandoned'. */
  pendingTicketIds: string[];
  /** Why, for every status other than 'delivered'. */
  reason?: string;
}

/**
 * The receipts half of the push pipeline — what makes `delivered` reachable.
 *
 * An Expo *ticket* with status 'ok' only means Expo ACCEPTED the message, so
 * PushDeliveryService reconciles a successful send to `sent`. Expo reports the
 * real outcome later via POST /push/getReceipts, which is what this service
 * polls.
 *
 * Reconciliation contract (notification_delivery_status):
 *   - any receipt `ok`                 -> 'delivered' (+ delivered_at)
 *   - receipt error DeviceNotRegistered-> revoke that device token, and if no
 *                                          ticket succeeded -> 'failed'
 *   - other receipt errors             -> 'failed' (+ failed_at, error)
 *   - receipt NOT AVAILABLE YET        -> row untouched, another poll scheduled.
 *                                          Absence of a receipt is never a failure.
 *   - poll budget exhausted            -> row left at 'sent' (honest: we never
 *                                          learned), logged, no further polls
 *   - row already delivered/failed/... -> 'skipped', nothing re-processed
 *
 * Token revocation happens even when the delivery ends up 'delivered': a
 * three-device employee can have one dead device and two live ones, and the
 * dead token must still stop being used.
 */
export class PushReceiptService {
  constructor(
    private readonly provider: PushReceiptProvider,
    private readonly store: DeliveryStore,
    private readonly scheduler: ReceiptScheduler,
    private readonly logger: Logger
  ) {}

  async check(request: ReceiptCheckRequest): Promise<ReceiptCheckResult> {
    const { deliveryId, tenantId } = request;
    const log = this.logger.child({
      delivery_id: deliveryId,
      tenant_id: tenantId,
      provider: this.provider.name,
      check: request.check,
    });
    const base = { deliveryId, revokedTokens: [] as string[], pendingTicketIds: [] as string[] };

    // Same defence as the send pass: the row this poll reconciles must be
    // proven to belong to the tenant the job names. A receipt job carries no
    // recipient, so tenant is the boundary available (and the one that
    // matters — token revocation below is already tenant-scoped).
    const scope: DeliveryScope = { deliveryId, tenantId };

    // --- Idempotency / re-processing guard ---------------------------------
    const status = await this.store.getDeliveryStatus(scope);
    if (status === null) {
      return {
        ...base,
        status: 'skipped',
        reason: `No notification_deliveries row ${deliveryId} for tenant ${tenantId}; nothing to reconcile.`,
      };
    }
    if (status !== 'sent') {
      // 'delivered' and 'failed' are terminal — re-processing them would
      // rewrite a settled outcome (and could re-revoke tokens). 'queued' means
      // the send never reconciled, so there are no tickets to ask about.
      log.debug({ status }, 'Receipt check skipped; delivery is not awaiting a receipt');
      return {
        ...base,
        status: 'skipped',
        reason: `Delivery is '${status}', not 'sent'; nothing to reconcile.`,
      };
    }

    if (!this.provider.isConfigured()) {
      return {
        ...base,
        status: 'skipped',
        reason: `Receipt provider '${this.provider.name}' is not configured.`,
      };
    }

    // --- Tickets ------------------------------------------------------------
    const tickets = await this.store.getProviderTickets(scope);
    if (tickets.length === 0) {
      return {
        ...base,
        status: 'skipped',
        reason:
          'No provider ticket ids recorded for this delivery; a receipt can never be matched to it.',
      };
    }

    // --- Look up receipts ---------------------------------------------------
    const lookup = await this.provider.getReceipts(tickets.map((t) => t.ticketId));
    if (lookup.transientError) {
      // Let BullMQ retry the JOB itself; do not burn a receipt-poll slot and
      // do not touch the row.
      throw new TransientReceiptError(lookup.transientError);
    }
    if (lookup.permanentError) {
      log.error(
        { reason: lookup.permanentError },
        'Receipts lookup permanently failed; leaving delivery at sent'
      );
      return {
        ...base,
        status: 'abandoned',
        pendingTicketIds: tickets.map((t) => t.ticketId),
        reason: lookup.permanentError,
      };
    }

    // --- Classify -----------------------------------------------------------
    const pendingTicketIds: string[] = [];
    const errors: string[] = [];
    const deadTokens = new Set<string>();
    let anyOk = false;

    for (const ticket of tickets) {
      const receipt = lookup.receipts[ticket.ticketId];
      if (!receipt) {
        // Not available yet. Expo publishes receipts some time after the send.
        pendingTicketIds.push(ticket.ticketId);
        continue;
      }
      if (receipt.status === 'ok') {
        anyOk = true;
        continue;
      }
      errors.push(receipt.error ?? 'Expo receipt reported an unspecified error');
      if (receipt.errorCode && RECEIPT_INVALID_TOKEN_ERRORS.has(receipt.errorCode)) {
        deadTokens.add(ticket.token);
      }
    }

    // --- Revoke dead device tokens -----------------------------------------
    // Done before the status decision and regardless of it: a dead device is a
    // dead device even if a sibling device received the notification.
    const revokedTokens: string[] = [];
    for (const token of deadTokens) {
      try {
        await this.store.revokeToken(tenantId, token);
        revokedTokens.push(token);
        log.info('Revoked dead push token reported by receipt (DeviceNotRegistered)');
      } catch (error) {
        // A revocation failure must not change what we tell the delivery row.
        log.error({ error }, 'Failed to revoke push token reported as DeviceNotRegistered');
      }
    }

    // --- Reconcile ----------------------------------------------------------
    if (anyOk) {
      await this.store.markDelivered(scope);
      log.info(
        { revoked: revokedTokens.length, pending: pendingTicketIds.length },
        'Push delivery reconciled to delivered'
      );
      return { deliveryId, status: 'delivered', revokedTokens, pendingTicketIds };
    }

    if (pendingTicketIds.length > 0) {
      // NOT a failure: some tickets simply have no receipt yet.
      if (request.check >= request.maxChecks) {
        const reason =
          `Receipts for ${pendingTicketIds.length} ticket(s) never became available after ` +
          `${request.check} poll(s); delivery left at 'sent' because Expo never confirmed or denied it.`;
        log.warn({ pending: pendingTicketIds.length }, reason);
        return { deliveryId, status: 'abandoned', revokedTokens, pendingTicketIds, reason };
      }
      await this.scheduler.schedule(
        {
          deliveryId,
          tenantId,
          check: request.check + 1,
          maxChecks: request.maxChecks,
        },
        request.recheckDelayMs
      );
      const reason = `${pendingTicketIds.length} receipt(s) not available yet; re-check scheduled in ${request.recheckDelayMs}ms.`;
      log.info({ pending: pendingTicketIds.length, next_check: request.check + 1 }, reason);
      return { deliveryId, status: 'pending', revokedTokens, pendingTicketIds, reason };
    }

    // Every ticket resolved and not one of them succeeded.
    const reason = `Push delivery failed at receipt stage: ${dedupe(errors).join(' | ')}`;
    await this.store.markFailed(scope, reason);
    log.error(
      { revoked: revokedTokens.length },
      'Push delivery reconciled to failed by receipts pass'
    );
    return { deliveryId, status: 'failed', revokedTokens, pendingTicketIds, reason };
  }
}

function dedupe(values: string[]): string[] {
  return Array.from(new Set(values));
}

/** Re-exported for consumers wiring the pass together. */
export type { DeliveryTicket };
