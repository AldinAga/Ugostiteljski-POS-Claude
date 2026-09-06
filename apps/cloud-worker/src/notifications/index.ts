import { pushConfig } from '../config/index.js';
import { logger } from '../config/logger.js';
import { ExpoPushProvider } from './expo-push.provider.js';
import { ExpoReceiptsProvider } from './expo-receipts.provider.js';
import { NoopPushProvider } from './noop-push.provider.js';
import type { PushReceiptLookup, PushReceiptProvider } from './receipt-types.js';
import type { PushProvider } from './types.js';

export * from './types.js';
export * from './email.types.js';
export * from './expo-push.provider.js';
export * from './noop-push.provider.js';
export * from './http-email.provider.js';
export * from './noop-email.provider.js';
export * from './email-provider.factory.js';
export * from './webhook.types.js';
export * from './http-webhook.provider.js';
export * from './noop-webhook.provider.js';
export * from './webhook-provider.factory.js';
export * from './delivery.store.js';
export * from './push-delivery.service.js';
export * from './receipt-types.js';
export * from './receipt-scheduler.js';
export * from './receipt-reconciliation.service.js';
export * from './expo-receipts.provider.js';

/**
 * Select the push provider from configuration.
 *
 * Same shape as createNotificationQueueProvider() in cloud-api and
 * createFiscalProvider() in site-gateway: real implementation when the
 * deployment opted in, honest no-op otherwise. Default is 'noop' so a
 * deployment that forgot to configure push gets loud, visible `failed`
 * deliveries rather than silence.
 */
export function createPushProvider(config = pushConfig): PushProvider {
  if (config.provider === 'expo') {
    const provider = new ExpoPushProvider({
      apiUrl: config.expoApiUrl,
      accessToken: config.expoAccessToken,
      timeoutMs: config.timeoutMs,
    });
    if (!provider.isConfigured()) {
      logger.error(
        { provider: 'expo', api_url: config.expoApiUrl },
        'PUSH_PROVIDER=expo but the provider is not usable (missing API URL or no global fetch); falling back to the no-op provider so failures stay visible'
      );
      return new NoopPushProvider();
    }
    logger.info(
      {
        provider: 'expo',
        api_url: config.expoApiUrl,
        authenticated: Boolean(config.expoAccessToken),
      },
      'Push provider configured'
    );
    return provider;
  }

  logger.warn(
    { provider: 'noop' },
    'Push provider is NOT configured (PUSH_PROVIDER=noop). Push notification deliveries will be recorded as failed, never sent.'
  );
  return new NoopPushProvider();
}

/**
 * Honest no-op receipt provider — used when push itself is not configured.
 *
 * There is no such thing as a receipt for a message that was never sent, so
 * this reports a PERMANENT lookup failure. The reconciliation service turns
 * that into 'abandoned' and leaves the row alone; it never invents a delivery.
 */
export class NoopPushReceiptProvider implements PushReceiptProvider {
  readonly name = 'noop-receipts';

  isConfigured(): boolean {
    return false;
  }

  async getReceipts(): Promise<PushReceiptLookup> {
    return {
      receipts: {},
      permanentError:
        'Push receipts are not available: PUSH_PROVIDER is not set to a provider that issues receipts (currently noop). ' +
        'Deliveries cannot progress past `sent`.',
    };
  }
}

/**
 * Select the receipt provider from configuration.
 *
 * Kept separate from createPushProvider() because receipt support is genuinely
 * optional: a provider that cannot report delivery must not be able to claim
 * it. Only the Expo path yields a real one.
 */
export function createPushReceiptProvider(config = pushConfig): PushReceiptProvider {
  if (config.provider === 'expo') {
    const provider = new ExpoReceiptsProvider({
      apiUrl: config.expoReceiptsApiUrl,
      accessToken: config.expoAccessToken,
      timeoutMs: config.timeoutMs,
    });
    if (!provider.isConfigured()) {
      logger.error(
        { provider: 'expo-receipts', api_url: config.expoReceiptsApiUrl },
        'PUSH_PROVIDER=expo but the receipts endpoint is not usable (missing URL or no global fetch); deliveries will stop at `sent`'
      );
      return new NoopPushReceiptProvider();
    }
    logger.info(
      {
        provider: 'expo-receipts',
        api_url: config.expoReceiptsApiUrl,
        first_delay_ms: config.receiptFirstDelayMs,
        recheck_delay_ms: config.receiptRecheckDelayMs,
        max_checks: config.receiptMaxChecks,
      },
      'Push receipt provider configured'
    );
    return provider;
  }

  logger.warn(
    { provider: 'noop-receipts' },
    'Push receipts are NOT configured; notification deliveries can never reach `delivered`.'
  );
  return new NoopPushReceiptProvider();
}
