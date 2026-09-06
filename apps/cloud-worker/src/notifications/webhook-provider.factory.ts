import { webhookConfig } from '../config/index.js';
import { logger } from '../config/logger.js';
import { HttpWebhookProvider } from './http-webhook.provider.js';
import { NoopWebhookProvider } from './noop-webhook.provider.js';
import type { WebhookProvider } from './webhook.types.js';

/**
 * Select the webhook provider from configuration.
 *
 * Same shape as createEmailProvider(), and in its own module for the same
 * reason: so it can be unit-tested without pulling in delivery.store.js's DB
 * schema import, which needs a built apps/cloud-api/dist that is not part of
 * this package's build.
 *
 * Shorter than its email counterpart because there is nothing to validate.
 * createEmailProvider has a defensive apiUrl/from check for the case where a
 * caller bypasses envSchema; a webhook provider has no destination or
 * credential of its own — both arrive per message from
 * notification_webhook_endpoints — so 'http' is always constructible and the
 * only decision is whether the channel is on.
 *
 * There is deliberately no URL logged at startup, unlike the email factory:
 * at this point no endpoint is known yet, and once one is, it belongs to a
 * tenant and routinely carries a token in its path or query.
 */
export function createWebhookProvider(config = webhookConfig): WebhookProvider {
  if (config.provider === 'http') {
    logger.info({ provider: 'http', timeout_ms: config.timeoutMs }, 'Webhook provider configured');
    return new HttpWebhookProvider({ timeoutMs: config.timeoutMs });
  }

  logger.warn(
    { provider: 'noop' },
    'Webhook provider is NOT configured (WEBHOOK_PROVIDER=noop). Webhook notification deliveries will be recorded as failed, never sent.'
  );
  return new NoopWebhookProvider();
}
