import { beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.fn();
vi.mock('@/api/client', () => ({ apiClient: { get: (...args: unknown[]) => get(...args) } }));

import { __resetCashSessionCacheForTests, resolveOpenCashSession } from './useOpenCashSession';

const refused = (code: string) => ({
  isAxiosError: true,
  response: {
    status: 402,
    data: { code, message: 'Subscription expired', error: 'Payment Required' },
  },
});

describe('resolveOpenCashSession under a locked licence', () => {
  beforeEach(() => {
    get.mockReset();
    __resetCashSessionCacheForTests();
  });

  it('says the shift could not be checked because of the licence, without the server text', async () => {
    get.mockRejectedValue(refused('subscription_expired'));
    const state = await resolveOpenCashSession('loc-1');
    expect(state.status).toBe('unknown');
    const reason = state.status === 'unknown' ? state.reason : '';
    expect(reason).toContain('licenca nije aktivna');
    expect(reason).toContain('Proveri ponovo');
    expect(reason).not.toContain('Subscription expired');
    expect(reason).not.toContain('Payment Required');
    // The generic lock text promises that an open bill can be paid; this answer cannot back that.
    expect(reason).not.toContain('Postojeći račun');
  });

  it('keeps using the shift this till last saw open', async () => {
    get.mockResolvedValueOnce({ items: [{ id: 's1', status: 'open' }] });
    await resolveOpenCashSession('loc-1');
    get.mockRejectedValue(refused('licence_blocked'));
    expect(await resolveOpenCashSession('loc-1')).toEqual({
      status: 'open',
      id: 's1',
      source: 'cached',
    });
  });

  it('leaves other failures with their own wording', async () => {
    get.mockRejectedValue({ isAxiosError: true, response: { status: 403, data: {} } });
    const state = await resolveOpenCashSession('loc-1');
    expect(state.status === 'unknown' && state.reason).toContain('Nemate dozvolu');
  });
});
