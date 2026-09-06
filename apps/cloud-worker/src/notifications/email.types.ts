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
 * email delivery has no equivalent of a dead device token to revoke, and the
 * worker's retry policy (WORKER_MAX_ATTEMPTS/backoff) already governs
 * whether a `failed` job is retried, so the provider does not need to
 * classify the failure any further than "did it go out or not".
 */
export interface EmailDeliveryResult {
  status: 'sent' | 'failed';
  /** Provider message/receipt id, present only when status === 'sent'. */
  providerMessageId?: string;
  /** Human-readable reason, present whenever status === 'failed'. */
  error?: string;
}

export interface EmailProvider {
  send(message: EmailMessage): Promise<EmailDeliveryResult>;
}
