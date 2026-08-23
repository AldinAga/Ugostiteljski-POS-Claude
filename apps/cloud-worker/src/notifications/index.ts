import { pushConfig } from '../config/index.js';
import { logger } from '../config/logger.js';
import { ExpoPushProvider } from './expo-push.provider.js';
import { NoopPushProvider } from './noop-push.provider.js';
import type { PushProvider } from './types.js';

export * from './types.js';
export * from './expo-push.provider.js';
export * from './noop-push.provider.js';
export * from './delivery.store.js';
export * from './push-delivery.service.js';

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
        'PUSH_PROVIDER=expo but the provider is not usable (missing API URL or no global fetch); falling back to the no-op provider so failures stay visible',
      );
      return new NoopPushProvider();
    }
    logger.info(
      { provider: 'expo', api_url: config.expoApiUrl, authenticated: Boolean(config.expoAccessToken) },
      'Push provider configured',
    );
    return provider;
  }

  logger.warn(
    { provider: 'noop' },
    'Push provider is NOT configured (PUSH_PROVIDER=noop). Push notification deliveries will be recorded as failed, never sent.',
  );
  return new NoopPushProvider();
}
