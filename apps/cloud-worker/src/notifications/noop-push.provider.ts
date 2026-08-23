import type { PushMessage, PushOutcome, PushProvider } from './types.js';

/**
 * Reason recorded on notification_deliveries.error when push is not
 * configured. Exported so tests and operators can grep for the exact string.
 */
export const PUSH_NOT_CONFIGURED_ERROR =
  'Push provider is not configured (PUSH_PROVIDER=noop). No push notification was sent. ' +
  'Set PUSH_PROVIDER=expo (and EXPO_ACCESS_TOKEN if the Expo project enforces enhanced push security) to enable real delivery.';

/**
 * Honest no-op provider — the default when nothing is configured.
 *
 * Mirrors NoopNotificationQueueProvider in cloud-api and MockFiscalProvider
 * in site-gateway: the process still boots and the job still completes
 * deterministically, but the outcome is a visible PERMANENT FAILURE, never a
 * fake success. A delivery handled by this provider ends up as
 * `failed` with the reason above, so an unconfigured deployment is
 * immediately obvious in notification_deliveries instead of silently
 * appearing to work.
 */
export class NoopPushProvider implements PushProvider {
  readonly name = 'noop';

  isConfigured(): boolean {
    return false;
  }

  async send(messages: PushMessage[]): Promise<PushOutcome[]> {
    return messages.map((m) => ({
      token: m.token,
      // Permanent, not transient: retrying will not conjure credentials, and
      // burning the retry budget would only delay the honest failure.
      status: 'permanent_failure' as const,
      error: PUSH_NOT_CONFIGURED_ERROR,
    }));
  }
}
