import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';

vi.mock('@/api/client', () => ({ apiClient: { get: vi.fn() } }));

import { apiClient } from '@/api/client';
import { useSessionStore } from '@/stores/session';
import { deriveProgress, startOrderStatusPolling, useOrderStatusStore } from './orderStatus';

const get = apiClient.get as unknown as ReturnType<typeof vi.fn>;

function httpError(status: number) {
  return new AxiosError('x', 'ERR', undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: {},
  });
}

const resp = (itemCounts: Record<string, number>, orderStatus = 'sent') => ({
  orderId: 'o1',
  orderStatus,
  itemCounts,
});

describe('deriveProgress', () => {
  it('items waiting in the kitchen queue are "received"', () => {
    expect(deriveProgress(resp({ sent: 2 }))).toEqual({ step: 'received', finished: false });
  });

  it('one item being made, or one already ready among others, is "preparing"', () => {
    expect(deriveProgress(resp({ sent: 1, preparing: 1 })).step).toBe('preparing');
    expect(deriveProgress(resp({ sent: 1, ready: 1 })).step).toBe('preparing');
  });

  it('is "ready" only when every item still in play is ready, and keeps polling (recall)', () => {
    expect(deriveProgress(resp({ ready: 3 }))).toEqual({ step: 'ready', finished: false });
  });

  it('ignores served round-1 items while a second round is still in the kitchen', () => {
    expect(deriveProgress(resp({ served: 2, sent: 1 })).step).toBe('received');
    expect(deriveProgress(resp({ served: 2, preparing: 1 })).step).toBe('preparing');
  });

  it('ignores voided and cancelled lines', () => {
    expect(deriveProgress(resp({ voided: 1, cancelled: 1, ready: 1 })).step).toBe('ready');
  });

  it('all lines voided or cancelled on an open order is cancelled, not an endless empty state', () => {
    expect(deriveProgress(resp({ voided: 2 }))).toEqual({ step: 'cancelled', finished: true });
    expect(deriveProgress(resp({ cancelled: 1, voided: 1 })).step).toBe('cancelled');
  });

  it('a voided line plus a pending replacement is not cancelled and keeps polling', () => {
    expect(deriveProgress(resp({ voided: 1, pending: 1 }))).toEqual({
      step: null,
      finished: false,
    });
  });

  it('a reply without itemCounts is "nothing sent yet", not a crash', () => {
    const r = { orderId: 'o1', orderStatus: 'sent' } as unknown as Parameters<
      typeof deriveProgress
    >[0];
    expect(deriveProgress(r)).toEqual({ step: null, finished: false });
  });

  it('everything served finishes the tracking as "ready"', () => {
    expect(deriveProgress(resp({ served: 2 }))).toEqual({ step: 'ready', finished: true });
  });

  it('a cancelled or voided order is its own terminal state, not a step', () => {
    expect(deriveProgress(resp({ sent: 1 }, 'cancelled'))).toEqual({
      step: 'cancelled',
      finished: true,
    });
    expect(deriveProgress(resp({ sent: 1 }, 'voided')).step).toBe('cancelled');
  });

  it('a closed order finishes the tracking', () => {
    expect(deriveProgress(resp({ ready: 1 }, 'closed')).finished).toBe(true);
  });

  it('shows no step when the server has nothing sent yet (never invents one)', () => {
    expect(deriveProgress(resp({ pending: 2 }, 'open'))).toEqual({ step: null, finished: false });
  });
});

describe('order status store', () => {
  beforeEach(() => {
    useOrderStatusStore.getState().reset();
    get.mockReset();
  });

  it('reads the status of the given order', async () => {
    get.mockResolvedValue(resp({ preparing: 1 }));
    await useOrderStatusStore.getState().refresh('o1');
    expect(get).toHaveBeenCalledWith('/guest/orders/o1/status');
    expect(useOrderStatusStore.getState().step).toBe('preparing');
  });

  it('a failed poll keeps the last known step', async () => {
    get.mockResolvedValueOnce(resp({ preparing: 1 }));
    await useOrderStatusStore.getState().refresh('o1');
    get.mockRejectedValueOnce(httpError(500));
    await useOrderStatusStore.getState().refresh('o1');
    expect(useOrderStatusStore.getState().step).toBe('preparing');
    expect(useOrderStatusStore.getState().finished).toBe(false);
  });

  it('counts consecutive failed polls and resets on the next good answer', async () => {
    get.mockRejectedValue(httpError(503));
    await useOrderStatusStore.getState().refresh('o1');
    await useOrderStatusStore.getState().refresh('o1');
    expect(useOrderStatusStore.getState().failedPolls).toBe(2);
    get.mockResolvedValue(resp({ preparing: 1 }));
    await useOrderStatusStore.getState().refresh('o1');
    expect(useOrderStatusStore.getState().failedPolls).toBe(0);
  });

  it('flags an order that is already finished on the very first answer, and only then', async () => {
    get.mockResolvedValueOnce(resp({ served: 2 }, 'closed'));
    await useOrderStatusStore.getState().refresh('o1');
    expect(useOrderStatusStore.getState().leftoverOrderId).toBe('o1');

    useOrderStatusStore.getState().reset();
    get.mockResolvedValueOnce(resp({ preparing: 1 }));
    await useOrderStatusStore.getState().refresh('o1');
    get.mockResolvedValueOnce(resp({ served: 1 }, 'closed'));
    await useOrderStatusStore.getState().refresh('o1');
    expect(useOrderStatusStore.getState().finished).toBe(true);
    expect(useOrderStatusStore.getState().leftoverOrderId).toBeNull();
  });

  // Three failed polls raise the stale note; a definitive answer after them ends the tracking and
  // must clear the count, or the page keeps saying "last known state" with no state at all.
  it.each([
    [404, 'not this table order'],
    [401, 'session ended'],
    [402, 'service unavailable'],
  ])('a %i after failed polls clears the failure count (%s)', async (status) => {
    get.mockRejectedValue(httpError(503));
    for (let i = 0; i < 3; i += 1) await useOrderStatusStore.getState().refresh('o1');
    expect(useOrderStatusStore.getState().failedPolls).toBe(3);
    get.mockRejectedValue(httpError(status));
    await useOrderStatusStore.getState().refresh('o1');
    expect(useOrderStatusStore.getState().finished).toBe(true);
    expect(useOrderStatusStore.getState().failedPolls).toBe(0);
  });

  it('a cancelled order on the first answer is not flagged as a leftover', async () => {
    get.mockResolvedValueOnce(resp({ cancelled: 2 }, 'cancelled'));
    await useOrderStatusStore.getState().refresh('o1');
    expect(useOrderStatusStore.getState().step).toBe('cancelled');
    expect(useOrderStatusStore.getState().finished).toBe(true);
    expect(useOrderStatusStore.getState().leftoverOrderId).toBeNull();
  });

  it('a 404 stops the tracking without showing a step', async () => {
    get.mockRejectedValue(httpError(404));
    await useOrderStatusStore.getState().refresh('o1');
    expect(useOrderStatusStore.getState().finished).toBe(true);
    expect(useOrderStatusStore.getState().step).toBeNull();
  });

  it('a 401 sends the guest back through the re-scan screen', async () => {
    const clear = vi.spyOn(useSessionStore.getState(), 'clearSession');
    get.mockRejectedValue(httpError(401));
    await useOrderStatusStore.getState().refresh('o1');
    expect(clear).toHaveBeenCalled();
    expect(useOrderStatusStore.getState().finished).toBe(true);
  });

  it('ignores an answer for an order that is no longer the tracked one', async () => {
    get.mockResolvedValue(resp({ ready: 1 }));
    const inFlight = useOrderStatusStore.getState().refresh('o1');
    useOrderStatusStore.getState().reset(); // guest tapped "Naruči još" while the poll was out
    await inFlight;
    expect(useOrderStatusStore.getState().step).toBeNull();
  });
});

describe('startOrderStatusPolling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useOrderStatusStore.getState().reset();
    get.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('polls on the interval while the order is in progress', async () => {
    get.mockResolvedValue(resp({ sent: 1 }));
    const stop = startOrderStatusPolling('o1', 1000);
    await vi.advanceTimersByTimeAsync(3500);
    expect(get.mock.calls.length).toBeGreaterThanOrEqual(4); // immediate + 3 ticks
    stop();
  });

  it('stops polling once the order is finished', async () => {
    get.mockResolvedValue(resp({ served: 1 }));
    startOrderStatusPolling('o1', 1000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('stops when the guest leaves (returned stop function)', async () => {
    get.mockResolvedValue(resp({ sent: 1 }));
    const stop = startOrderStatusPolling('o1', 1000);
    await vi.advanceTimersByTimeAsync(1500);
    stop();
    const calls = get.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(get).toHaveBeenCalledTimes(calls);
  });
});
