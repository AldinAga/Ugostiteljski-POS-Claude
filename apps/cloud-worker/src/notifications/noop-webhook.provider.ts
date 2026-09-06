import type { WebhookDeliveryResult, WebhookMessage, WebhookProvider } from './webhook.types.js';

/**
 * Reason recorded on notification_deliveries.error when the webhook channel is
 * not configured. Exported so tests and operators can grep for the exact
 * string.
 */
export const WEBHOOK_NOT_CONFIGURED_ERROR =
  'Webhook provider is not configured (WEBHOOK_PROVIDER=noop). No webhook was sent. ' +
  'Set WEBHOOK_PROVIDER=http to enable real delivery.';

/**
 * Honest no-op provider — the default when nothing is configured.
 *
 * Mirrors NoopEmailProvider and NoopPushProvider: the process still boots and
 * the job still completes deterministically, but the outcome is a visible
 * failure, never a fake success. A delivery handled by this provider always
 * ends `failed` with the reason above, so an unconfigured deployment is
 * obvious in notification_deliveries instead of appearing to work.
 *
 * Note this provider needs no destination to refuse: unlike email, a webhook's
 * URL and secret arrive per message rather than from config, so "not
 * configured" here means the deployment has not turned the channel ON — not
 * that a credential is missing.
 */
export class NoopWebhookProvider implements WebhookProvider {
  async send(_message: WebhookMessage): Promise<WebhookDeliveryResult> {
    return {
      status: 'failed',
      error: WEBHOOK_NOT_CONFIGURED_ERROR,
      // Permanent, not transient: retrying will not turn the channel on, and
      // burning the retry budget would only delay the honest failure.
      retryable: false,
    };
  }
}
