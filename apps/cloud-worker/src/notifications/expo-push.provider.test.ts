import { describe, expect, it } from 'vitest';
import { ExpoPushProvider } from './expo-push.provider.js';
import type { PushMessage } from './types.js';

const MESSAGE: PushMessage = {
  token: 'ExponentPushToken[abc]',
  platform: 'android',
  title: 'Low stock',
  body: 'Kava < 2kg',
  data: { eventType: 'inventory.low_stock' },
};

function providerReturning(response: {
  ok?: boolean;
  status?: number;
  json?: unknown;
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
      json: async () => response.json,
      text: async () => response.text ?? '',
    } as unknown as Response;
  }) as unknown as typeof fetch;

  return {
    calls,
    provider: new ExpoPushProvider({
      apiUrl: 'https://exp.host/--/api/v2/push/send',
      timeoutMs: 5000,
      fetchImpl,
    }),
  };
}

describe('ExpoPushProvider', () => {
  it('posts Expo-shaped messages and maps an ok ticket to a provider message id', async () => {
    const { provider, calls } = providerReturning({
      json: { data: [{ status: 'ok', id: 'ticket-abc' }] },
    });

    const [outcome] = await provider.send([MESSAGE]);

    expect(outcome).toEqual({
      token: MESSAGE.token,
      status: 'ok',
      providerMessageId: 'ticket-abc',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://exp.host/--/api/v2/push/send');
    const body = JSON.parse(String(calls[0]?.init.body));
    expect(body).toEqual([
      {
        to: MESSAGE.token,
        title: 'Low stock',
        body: 'Kava < 2kg',
        data: { eventType: 'inventory.low_stock' },
        sound: 'default',
        priority: 'high',
      },
    ]);
  });

  it('classifies DeviceNotRegistered as an invalid token', async () => {
    const { provider } = providerReturning({
      json: {
        data: [
          {
            status: 'error',
            message: '"ExponentPushToken[abc]" is not a registered push notification recipient',
            details: { error: 'DeviceNotRegistered' },
          },
        ],
      },
    });

    const [outcome] = await provider.send([MESSAGE]);

    expect(outcome?.status).toBe('invalid_token');
    expect(outcome?.error).toContain('DeviceNotRegistered');
  });

  it('classifies MessageRateExceeded as transient and MessageTooBig as permanent', async () => {
    const { provider } = providerReturning({
      json: {
        data: [
          { status: 'error', message: 'slow down', details: { error: 'MessageRateExceeded' } },
          { status: 'error', message: 'too big', details: { error: 'MessageTooBig' } },
        ],
      },
    });

    const outcomes = await provider.send([
      MESSAGE,
      { ...MESSAGE, token: 'ExponentPushToken[def]' },
    ]);

    expect(outcomes[0]?.status).toBe('transient_failure');
    expect(outcomes[1]?.status).toBe('permanent_failure');
  });

  it('treats 5xx and 429 as transient, and 400 as permanent', async () => {
    const server = providerReturning({ ok: false, status: 503, text: 'unavailable' });
    expect((await server.provider.send([MESSAGE]))[0]?.status).toBe('transient_failure');

    const rate = providerReturning({ ok: false, status: 429, text: 'slow down' });
    expect((await rate.provider.send([MESSAGE]))[0]?.status).toBe('transient_failure');

    const bad = providerReturning({ ok: false, status: 400, text: 'bad request' });
    expect((await bad.provider.send([MESSAGE]))[0]?.status).toBe('permanent_failure');
  });

  it('treats a network error as transient rather than a failure to send', async () => {
    const { provider } = providerReturning({ throws: new Error('ECONNRESET') });

    const [outcome] = await provider.send([MESSAGE]);

    expect(outcome?.status).toBe('transient_failure');
    expect(outcome?.error).toContain('ECONNRESET');
  });

  it('never claims success when Expo returns fewer tickets than messages', async () => {
    const { provider } = providerReturning({ json: { data: [{ status: 'ok', id: 't1' }] } });

    const outcomes = await provider.send([
      MESSAGE,
      { ...MESSAGE, token: 'ExponentPushToken[def]' },
    ]);

    expect(outcomes[0]?.status).toBe('ok');
    expect(outcomes[1]?.status).toBe('transient_failure');
  });

  it('chunks batches larger than the Expo 100-message limit', async () => {
    const { provider, calls } = providerReturning({
      json: { data: Array.from({ length: 100 }, (_, i) => ({ status: 'ok', id: `t${i}` })) },
    });

    const messages = Array.from({ length: 150 }, (_, i) => ({
      ...MESSAGE,
      token: `ExponentPushToken[${i}]`,
    }));
    const outcomes = await provider.send(messages);

    expect(calls).toHaveLength(2);
    expect(JSON.parse(String(calls[0]?.init.body))).toHaveLength(100);
    expect(JSON.parse(String(calls[1]?.init.body))).toHaveLength(50);
    expect(outcomes).toHaveLength(150);
  });

  it('sends an Authorization header only when an access token is configured', async () => {
    const { provider, calls } = providerReturning({ json: { data: [{ status: 'ok', id: 't' }] } });
    await provider.send([MESSAGE]);
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBeUndefined();

    const authed = new ExpoPushProvider({
      apiUrl: 'https://exp.host/--/api/v2/push/send',
      accessToken: 'secret',
      timeoutMs: 5000,
      fetchImpl: (async (_url: unknown, init: unknown) => {
        expect((init as RequestInit).headers as Record<string, string>).toMatchObject({
          authorization: 'Bearer secret',
        });
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ status: 'ok', id: 't' }] }),
        } as unknown as Response;
      }) as unknown as typeof fetch,
    });
    expect((await authed.send([MESSAGE]))[0]?.status).toBe('ok');
  });
});
