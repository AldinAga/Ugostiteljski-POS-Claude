/**
 * Email delivery provider contract.
 *
 * Same shape as PushProvider (./types.ts): a real interface, a real
 * implementation talking to actual infrastructure, and an honest no-op used
 * when nothing is configured. Unlike push, email has no per-token fan-out or
 * revocation concept — one message goes to one recipient — so send() takes a
 * single EmailMessage and returns a single EmailDeliveryResult rather than a
 * batch. A provider never throws to signal "this message failed"; it returns
 * `status: 'failed'` with a human-readable reason so the caller can reconcile
 * the notification_deliveries row. A provider only throws for programmer
 * errors.
 */

export interface EmailMessage {
  to: string;
  subject: string;
  body: string;
}

/**
 * Outcome of a single send() call.
 *
 * There is no push-style ok/invalid_token/transient/permanent split here:
 * email delivery has no equivalent of a dead device token to revoke. But a
 * failure DOES still need to say whether trying again could possibly help —
 * exactly the distinction NoopPushProvider/HttpPushProvider draw via
 * 'permanent_failure' vs 'transient_failure'. Without it, every failure
 * (including the noop provider's "not configured" failure, which is the
 * DEFAULT when EMAIL_PROVIDER is unset) would burn the full retry budget
 * before landing on `failed`, even though retrying an unconfigured provider
 * or a rejected address can never succeed. `retryable` carries that signal;
 * it is only meaningful when status === 'failed'.
 */
export interface EmailDeliveryResult {
  status: 'sent' | 'failed';
  /** Provider message/receipt id, present only when status === 'sent'. */
  providerMessageId?: string;
  /** Human-readable reason, present whenever status === 'failed'. */
  error?: string;
  /**
   * Only meaningful when status === 'failed'. `true` when another attempt
   * might succeed (upstream 5xx, network error, timeout — mirrors push's
   * 'transient_failure'); `false` when retrying cannot possibly help (bad
   * address, rejected payload, no provider configured — mirrors push's
   * 'permanent_failure'). The worker uses this to decide between a plain
   * retryable throw and BullMQ's UnrecoverableError.
   */
  retryable?: boolean;
}

export interface EmailProvider {
  send(message: EmailMessage): Promise<EmailDeliveryResult>;
}
