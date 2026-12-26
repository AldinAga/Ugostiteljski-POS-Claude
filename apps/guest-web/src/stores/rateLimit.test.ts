/** @author Ald1n <https://ald1n.com> */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: api }));

import { useCartStore } from '@/stores/cart';
import { useCatalogStore } from '@/stores/catalog';
import { useGuestRequestStore } from '@/stores/guestRequests';
import { useSessionStore } from '@/stores/session';
import { startOrderStatusPolling, useOrderStatusStore } from '@/orderStatus/orderStatus';
import { setLang, translate } from '@/i18n';

const session = {
  accessToken: 't',
  tenantId: 'ten',
  locationId: 'loc',
  currency: 'RSD',
  tableId: 'tab',
  tableLabel: 'Sto 1',
  employeeId: 'emp',
};
const line = {
  id: 'i1',
  productId: 'p1',
  productName: 'Pizza',
  quantity: 1,
  unitPriceMinor: 1000,
  modifiers: [],
  note: '',
};

function http429(retryAfter?: string) {
  return new AxiosError('x', 'ERR_BAD_REQUEST', undefined, undefined, {
    status: 429,
    statusText: '',
    headers: retryAfter ? { 'retry-after': retryAfter } : {},
    config: { headers: new AxiosHeaders() },
    data: { statusCode: 429, message: 'Previše zahteva, pokušajte ponovo kasnije.' },
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  api.get.mockReset();
  api.post.mockReset();
  setLang('sr');
  useSessionStore.setState({ session });
  useCartStore.getState().reset();
  useCartStore.setState({ items: [line] as never });
  useGuestRequestStore.getState().reset();
  useOrderStatusStore.getState().reset();
  useCatalogStore.setState({ isLoading: false, error: null, errorKey: null, loaded: false });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('(a) 429 on sending the order', () => {
  it('shows the rate-limit sentence, locks the button for Retry-After, then reuses the same keys', async () => {
    api.post.mockRejectedValueOnce(http429('7'));
    await useCartStore.getState().submitOrder();
    let s = useCartStore.getState();
    expect(s.errorKey).toBe('order.retry.rateLimited');
    expect(s.error).toBe(translate('sr', 'order.retry.rateLimited'));
    expect(s.rateLimited).toBe(true);
    const firstKey = api.post.mock.calls[0][2].headers['Idempotency-Key'];

    // A tap during the lock sends nothing.
    await useCartStore.getState().submitOrder();
    expect(api.post).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(6_999);
    expect(useCartStore.getState().rateLimited).toBe(true);
    vi.advanceTimersByTime(2);
    expect(useCartStore.getState().rateLimited).toBe(false);

    api.post.mockResolvedValue({ id: 'o1' });
    await useCartStore.getState().submitOrder();
    expect(api.post.mock.calls[1][2].headers['Idempotency-Key']).toBe(firstKey);
    s = useCartStore.getState();
    expect(s.lastOrderId).toBe('o1');
  });

  it('defaults to 5 s without the header and caps a huge Retry-After at 30 s', async () => {
    api.post.mockRejectedValueOnce(http429());
    await useCartStore.getState().submitOrder();
    vi.advanceTimersByTime(4_999);
    expect(useCartStore.getState().rateLimited).toBe(true);
    vi.advanceTimersByTime(2);
    expect(useCartStore.getState().rateLimited).toBe(false);

    api.post.mockRejectedValueOnce(http429('3600'));
    await useCartStore.getState().submitOrder();
    vi.advanceTimersByTime(30_001);
    expect(useCartStore.getState().rateLimited).toBe(false);
  });
});

describe('(b) 429 on call waiter / bill', () => {
  it('starts the cooldown from Retry-After and shows no error', async () => {
    api.post.mockRejectedValueOnce(http429('12'));
    const before = Date.now();
    await useGuestRequestStore.getState().send('call_waiter');
    const s = useGuestRequestStore.getState();
    expect(s.cooldownUntil.call_waiter).toBe(before + 12_000);
    expect(s.errors.call_waiter).toBeUndefined();
  });

  it('keeps the 60 s cooldown when no header or body value exists', async () => {
    api.post.mockRejectedValueOnce(http429());
    const before = Date.now();
    await useGuestRequestStore.getState().send('request_bill');
    expect(useGuestRequestStore.getState().cooldownUntil.request_bill).toBe(before + 60_000);
  });
});

describe('(c) 429 on status polling and catalog', () => {
  it('a 429 poll is not counted as a lost connection and the next poll waits Retry-After', async () => {
    api.get.mockRejectedValueOnce(http429('25'));
    const stop = startOrderStatusPolling('o1', 10_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(useOrderStatusStore.getState().failedPolls).toBe(0);
    api.get.mockResolvedValue({ orderId: 'o1', orderStatus: 'sent', itemCounts: { sent: 1 } });
    await vi.advanceTimersByTimeAsync(24_000);
    expect(api.get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(api.get).toHaveBeenCalledTimes(2);
    stop();
  });

  it('the catalog waits quietly on 429 and loads without ever showing an error', async () => {
    api.get.mockRejectedValueOnce(http429('2'));
    api.get.mockResolvedValue({ data: [], meta: {} });
    const p = useCatalogStore.getState().fetchCatalog();
    await vi.advanceTimersByTimeAsync(0);
    expect(useCatalogStore.getState().error).toBeNull();
    await vi.advanceTimersByTimeAsync(2_100);
    await p;
    expect(useCatalogStore.getState().loaded).toBe(true);
    expect(useCatalogStore.getState().error).toBeNull();
  });

  it('after repeated 429 the catalog shows the usual load error (with its retry button)', async () => {
    api.get.mockRejectedValue(http429('1'));
    const p = useCatalogStore.getState().fetchCatalog();
    await vi.advanceTimersByTimeAsync(10_000);
    await p;
    expect(useCatalogStore.getState().errorKey).toBe('menu.loadFailed');
    expect(useCatalogStore.getState().isLoading).toBe(false);
  });
});

describe('(d) slow network', () => {
  it('a timeout keeps the cart, says a retry is safe and a second tap while sending starts no second chain', async () => {
    let rejectFirst!: (e: unknown) => void;
    api.post.mockImplementationOnce(() => new Promise((_, rej) => (rejectFirst = rej)));
    const first = useCartStore.getState().submitOrder();
    expect(useCartStore.getState().isSubmitting).toBe(true);
    await useCartStore.getState().submitOrder();
    expect(api.post).toHaveBeenCalledTimes(1);
    rejectFirst(new AxiosError('timeout', 'ECONNABORTED'));
    await first;
    const s = useCartStore.getState();
    expect(s.errorKey).toBe('order.retry.network');
    expect(s.items).toHaveLength(1);
    expect(s.isSubmitting).toBe(false);
    expect(s.rateLimited).toBe(false);
  });
});
