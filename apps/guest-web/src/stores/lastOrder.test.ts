import { beforeEach, describe, expect, it, vi } from 'vitest';

const post = vi.fn();
const get = vi.fn();
vi.mock('@/api/client', () => ({
  apiClient: { post: (...a: unknown[]) => post(...a), get: (...a: unknown[]) => get(...a) },
}));

import { LAST_ORDER_TTL_MS, loadLastOrder, saveLastOrder } from './lastOrder';

const session = (accessToken: string) =>
  ({ accessToken, tenantId: 't', locationId: 'l', tableId: 'tb', employeeId: 'e' }) as never;

describe('lastOrder persistence', () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.useRealTimers();
  });

  it('survives a reload for the same table only', () => {
    saveLastOrder('o1', 'ten:tab');
    expect(loadLastOrder('ten:tab')).toBe('o1');
    expect(loadLastOrder('ten:other')).toBeNull();
    expect(loadLastOrder('ten:tab')).toBeNull(); // mismatch removed it
  });

  it('expires after the TTL', () => {
    vi.useFakeTimers();
    saveLastOrder('o1', 'ten:tab');
    vi.advanceTimersByTime(LAST_ORDER_TTL_MS + 1);
    expect(loadLastOrder('ten:tab')).toBeNull();
  });

  it('store restores it on load, submit saves it, reset and session end clear it', async () => {
    const { useSessionStore } = await import('./session');
    useSessionStore.setState({ session: session('tok') });
    saveLastOrder('o9', 't:tb');
    vi.resetModules();
    const { useCartStore: fresh } = await import('./cart');
    expect(fresh.getState().lastOrderId).toBe('o9');
    fresh.getState().reset();
    expect(loadLastOrder('t:tb')).toBeNull();

    saveLastOrder('o9', 't:tb');
    const { useSessionStore: s2 } = await import('./session');
    s2.getState().clearSession();
    expect(loadLastOrder('t:tb')).toBeNull();
    expect(fresh.getState().lastOrderId).toBeNull();
  });
});

describe('cart store follows the table for the remembered order', () => {
  const base = {
    accessToken: 'tok-1',
    tenantId: 'ten',
    locationId: 'loc',
    currency: 'RSD',
    tableId: 'tab',
    tableLabel: 'Sto 1',
    employeeId: 'emp',
  };
  async function stores() {
    const { useCartStore } = await import('@/stores/cart');
    const { useSessionStore } = await import('@/stores/session');
    useSessionStore.setState({ session: base });
    saveLastOrder('order-1', 'ten:tab');
    useCartStore.setState({ lastOrderId: 'order-1' });
    return { useCartStore, useSessionStore };
  }

  it('a re-scan of the same table (new token) keeps the guest own unfinished order', async () => {
    const { useCartStore, useSessionStore } = await stores();
    useSessionStore.setState({ session: { ...base, accessToken: 'tok-2' } });
    expect(useCartStore.getState().lastOrderId).toBe('order-1');
  });

  it('another table does not inherit it', async () => {
    const { useCartStore, useSessionStore } = await stores();
    useSessionStore.setState({ session: { ...base, accessToken: 'tok-2', tableId: 'tab2' } });
    expect(useCartStore.getState().lastOrderId).toBeNull();
  });

  it('another tenant with the same table id does not inherit it', async () => {
    const { useCartStore, useSessionStore } = await stores();
    useSessionStore.setState({ session: { ...base, accessToken: 'tok-2', tenantId: 'ten2' } });
    expect(useCartStore.getState().lastOrderId).toBeNull();
  });

  it('a finished order is not kept for a re-scan', async () => {
    const { useCartStore, useSessionStore } = await stores();
    const { useOrderStatusStore } = await import('@/orderStatus/orderStatus');
    get.mockResolvedValue({
      orderId: 'order-1',
      orderStatus: 'closed',
      itemCounts: { served: 2 },
    });
    await useOrderStatusStore.getState().refresh('order-1');
    useSessionStore.setState({ session: { ...base, accessToken: 'tok-2' } });
    expect(useCartStore.getState().lastOrderId).toBeNull();
  });
});
