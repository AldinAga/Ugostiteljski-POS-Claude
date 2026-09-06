/**
 * Outbound webhook delivery provider contract.
 *
 * Same shape as EmailProvider (./email.types.ts) and PushProvider (./types.ts):
 * a real interface, a real implementation talking to actual infrastructure, and
 * an honest no-op used when nothing is configured. A provider never throws to
 * signal "this delivery failed"; it returns `status: 'failed'` with a
 * human-readable reason so the caller can reconcile the notification_deliveries
 * row. It only throws for programmer errors.
 *
 * ONE STRUCTURAL DIFFERENCE FROM EMAIL, AND IT IS DELIBERATE:
 * HttpEmailProvider holds its destination in provider config (EMAIL_API_URL) —
 * one relay serves every tenant. A webhook endpoint is per-tenant, resolved
 * from notification_webhook_endpoints at enqueue time, so the destination and
 * its signing secret travel in the MESSAGE rather than in the provider. The
 * provider stays a single long-lived instance; only the message varies.
 */

export interface WebhookMessage {
  /** The tenant's endpoint, resolved and tenant-scoped by cloud-api. */
  url: string;
  /**
   * That endpoint's shared signing secret. Never logged, and never included in
   * an error message — a failure reason travels into
   * notification_deliveries.error, which is readable through the API.
   */
  secret: string;
  /** The event body. Serialised once by the provider; see the signing note. */
  payload: Record<string, unknown>;
}

/**
 * Outcome of a single send() call.
 *
 * Identical in shape to EmailDeliveryResult, including `retryable`, for the
 * same reason: without it every failure — including the noop provider's "not
 * configured" failure, which is the DEFAULT when WEBHOOK_PROVIDER is unset —
 * would burn the full retry budget before landing on `failed`, even where
 * retrying cannot possibly succeed.
 */
export interface WebhookDeliveryResult {
  status: 'sent' | 'failed';
  /** Provider/endpoint response id, present only when status === 'sent'. */
  providerMessageId?: string;
  /** Human-readable reason, present whenever status === 'failed'. */
  error?: string;
  /**
   * Only meaningful when status === 'failed'. `true` when another attempt
   * might succeed (5xx, network error, timeout, 408, 429); `false` when
   * retrying cannot help (4xx other than those, or no provider configured).
   * The worker uses this to choose between a plain retryable throw and
   * BullMQ's UnrecoverableError.
   */
  retryable?: boolean;
}

export interface WebhookProvider {
  send(message: WebhookMessage): Promise<WebhookDeliveryResult>;
}
