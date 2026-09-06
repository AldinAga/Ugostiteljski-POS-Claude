import type { EmailDeliveryResult, EmailMessage, EmailProvider } from './email.types.js';

/**
 * Reason recorded on notification_deliveries.error when email is not
 * configured. Exported so tests and operators can grep for the exact string.
 */
export const EMAIL_NOT_CONFIGURED_ERROR =
  'Email provider is not configured (EMAIL_PROVIDER=noop). No email was sent. ' +
  'Set EMAIL_PROVIDER=http (and EMAIL_API_URL/EMAIL_FROM) to enable real delivery.';

/**
 * Honest no-op provider — the default when nothing is configured.
 *
 * Mirrors NoopPushProvider: the process still boots and the job still
 * completes deterministically, but the outcome is a visible failure, never a
 * fake success. A delivery handled by this provider always ends up as
 * `failed` with the reason above, so an unconfigured deployment is
 * immediately obvious in notification_deliveries instead of silently
 * appearing to work.
 */
export class NoopEmailProvider implements EmailProvider {
  async send(_message: EmailMessage): Promise<EmailDeliveryResult> {
    return {
      status: 'failed',
      error: EMAIL_NOT_CONFIGURED_ERROR,
      // Permanent, not transient: retrying will not conjure credentials, and
      // burning the retry budget would only delay the honest failure.
      retryable: false,
    };
  }
}
