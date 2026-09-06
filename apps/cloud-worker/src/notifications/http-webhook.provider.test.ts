import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { HttpWebhookProvider } from './http-webhook.provider.js';
import type { WebhookMessage } from './webhook.types.js';

const FIXED_NOW = 1_760_000_000_000; // ms
const FIXED_TS = String(Math.floor(FIXED_NOW / 1000));

function message(overrides: Partial<WebhookMessage> = {}): WebhookMessage {
  return {
    url: 'https://tenant.example/hooks/pos',
    secret: 'shhh',
    payload: { event: 'order.ready', orderId: 'o-1', tenantId: 't-1' },
    ...overrides,
  };
}

function provider(fetchImpl: typeof fetch) {
  return new HttpWebhookProvider({ timeoutMs: 5000, fetchImpl, now: () => FIXED_NOW });
}

function ok(body = '{"ok":true}') {
  return new Response(body, { status: 200 });
}

describe('HttpWebhookProvider', () => {
  it('signs the exact bytes it sends, using the inbound scheme', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(ok());
    const result = await provider(fetchImpl as unknown as typeof fetch).send(message());

    expect(result.status).toBe('sent');

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://tenant.example/hooks/pos');

    const headers = init.headers as Record<string, string>;
    const sentBody = init.body as string;

    // The assertion that matters: recompute the HMAC over the body that was
    // ACTUALLY transmitted, not over a re-serialisation of the payload. If the
    // provider ever stringifies twice — once to sign, once to send — this is
    // the only check that can notice, because the two strings normally agree
    // and would only diverge on some future payload shape.
    const expected = createHmac('sha256', 'shhh').update(`${FIXED_TS}.${sentBody}`).digest('hex');

    expect(headers['x-webhook-signature']).toBe(expected);
    expect(headers['x-webhook-timestamp']).toBe(FIXED_TS);
    expect(headers['content-type']).toBe('application/json');
    expect(JSON.parse(sentBody)).toEqual({
      event: 'order.ready',
      orderId: 'o-1',
      tenantId: 't-1',
    });
  });

  it('produces a different signature when the secret differs', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(ok());
    const p = provider(fetchImpl as unknown as typeof fetch);

    await p.send(message({ secret: 'one' }));
    await p.send(message({ secret: 'two' }));

    const first = (fetchImpl.mock.calls[0][1].headers as Record<string, string>)[
      'x-webhook-signature'
    ];
    const second = (fetchImpl.mock.calls[1][1].headers as Record<string, string>)[
      'x-webhook-signature'
    ];

    // Guards against the secret being dropped from the HMAC input entirely,
    // which would still produce a valid-looking hex digest on every call.
    expect(first).not.toBe(second);
  });

  it('reports failed but RETRYABLE on a 429 (a rate limit is about the moment, not the request)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('slow down', { status: 429 }));
    const result = await provider(fetchImpl as unknown as typeof fetch).send(message());

    expect(result.status).toBe('failed');
    expect(result.retryable).toBe(true);
    expect(result.error).toContain('429');
  });

  it('reports failed but retryable on a 408 Request Timeout', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('', { status: 408 }));
    const result = await provider(fetchImpl as unknown as typeof fetch).send(message());

    expect(result.status).toBe('failed');
    expect(result.retryable).toBe(true);
  });

  it('reports failed but retryable on a 5xx', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('boom', { status: 503 }));
    const result = await provider(fetchImpl as unknown as typeof fetch).send(message());

    expect(result.status).toBe('failed');
    expect(result.retryable).toBe(true);
  });

  it('reports failed and NON-retryable on a 4xx that is not 408/429', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('bad payload', { status: 422 }));
    const result = await provider(fetchImpl as unknown as typeof fetch).send(message());

    expect(result.status).toBe('failed');
    expect(result.retryable).toBe(false);
  });

  it('reports failed and retryable when the request never completes', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const result = await provider(fetchImpl as unknown as typeof fetch).send(message());

    expect(result.status).toBe('failed');
    expect(result.retryable).toBe(true);
    expect(result.error).toContain('ECONNREFUSED');
  });

  it('never puts the endpoint URL or the secret in the error it records', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('nope', { status: 403 }));
    const result = await provider(fetchImpl as unknown as typeof fetch).send(
      message({ url: 'https://tenant.example/hooks/SUPER-SECRET-PATH-TOKEN', secret: 'shhh' })
    );

    // This string is written to notification_deliveries.error, which is
    // readable through the API. A webhook URL routinely carries a token in its
    // path or query, so it must not travel there.
    expect(result.error).not.toContain('SUPER-SECRET-PATH-TOKEN');
    expect(result.error).not.toContain('shhh');
    expect(result.error).toContain('403');
  });
});
