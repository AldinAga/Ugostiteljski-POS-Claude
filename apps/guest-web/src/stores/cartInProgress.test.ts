/** @author Ald1n <https://ald1n.com> */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const post = vi.fn();
vi.mock('@/api/client', () => ({ apiClient: { post: (...a: unknown[]) => post(...a) } }));

const { useCartStore } = await import('./cart');
const { useSessionStore } = await import('./session');
const { setLang, MESSAGES } = await import('@/i18n');

const busy = () =>
  Object.assign(new Error('Conflict'), {
    isAxiosError: true,
    response: {
      status: 409,
      data: { statusCode: 409, message: 'IDEMPOTENCY_REQUEST_IN_PROGRESS' },
    },
  });
const PIZZA = { id: 'pizza', name: 'Pizza', basePriceMinor: 120000 };
type Cfg = { headers?: Record<string, string> };
const sendCalls = () => post.mock.calls.filter(([u]) => String(u).endsWith('/send-to-kitchen'));

describe('409 IDEMPOTENCY_REQUEST_IN_PROGRESS: the server is still on the same request', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    post.mockReset();
    setLang('sr');
    useCartStore.getState().reset();
    useCartStore.setState({ isSubmitting: false, error: null, errorKey: null, lastOrderId: null });
    useSessionStore.setState({
      session: {
        accessToken: 't',
        tenantId: 'tenant-1',
        locationId: 'loc-1',
        tableId: 'table-1',
        employeeId: 'guest-emp',
      },
    } as never);
    useCartStore.getState().addProduct(PIZZA as never);
  });
  afterEach(() => vi.useRealTimers());

  it('waits and repeats the same request with the same key, then succeeds with one order', async () => {
    let busyLeft = 5; // the longest wait the client allows (25 s)
    post.mockImplementation(async (url: string) => {
      if (url === '/orders') return { id: 'o1' };
      if (url.endsWith('/send-to-kitchen') && busyLeft-- > 0) throw busy();
      return {};
    });
    const done = useCartStore.getState().submitOrder();
    await vi.advanceTimersByTimeAsync(40_000);
    await done;

    const sends = sendCalls();
    expect(sends).toHaveLength(6);
    const keys = sends.map(([, , c]) => (c as Cfg).headers?.['Idempotency-Key']);
    expect(new Set(keys).size).toBe(1);
    expect(post.mock.calls.filter(([u]) => u === '/orders')).toHaveLength(1);
    expect(useCartStore.getState().lastOrderId).toBe('o1');
    expect(useCartStore.getState().error).toBeNull();
  });

  it('still busy after the waits: a plain retry message, no success, and the attempt is kept', async () => {
    let alwaysBusy = true;
    post.mockImplementation(async (url: string) => {
      if (url === '/orders') return { id: 'o1' };
      if (url.endsWith('/send-to-kitchen') && alwaysBusy) throw busy();
      return {};
    });
    const first = useCartStore.getState().submitOrder();
    await vi.advanceTimersByTimeAsync(40_000);
    await first;

    const s = useCartStore.getState();
    expect(s.lastOrderId).toBeNull();
    expect(s.items).toHaveLength(1);
    expect(s.error).toBe(MESSAGES.sr['order.retry.network']);
    expect(s.error).not.toMatch(/IDEMPOTENCY/);

    // The next tap is a replay of the SAME order and key, not a fresh order.
    alwaysBusy = false;
    const keyBefore = (sendCalls()[0][2] as Cfg).headers?.['Idempotency-Key'];
    await useCartStore.getState().submitOrder();
    expect(post.mock.calls.filter(([u]) => u === '/orders')).toHaveLength(1);
    expect((sendCalls().at(-1)![2] as Cfg).headers?.['Idempotency-Key']).toBe(keyBefore);
    expect(useCartStore.getState().lastOrderId).toBe('o1');
  });

  it('also on POST /orders: waits and repeats the same create key, one order', async () => {
    let busyLeft = 2;
    post.mockImplementation(async (url: string) => {
      if (url === '/orders' && busyLeft-- > 0) throw busy();
      if (url === '/orders') return { id: 'o1' };
      return {};
    });
    const done = useCartStore.getState().submitOrder();
    await vi.advanceTimersByTimeAsync(40_000);
    await done;
    const creates = post.mock.calls.filter(([u]) => u === '/orders');
    expect(creates).toHaveLength(3);
    expect(new Set(creates.map(([, , c]) => (c as Cfg).headers?.['Idempotency-Key'])).size).toBe(1);
    expect(useCartStore.getState().lastOrderId).toBe('o1');
    expect(useCartStore.getState().error).toBeNull();
  });
});
