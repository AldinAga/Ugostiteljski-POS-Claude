import { describe, expect, it, vi } from 'vitest';
import { HttpWebhookProvider } from './http-webhook.provider.js';
import {
  createPinnedFetch,
  createPinnedLookup,
  describeNetworkError,
  type LookupAll,
} from './ssrf-guard.js';

const PUBLIC = [{ address: '93.184.216.34', family: 4 }];
const LOOPBACK = [{ address: '127.0.0.1', family: 4 }];

describe('DNS rebinding', () => {
  it('refuses at connect time when the name answers public first and loopback second', async () => {
    // First answer feeds checkOutboundUrl, second one is what the socket would see.
    const lookup: LookupAll = vi.fn().mockResolvedValueOnce(PUBLIC).mockResolvedValue(LOOPBACK);
    const provider = new HttpWebhookProvider({ timeoutMs: 2000, lookupImpl: lookup });

    const result = await provider.send({
      url: 'https://hooks.example.com/x',
      secret: 's',
      payload: { a: 1 },
    } as never);

    expect(result.status).toBe('failed');
    expect(lookup).toHaveBeenCalledTimes(2);
    expect((result as { error: string }).error).toContain('ESSRFBLOCKED');
  });

  it('rejects an IP literal in a private range without connecting', async () => {
    const pinned = createPinnedFetch(vi.fn());
    const err = await pinned('https://10.0.0.5/x', { method: 'POST', body: '{}' }).catch((e) => e);
    expect(describeNetworkError(err)).toContain('ESSRFBLOCKED');
  });
});

describe('pinned lookup callback shape', () => {
  const call = (lookup: LookupAll, opts: { all?: boolean }) =>
    new Promise<unknown[]>((resolve) => {
      createPinnedLookup(lookup)('hooks.example.com', opts, (...args) => resolve(args));
    });

  it('answers with an array when Node asks for all addresses (Node 20+ autoSelectFamily)', async () => {
    const [err, addrs] = await call(vi.fn().mockResolvedValue(PUBLIC), { all: true });
    expect(err).toBeNull();
    expect(addrs).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  it('answers with a single address otherwise', async () => {
    const [err, addr, family] = await call(vi.fn().mockResolvedValue(PUBLIC), {});
    expect([err, addr, family]).toEqual([null, '93.184.216.34', 4]);
  });

  it('refuses when any of the answers is internal', async () => {
    const [err] = await call(vi.fn().mockResolvedValue([...PUBLIC, ...LOOPBACK]), { all: true });
    expect((err as { code: string }).code).toBe('ESSRFBLOCKED');
  });
});
