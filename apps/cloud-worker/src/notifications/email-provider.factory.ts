import { emailConfig } from '../config/index.js';
import { logger } from '../config/logger.js';
import type { EmailProvider } from './email.types.js';
import { HttpEmailProvider } from './http-email.provider.js';
import { NoopEmailProvider } from './noop-email.provider.js';

/**
 * Select the email provider from configuration.
 *
 * Same shape as createPushProvider() in ./index.ts. Kept in its own module
 * (rather than inline in the notifications barrel) so it can be unit-tested
 * without pulling in delivery.store.js's DB schema import, which requires a
 * built apps/cloud-api/dist that is not part of this package's own build.
 *
 * The apiUrl/from presence check here is defensive, not the primary guard:
 * config/index.ts's envSchema.superRefine() already refuses to boot with
 * EMAIL_PROVIDER=http and either missing, so this branch should be
 * unreachable in practice — but createEmailProvider() takes an arbitrary
 * `config` argument (tests pass one directly, bypassing envSchema), so it
 * must not construct HttpEmailProvider with a blank apiUrl/from and
 * silently misbehave.
 */
export function createEmailProvider(config = emailConfig): EmailProvider {
  if (config.provider === 'http') {
    if (!config.apiUrl || !config.from) {
      logger.error(
        { provider: 'http', api_url: redactUrl(config.apiUrl), from: config.from },
        'EMAIL_PROVIDER=http but EMAIL_API_URL/EMAIL_FROM are missing; falling back to the no-op provider so failures stay visible'
      );
      return new NoopEmailProvider();
    }
    logger.info(
      {
        provider: 'http',
        api_url: redactUrl(config.apiUrl),
        authenticated: Boolean(config.apiToken),
      },
      'Email provider configured'
    );
    return new HttpEmailProvider({
      apiUrl: config.apiUrl,
      from: config.from,
      apiToken: config.apiToken,
      timeoutMs: config.timeoutMs,
    });
  }

  logger.warn(
    { provider: 'noop' },
    'Email provider is NOT configured (EMAIL_PROVIDER=noop). Email notification deliveries will be recorded as failed, never sent.'
  );
  return new NoopEmailProvider();
}

/**
 * Log-safe rendering of EMAIL_API_URL: origin + path only.
 *
 * A relay endpoint is perfectly legal as `https://user:pass@relay/send`, and
 * some vendors put an API key in the query string. Logging the raw value would
 * copy those secrets into every log sink that ingests worker output, so the
 * userinfo and the query/fragment are dropped here — origin + path is all an
 * operator needs to tell which endpoint was configured.
 */
function redactUrl(value: string | undefined): string | undefined {
  if (!value) return value;
  try {
    const url = new URL(value);
    const userinfo = url.username || url.password ? '<redacted>@' : '';
    return `${url.protocol}//${userinfo}${url.host}${url.pathname}`;
  } catch {
    // Not parseable as a URL — it could be anything, so say nothing about it.
    return '<unparseable>';
  }
}
