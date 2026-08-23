import { describe, it, expect } from 'vitest';
import { ExpoReceiptsProvider } from './expo-receipts.provider.js';
import { parseDeliveryTickets } from './receipt-types.js';

const URL = 'https://exp.host/--/api/v2/push/getReceipts';

function providerReturning(
  status: number,
  body: unknown,
  capture?: { body?: unknown; headers?: Record<string, string> }
): ExpoReceiptsProvider {
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    if (capture) {
      capture.body = JSON.parse(String(init?.body ?? '{}'));
      capture.headers = init?.headers as Record<string, string>;
    }
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return new ExpoReceiptsProvider({ apiUrl: URL, timeoutMs: 1000, fetchImpl });
}

describe('ExpoReceiptsProvider', () => {
  it('posts the ticket ids as { ids } and maps ok receipts', async () => {
    const capture: { body?: unknown } = {};
    const provider = providerReturning(200, { data: { t1: { status: 'ok' } } }, capture);

    const lookup = await provider.getReceipts(['t1']);

    expect(capture.body).toEqual({ ids: ['t1'] });
    expect(lookup.receipts).toEqual({ t1: { status: 'ok' } });
    expect(lookup.transientError).toBeUndefined();
    expect(lookup.permanentError).toBeUndefined();
  });

  it('surfaces the details.error code so DeviceNotRegistered can be acted on', async () => {
    const provider = providerReturning(200, {
      data: {
        t1: {
          status: 'error',
          message: '"ExponentPushToken[x]" is not a registered push notification recipient',
          details: { error: 'DeviceNotRegistered' },
        },
      },
    });

    const lookup = await provider.getReceipts(['t1']);

    expect(lookup.receipts.t1?.status).toBe('error');
    expect(lookup.receipts.t1?.errorCode).toBe('DeviceNotRegistered');
    expect(lookup.receipts.t1?.error).toContain('DeviceNotRegistered');
  });

  it('OMITS a ticket id that has no receipt yet rather than inventing a failure', async () => {
    // This is the whole reason receipts are polled: absence means "not ready".
    const provider = providerReturning(200, { data: { t1: { status: 'ok' } } });

    const lookup = await provider.getReceipts(['t1', 't2']);

    expect(Object.keys(lookup.receipts)).toEqual(['t1']);
    expect(lookup.receipts.t2).toBeUndefined();
    expect(lookup.permanentError).toBeUndefined();
  });

  it('classifies 5xx and 429 as transient, other non-2xx as permanent', async () => {
    expect((await providerReturning(503, {}).getReceipts(['t'])).transientError).toContain('503');
    expect((await providerReturning(429, {}).getReceipts(['t'])).transientError).toContain('429');
    expect((await providerReturning(401, {}).getReceipts(['t'])).permanentError).toContain('401');
    expect((await providerReturning(400, {}).getReceipts(['t'])).permanentError).toContain('400');
  });

  it('treats a request-level errors[] as permanent', async () => {
    const provider = providerReturning(200, {
      errors: [{ code: 'VALIDATION_ERROR', message: 'ids must be an array' }],
    });
    const lookup = await provider.getReceipts(['t']);
    expect(lookup.permanentError).toContain('ids must be an array');
    expect(lookup.receipts).toEqual({});
  });

  it('treats a network failure as transient', async () => {
    const fetchImpl = (async () => {
      throw new Error('getaddrinfo ENOTFOUND exp.host');
    }) as unknown as typeof fetch;
    const provider = new ExpoReceiptsProvider({ apiUrl: URL, timeoutMs: 10, fetchImpl });

    const lookup = await provider.getReceipts(['t']);
    expect(lookup.transientError).toContain('ENOTFOUND');
  });

  it('short-circuits an empty ticket list without calling the API', async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return {} as Response;
    }) as unknown as typeof fetch;
    const provider = new ExpoReceiptsProvider({ apiUrl: URL, timeoutMs: 10, fetchImpl });

    expect(await provider.getReceipts([])).toEqual({ receipts: {} });
    expect(called).toBe(false);
  });

  it('is unconfigured without an API URL', () => {
    const fetchImpl = (async () => ({}) as Response) as unknown as typeof fetch;
    expect(new ExpoReceiptsProvider({ apiUrl: '', timeoutMs: 1, fetchImpl }).isConfigured()).toBe(
      false
    );
    expect(new ExpoReceiptsProvider({ apiUrl: URL, timeoutMs: 1, fetchImpl }).isConfigured()).toBe(
      true
    );
  });

  it('sends the bearer token only when one is configured', async () => {
    const capture: { headers?: Record<string, string> } = {};
    await providerReturning(200, { data: {} }, capture).getReceipts(['t']);
    expect(capture.headers?.authorization).toBeUndefined();
  });
});

describe('parseDeliveryTickets', () => {
  it('round-trips well-formed jsonb', () => {
    expect(parseDeliveryTickets([{ ticketId: 't1', token: 'tok' }])).toEqual([
      { ticketId: 't1', token: 'tok' },
    ]);
  });

  it('drops anything malformed rather than trusting the jsonb column', () => {
    expect(
      parseDeliveryTickets([
        { ticketId: 't1', token: 'tok' },
        { ticketId: 't2' },
        { token: 'tok3' },
        { ticketId: '', token: 'tok4' },
        'nope',
        null,
      ])
    ).toEqual([{ ticketId: 't1', token: 'tok' }]);
  });

  it('returns [] for null/undefined/non-array', () => {
    expect(parseDeliveryTickets(null)).toEqual([]);
    expect(parseDeliveryTickets(undefined)).toEqual([]);
    expect(parseDeliveryTickets({ ticketId: 't' })).toEqual([]);
  });
});
