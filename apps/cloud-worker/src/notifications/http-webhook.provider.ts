import { createHmac } from 'node:crypto';
import {
  checkOutboundUrl,
  createPinnedFetch,
  defaultLookup,
  describeNetworkError,
  type LookupAll,
} from './ssrf-guard.js';
import type { WebhookDeliveryResult, WebhookMessage, WebhookProvider } from './webhook.types.js';

/**
 * HTTP webhook provider — signs and POSTs an event to a tenant's endpoint.
 *
 * WHY THIS SIGNING SCHEME AND NOT A NEW ONE:
 * cloud-api already VERIFIES inbound webhooks with a scheme of exactly this
 * shape (subscription-webhook-signature.service.ts):
 *
 *   X-Webhook-Signature: hex(HMAC-SHA256(secret, `${timestamp}.${rawBody}`))
 *   X-Webhook-Timestamp: unix seconds
 *
 * Reusing it means this project has ONE webhook convention in both directions,
 * and a tenant who has already implemented verification against our inbound
 * documentation can reuse it unchanged. Inventing a second scheme would make
 * the docs describe two things that look alike and differ in detail, which is
 * worse than either scheme alone.
 *
 * THE BODY IS SERIALISED EXACTLY ONCE:
 * the signature covers the literal bytes sent. `JSON.stringify` is called once
 * and the resulting string is used for BOTH the HMAC and the request body. It
 * would be easy to stringify twice — once to sign, once to send — and that
 * usually works, which is the danger: key order is stable for the same object
 * in practice, so a double-stringify bug survives every test until some
 * payload shape makes the two differ and the receiver starts rejecting valid
 * calls with no explanation on our side.
 *
 * WHY 4xx IS CLASSIFIED SEPARATELY FROM 5xx/NETWORK:
 * identical reasoning and identical boundary to HttpEmailProvider, which took
 * it from ExpoPushProvider. A 4xx means the request itself was wrong and
 * resending it unchanged will fail identically. A 5xx, a network error or a
 * timeout says nothing about the request being bad. The two exceptions inside
 * 4xx are 429 and 408: both describe the MOMENT, not the request, and an
 * endpoint that rate-limits must be backed off rather than dropped.
 */

export interface HttpWebhookProviderOptions {
  timeoutMs: number;
  /** Injectable for tests; defaults to global fetch (Node >= 18). */
  fetchImpl?: typeof fetch;
  /** Injectable for tests so a signature can be asserted against a fixed
   *  timestamp; defaults to the real clock. */
  now?: () => number;
  /** Injectable DNS resolver for tests; defaults to dns.lookup(all). */
  lookupImpl?: LookupAll;
}

export class HttpWebhookProvider implements WebhookProvider {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly lookup: LookupAll;

  constructor(private readonly options: HttpWebhookProviderOptions) {
    this.fetchImpl = options.fetchImpl ?? createPinnedFetch(options.lookupImpl);
    this.now = options.now ?? Date.now;
    this.lookup = options.lookupImpl ?? defaultLookup;
  }

  async send(message: WebhookMessage): Promise<WebhookDeliveryResult> {
    // SSRF guard: refuse internal targets before anything is sent. Not retryable —
    // the URL itself is wrong. The reason names no URL.
    const refusal = await checkOutboundUrl(message.url, this.lookup);
    if (refusal) {
      return { status: 'failed', error: `Webhook refused: ${refusal}`, retryable: false };
    }

    // Serialise once. This exact string is both signed and sent.
    const rawBody = JSON.stringify(message.payload);
    const timestamp = Math.floor(this.now() / 1000).toString();
    const signature = createHmac('sha256', message.secret)
      .update(`${timestamp}.${rawBody}`)
      .digest('hex');

    let response: Response;
    try {
      response = await this.fetchImpl(message.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-webhook-signature': signature,
          'x-webhook-timestamp': timestamp,
        },
        body: rawBody,
        // A redirect could point at an internal address; never follow one.
        redirect: 'manual',
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
    } catch (error) {
      // Network error / DNS / timeout — never claim success. The request was
      // never proven bad, so another attempt could still succeed.
      // Class/code only: error.message from fetch can embed the URL (token in path).
      return {
        status: 'failed',
        error: `Webhook request failed: ${describeNetworkError(error)}`,
        retryable: true,
      };
    }

    if (!response.ok) {
      const text = await safeText(response);
      const transient =
        response.status === 408 || response.status === 429 || response.status >= 500;
      return {
        // The endpoint URL is deliberately absent from this message. It goes
        // into notification_deliveries.error, which is readable through the
        // API, and a webhook URL routinely carries a token in its path or
        // query. The status and the endpoint's own response body are what an
        // operator needs to diagnose it.
        status: 'failed',
        error: `Webhook endpoint returned HTTP ${response.status}: ${truncate(text)}`,
        retryable: transient,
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
