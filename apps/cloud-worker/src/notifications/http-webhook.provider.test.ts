import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { HttpWebhookProvider } from './http-webhook.provider.js';
import type { LookupAll } from './ssrf-guard.js';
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

const PUBLIC = async () => [{ address: '93.184.216.34', family: 4 }];

function provider(fetchImpl: typeof fetch, lookupImpl: LookupAll = PUBLIC) {
  return new HttpWebhookProvider({ timeoutMs: 5000, fetchImpl, lookupImpl, now: () => FIXED_NOW });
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
    const fetchImpl = vi.fn().mockRejectedValue(
      Object.assign(new Error('connect to https://tenant.example/SECRET'), {
        code: 'ECONNREFUSED',
      })
    );
    const result = await provider(fetchImpl as unknown as typeof fetch).send(message());

    expect(result.status).toBe('failed');
    expect(result.retryable).toBe(true);
    expect(result.error).toContain('ECONNREFUSED');
    expect(result.error).not.toContain('SECRET');
    expect(result.error).not.toContain('tenant.example');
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

  describe('SSRF guard', () => {
    const blocked = [
      'https://127.0.0.1/h',
      'https://10.1.2.3/h',
      'https://192.168.0.5/h',
      'https://172.16.0.1/h',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/h',
      'https://[fd00::1]/h',
      'https://[fe80::1]/h',
      'https://[::ffff:127.0.0.1]/h',
      'https://localhost/h',
      'https://db.internal/h',
      'https://intranet/h',
      'http://tenant.example/h',
    ];
    it.each(blocked)('refuses %s without calling fetch', async (url) => {
      const fetchImpl = vi.fn();
      const result = await provider(fetchImpl as unknown as typeof fetch).send(message({ url }));
      expect(result.status).toBe('failed');
      expect(result.retryable).toBe(false);
      expect(result.error).toContain('Webhook refused');
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('refuses a public name that resolves to a private address (DNS rebinding)', async () => {
      const fetchImpl = vi.fn();
      const lookup: LookupAll = async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.7', family: 4 },
      ];
      const result = await provider(fetchImpl as unknown as typeof fetch, lookup).send(message());
      expect(result.status).toBe('failed');
      expect(result.error).toContain('resolves to a private');
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('fails honestly when DNS does not resolve', async () => {
      const fetchImpl = vi.fn();
      const lookup: LookupAll = async () => {
        throw new Error('ENOTFOUND');
      };
      const result = await provider(fetchImpl as unknown as typeof fetch, lookup).send(message());
      expect(result.status).toBe('failed');
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('does not follow redirects and reports the 3xx as failed', async () => {
      const fetchImpl = vi
        .fn()
        .mockResolvedValue(
          new Response('', { status: 302, headers: { location: 'http://169.254.169.254/' } })
        );
      const result = await provider(fetchImpl as unknown as typeof fetch).send(message());
      expect(fetchImpl.mock.calls[0][1].redirect).toBe('manual');
      expect(result.status).toBe('failed');
      expect(result.error).toContain('302');
    });

    it('lets a public https address through', async () => {
      const fetchImpl = vi.fn().mockResolvedValue(ok());
      const result = await provider(fetchImpl as unknown as typeof fetch).send(
        message({ url: 'https://93.184.216.34/h' })
      );
      expect(result.status).toBe('sent');
    });
  });
});
