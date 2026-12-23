import { beforeEach, describe, expect, it, vi } from 'vitest';

const post = vi.fn();
vi.mock('@/api/client', () => ({ apiClient: { post: (...a: unknown[]) => post(...a) } }));

import { LAST_ORDER_TTL_MS, loadLastOrder, saveLastOrder } from './lastOrder';

const session = (accessToken: string) =>
  ({ accessToken, tenantId: 't', locationId: 'l', tableId: 'tb', employeeId: 'e' }) as never;

describe('lastOrder persistence', () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.useRealTimers();
  });

  it('survives a reload for the same session only', () => {
    saveLastOrder('o1', 'tok');
    expect(loadLastOrder('tok')).toBe('o1');
    expect(loadLastOrder('other')).toBeNull();
    expect(loadLastOrder('tok')).toBeNull(); // mismatch removed it
  });

  it('expires after the TTL', () => {
    vi.useFakeTimers();
    saveLastOrder('o1', 'tok');
    vi.advanceTimersByTime(LAST_ORDER_TTL_MS + 1);
    expect(loadLastOrder('tok')).toBeNull();
  });

  it('store restores it on load, submit saves it, reset and session end clear it', async () => {
    const { useSessionStore } = await import('./session');
    useSessionStore.setState({ session: session('tok') });
    saveLastOrder('o9', 'tok');
    vi.resetModules();
    const { useCartStore: fresh } = await import('./cart');
    expect(fresh.getState().lastOrderId).toBe('o9');
    fresh.getState().reset();
    expect(loadLastOrder('tok')).toBeNull();

    saveLastOrder('o9', 'tok');
    const { useSessionStore: s2 } = await import('./session');
    s2.getState().clearSession();
    expect(loadLastOrder('tok')).toBeNull();
    expect(fresh.getState().lastOrderId).toBeNull();
  });
});

describe('cart store follows the session for the remembered order', () => {
  it('a new session in the same tab does not inherit the previous order', async () => {
    const { useCartStore } = await import('@/stores/cart');
    const { useSessionStore } = await import('@/stores/session');
    const base = {
      accessToken: 'tok-1',
      tenantId: 'ten',
      locationId: 'loc',
      currency: 'RSD',
      tableId: 'tab',
      tableLabel: 'Sto 1',
      employeeId: 'emp',
    };
    useSessionStore.setState({ session: base });
    saveLastOrder('order-1', 'tok-1');
    useCartStore.setState({ lastOrderId: 'order-1' });

    useSessionStore.setState({ session: { ...base, accessToken: 'tok-2' } });
    expect(useCartStore.getState().lastOrderId).toBeNull();

    // Same guest session again keeps the order it owns.
    saveLastOrder('order-2', 'tok-2');
    useSessionStore.setState({ session: { ...base, accessToken: 'tok-2' } });
    expect(useCartStore.getState().lastOrderId).toBe('order-2');
  });
});
