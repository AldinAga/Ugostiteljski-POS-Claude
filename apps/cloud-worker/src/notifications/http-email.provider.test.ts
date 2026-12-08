import { describe, expect, it } from 'vitest';
import { HttpEmailProvider } from './http-email.provider.js';
import type { EmailMessage } from './email.types.js';

const MESSAGE: EmailMessage = {
  to: 'owner@example.com',
  subject: 'Low stock',
  body: 'Kava < 2kg',
};

function providerReturning(response: {
  ok?: boolean;
  status?: number;
  text?: string;
  throws?: Error;
}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: unknown, init: unknown) => {
    calls.push({ url: String(url), init: init as RequestInit });
    if (response.throws) throw response.throws;
    return {
      ok: response.ok ?? true,
      status: response.status ?? 200,
      text: async () => response.text ?? '',
    } as unknown as Response;
  }) as unknown as typeof fetch;

  return {
    calls,
    provider: new HttpEmailProvider({
      apiUrl: 'https://email.example.com/send',
      from: 'noreply@ugostiteljski-pos.example',
      timeoutMs: 5000,
      fetchImpl,
    }),
  };
}

describe('HttpEmailProvider', () => {
  it('posts the message and reports sent on a 2xx response', async () => {
    const { provider, calls } = providerReturning({ ok: true, status: 200 });

    const result = await provider.send(MESSAGE);

    expect(result).toEqual({ status: 'sent' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://email.example.com/send');
    const body = JSON.parse(String(calls[0]?.init.body));
    expect(body).toEqual({
      from: 'noreply@ugostiteljski-pos.example',
      to: MESSAGE.to,
      subject: MESSAGE.subject,
      text: MESSAGE.body,
    });
  });

  it('reports failed and non-retryable on a 4xx response (the request itself is wrong)', async () => {
    const { provider } = providerReturning({ ok: false, status: 422, text: 'invalid recipient' });

    const result = await provider.send(MESSAGE);

    expect(result.status).toBe('failed');
    expect(result.error).toContain('422');
    expect(result.error).toContain('invalid recipient');
    expect(result.retryable).toBe(false);
  });

  it('reports failed but RETRYABLE on a 429 (a rate limit is about the moment, not the request)', async () => {
    const { provider } = providerReturning({ ok: false, status: 429, text: 'rate limit exceeded' });

    const result = await provider.send(MESSAGE);

    expect(result.status).toBe('failed');
    expect(result.error).toContain('429');
    // Every transactional relay rate-limits with 429; classing it permanent
    // would drop mail forever on the first burst.
    expect(result.retryable).toBe(true);
  });

  it('reports failed but retryable on a 408 Request Timeout', async () => {
    const { provider } = providerReturning({ ok: false, status: 408, text: 'request timeout' });

    const result = await provider.send(MESSAGE);

    expect(result.status).toBe('failed');
    expect(result.retryable).toBe(true);
  });

  it('reports failed and retryable on a 5xx response (upstream, not the request)', async () => {
    const { provider } = providerReturning({
      ok: false,
      status: 503,
      text: 'upstream unavailable',
    });

    const result = await provider.send(MESSAGE);

    expect(result.status).toBe('failed');
    expect(result.error).toContain('503');
    expect(result.retryable).toBe(true);
  });

  it('reports failed, retryable, never throws, on a network error or timeout', async () => {
    const { provider } = providerReturning({
      throws: Object.assign(new Error('fetch https://relay.example/?token=SECRET failed'), {
        name: 'TimeoutError',
      }),
    });

    const result = await provider.send(MESSAGE);

    expect(result.status).toBe('failed');
    expect(result.error).toContain('TimeoutError');
    expect(result.error).not.toContain('SECRET');
    expect(result.error).not.toContain('relay.example');
    expect(result.retryable).toBe(true);
  });

  it('sends an Authorization header only when an API token is configured', async () => {
    const { provider, calls } = providerReturning({ ok: true, status: 200 });
    await provider.send(MESSAGE);
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBeUndefined();

    const authed = new HttpEmailProvider({
      apiUrl: 'https://email.example.com/send',
      from: 'noreply@ugostiteljski-pos.example',
      apiToken: 'secret',
      timeoutMs: 5000,
      fetchImpl: (async (_url: unknown, init: unknown) => {
        expect((init as RequestInit).headers as Record<string, string>).toMatchObject({
          authorization: 'Bearer secret',
        });
        return { ok: true, status: 200, text: async () => '' } as unknown as Response;
      }) as unknown as typeof fetch,
    });
    expect((await authed.send(MESSAGE)).status).toBe('sent');
  });
});
