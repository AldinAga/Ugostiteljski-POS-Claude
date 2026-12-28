import { afterEach, describe, expect, it, vi } from 'vitest';
import { isConnectionOutage } from './deviceRejected';

vi.mock('./gatewayMode', () => ({ servedByGateway: vi.fn(() => true) }));

import { fetchWsTicket } from './sessionAuth';

// The real failRequest, not a hand-made error shape: what fetchWsTicket throws is what the
// socket hook feeds to isConnectionOutage when it decides about the local fallback.
async function failWith(status: number, body: unknown = {}): Promise<unknown> {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status }))
  );
  return fetchWsTicket().then(
    () => undefined,
    (e: unknown) => e
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('fetchWsTicket failure vs isConnectionOutage', () => {
  it.each([502, 503, 504])('proxy %i is a lost link', async (status) => {
    expect(isConnectionOutage(await failWith(status))).toBe(true);
  });

  it.each([401, 403, 423, 429, 500])('%i is not a lost link', async (status) => {
    expect(isConnectionOutage(await failWith(status))).toBe(false);
  });

  it('a network failure (fetch rejects) is a lost link', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      })
    );
    const error = await fetchWsTicket().catch((e: unknown) => e);
    expect(isConnectionOutage(error)).toBe(true);
  });
});
