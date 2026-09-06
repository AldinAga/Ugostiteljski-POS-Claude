import type { EmailDeliveryResult, EmailMessage, EmailProvider } from './email.types.js';

/**
 * Generic HTTP email provider.
 *
 * WHY A GENERIC HTTP ENDPOINT AND NOT A VENDOR SDK:
 * same reasoning as ExpoPushProvider — no nodemailer/SendGrid/SES SDK
 * dependency is added here. EMAIL_API_URL is expected to point at whatever
 * transactional-email HTTP endpoint the deployment fronts (a vendor API, or
 * an internal relay), POSTed to with plain fetch and a hard timeout, exactly
 * like PUSH_REQUEST_TIMEOUT_MS/EXPO_PUSH_API_URL. If a specific vendor's
 * request/response shape is ever required, that is a sibling provider
 * implementing the same EmailProvider interface, not a change to this one.
 *
 * Unlike Expo, there is no standard wire format to match, so this provider
 * defines its own minimal JSON body ({ from, to, subject, text }) and only
 * distinguishes two outcomes: 2xx is `sent`, anything else (non-2xx,
 * network error, timeout) is `failed` with the reason recorded verbatim so
 * an operator can diagnose it from notification_deliveries.error. There is
 * no receipt/ticket concept to reconcile later, unlike push.
 *
 * WHY 4xx IS CLASSIFIED SEPARATELY FROM 5xx/NETWORK:
 * a `failed` result also carries `retryable` (see email.types.ts), mirroring
 * push's transient/permanent split. An HTTP 4xx means the request itself was
 * wrong — a bad address, a rejected payload, bad credentials — and resending
 * the identical request will fail identically, so it is `retryable: false`.
 * A 5xx, a network error, or a timeout says nothing about the request being
 * bad; the same request could well succeed on the next attempt, so those are
 * `retryable: true`.
 */

export interface HttpEmailProviderOptions {
  apiUrl: string;
  from: string;
  apiToken?: string | undefined;
  timeoutMs: number;
  /** Injectable for tests; defaults to global fetch (Node >= 18). */
  fetchImpl?: typeof fetch;
}

export class HttpEmailProvider implements EmailProvider {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: HttpEmailProviderOptions) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async send(message: EmailMessage): Promise<EmailDeliveryResult> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
    };
    if (this.options.apiToken) {
      headers.authorization = `Bearer ${this.options.apiToken}`;
    }

    const body = {
      from: this.options.from,
      to: message.to,
      subject: message.subject,
      text: message.body,
    };

    let response: Response;
    try {
      response = await this.fetchImpl(this.options.apiUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
    } catch (error) {
      // Network error / DNS / timeout — never claim success. The request
      // itself was never proven bad, so another attempt could still succeed.
      const reason = error instanceof Error ? error.message : String(error);
      return { status: 'failed', error: `Email request failed: ${reason}`, retryable: true };
    }

    if (!response.ok) {
      const text = await safeText(response);
      const isClientError = response.status >= 400 && response.status < 500;
      return {
        status: 'failed',
        error: `Email provider HTTP ${response.status}: ${truncate(text)}`,
        // 4xx: the request itself is wrong (bad address, rejected payload,
        // bad credentials) — retrying sends the same bad request again.
        // 5xx: the request may well be fine; the upstream failed, so another
        // attempt could succeed.
        retryable: !isClientError,
      };
    }

    return { status: 'sent' };
  }
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '<unreadable body>';
  }
}

function truncate(value: string, max = 300): string {
  return value.length > max ? `${value.slice(0, max)}...` : value;
}
