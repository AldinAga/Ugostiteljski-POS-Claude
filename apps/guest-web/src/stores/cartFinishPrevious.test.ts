/** @author Ald1n <https://ald1n.com> */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const post = vi.fn();
vi.mock('@/api/client', () => ({ apiClient: { post: (...a: unknown[]) => post(...a) } }));

const { useCartStore } = await import('./cart');
const { useSessionStore } = await import('./session');
const { setLang, MESSAGES } = await import('@/i18n');

const lost = () => Object.assign(new Error('Network Error'), { isAxiosError: true });
const PIZZA = { id: 'pizza', name: 'Pizza', basePriceMinor: 120000 };
const DRINK = { id: 'drink', name: 'Sok', basePriceMinor: 30000 };

type Cfg = { headers?: Record<string, string> };
const calls = (suffix: string) =>
  post.mock.calls.filter(([u]) => String(u).endsWith(suffix) || u === suffix);

describe('the answer to a send is lost, then the guest adds a drink and sends again', () => {
  beforeEach(() => {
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
  });

  it('finishes the first order with its own key, then sends only the drink as a new order', async () => {
    let orders = 0;
    let sends = 0;
    post.mockImplementation(async (url: string) => {
      if (url === '/orders') return { id: `o${++orders}` };
      if (url.endsWith('/send-to-kitchen') && ++sends === 1) throw lost();
      return {};
    });

    useCartStore.getState().addProduct(PIZZA as never);
    await useCartStore.getState().submitOrder(); // the kitchen got it, the answer was lost
    expect(useCartStore.getState().lastOrderId).toBeNull();

    useCartStore.getState().addProduct(DRINK as never);
    await useCartStore.getState().submitOrder();

    // The pizza order is replayed (same order, same send key): the server dedupes it.
    const sendCalls = calls('/send-to-kitchen');
    expect(sendCalls[0][0]).toBe('/orders/o1/send-to-kitchen');
    expect(sendCalls[1][0]).toBe('/orders/o1/send-to-kitchen');
    expect((sendCalls[1][2] as Cfg).headers?.['Idempotency-Key']).toBe(
      (sendCalls[0][2] as Cfg).headers?.['Idempotency-Key']
    );
    // The pizza line is added once in total, and the second order carries ONLY the drink.
    const items = calls('/items');
    expect(
      items.filter(([, b]) => (b as { productId: string }).productId === 'pizza')
    ).toHaveLength(1);
    expect(items.filter(([u]) => String(u).startsWith('/orders/o2/'))).toHaveLength(1);
    expect(
      (items.find(([u]) => String(u).startsWith('/orders/o2/'))![1] as { productId: string })
        .productId
    ).toBe('drink');
    expect(orders).toBe(2);
    expect(useCartStore.getState().items).toHaveLength(0);
    expect(useCartStore.getState().lastOrderId).toBe('o2');
  });

  it('nothing new in the cart: a plain retry still finishes the same order only', async () => {
    let sends = 0;
    post.mockImplementation(async (url: string) => {
      if (url === '/orders') return { id: 'o1' };
      if (url.endsWith('/send-to-kitchen') && ++sends === 1) throw lost();
      return {};
    });
    useCartStore.getState().addProduct(PIZZA as never);
    await useCartStore.getState().submitOrder();
    await useCartStore.getState().submitOrder();
    expect(calls('/orders').filter(([u]) => u === '/orders')).toHaveLength(1);
    expect(useCartStore.getState().lastOrderId).toBe('o1');
  });

  describe('the first send was never tried (create refused): old lines are NOT revived', () => {
    const refuse = (status: number) =>
      Object.assign(new Error('refused'), {
        isAxiosError: true,
        response: { status, data: {}, headers: { 'retry-after': '1' } },
      });

    it.each([429, 503])(
      '%i on create, pizza deleted, drink added: only the drink is ordered',
      async (status) => {
        vi.useFakeTimers();
        try {
          let orders = 0;
          post.mockImplementation(async (url: string) => {
            if (url === '/orders') {
              orders += 1;
              if (orders === 1) throw refuse(status);
              return { id: 'o2' };
            }
            return {};
          });
          useCartStore.getState().addProduct(PIZZA as never);
          await useCartStore.getState().submitOrder();
          await vi.advanceTimersByTimeAsync(31_000); // lets a 429 cooldown end
          const lineId = useCartStore.getState().items[0].id;
          useCartStore.getState().changeQuantity(lineId, -1);
          useCartStore.getState().addProduct(DRINK as never);
          await useCartStore.getState().submitOrder();

          const items = calls('/items');
          expect(items).toHaveLength(1);
          expect((items[0][1] as { productId: string }).productId).toBe('drink');
          expect(calls('/send-to-kitchen')).toHaveLength(1);
        } finally {
          vi.useRealTimers();
        }
      }
    );

    it('pizza reduced 2 to 1 after a refused create: the order has ONE pizza, not two', async () => {
      let orders = 0;
      post.mockImplementation(async (url: string) => {
        if (url === '/orders') {
          orders += 1;
          if (orders === 1) throw refuse(503);
          return { id: 'o2' };
        }
        return {};
      });
      useCartStore.getState().addProduct(PIZZA as never);
      useCartStore.getState().addProduct(PIZZA as never);
      await useCartStore.getState().submitOrder();
      useCartStore.getState().changeQuantity(useCartStore.getState().items[0].id, -1);
      await useCartStore.getState().submitOrder();
      const items = calls('/items');
      expect(items).toHaveLength(1);
      expect((items[0][1] as { quantity: number }).quantity).toBe(1);
    });
  });

  it('a note added AFTER the pizza was sent is not silently lost and not cooked twice', async () => {
    let sends = 0;
    post.mockImplementation(async (url: string) => {
      if (url === '/orders') return { id: 'o1' };
      if (url.endsWith('/send-to-kitchen') && ++sends === 1) throw lost();
      return {};
    });
    useCartStore.getState().addProduct(PIZZA as never);
    await useCartStore.getState().submitOrder();
    useCartStore.getState().setNote(useCartStore.getState().items[0].id, 'bez luka');
    await useCartStore.getState().submitOrder();

    expect(calls('/items')).toHaveLength(1); // no second pizza
    expect(calls('/orders').filter(([u]) => u === '/orders')).toHaveLength(1);
    expect(useCartStore.getState().errorKey).toBe('order.earlierSent');
    expect(useCartStore.getState().error).toBe(MESSAGES.sr['order.earlierSent']);
    expect(useCartStore.getState().lastOrderId).toBeNull(); // no jump to the status page: the notice stays visible
    expect(useCartStore.getState().items).toHaveLength(0);
  });

  it('after a page reload the unconfirmed order is still finished first', async () => {
    let sends = 0;
    post.mockImplementation(async (url: string) => {
      if (url === '/orders') return { id: 'o1' };
      if (url.endsWith('/send-to-kitchen') && ++sends === 1) throw lost();
      return {};
    });
    useCartStore.getState().addProduct(PIZZA as never);
    await useCartStore.getState().submitOrder();
    const savedItems = useCartStore.getState().items;

    vi.resetModules(); // a reload: fresh module state, sessionStorage kept
    const fresh = await import('./cart');
    const freshSession = await import('./session');
    freshSession.useSessionStore.setState({
      session: useSessionStore.getState().session,
    } as never);
    fresh.useCartStore.setState({ items: savedItems });
    fresh.useCartStore.getState().addProduct(DRINK as never);
    await fresh.useCartStore.getState().submitOrder();

    expect(calls('/send-to-kitchen')[1][0]).toBe('/orders/o1/send-to-kitchen');
    expect(
      calls('/items').filter(([, b]) => (b as { productId: string }).productId === 'pizza')
    ).toHaveLength(1);
  });

  it('the guest REDUCES the pizza after the lost answer: the old order still finishes, nothing extra is sent', async () => {
    let orders = 0;
    let sends = 0;
    post.mockImplementation(async (url: string) => {
      if (url === '/orders') return { id: `o${++orders}` };
      if (url.endsWith('/send-to-kitchen') && ++sends === 1) throw lost();
      return {};
    });
    useCartStore.getState().addProduct(PIZZA as never);
    useCartStore.getState().addProduct(PIZZA as never);
    await useCartStore.getState().submitOrder();
    useCartStore.getState().changeQuantity(useCartStore.getState().items[0].id, -1);
    await useCartStore.getState().submitOrder();
    expect(orders).toBe(1);
    expect(calls('/send-to-kitchen')[1][0]).toBe('/orders/o1/send-to-kitchen');
    expect(useCartStore.getState().items).toHaveLength(0);
    // The reduction cannot reach a sent order: the guest is told, not sent to the status page.
    expect(useCartStore.getState().errorKey).toBe('order.earlierSent');
    expect(useCartStore.getState().lastOrderId).toBeNull();
  });

  it('the guest DELETES the pizza and adds a drink: pizza order finishes, only the drink is new', async () => {
    let orders = 0;
    let sends = 0;
    post.mockImplementation(async (url: string) => {
      if (url === '/orders') return { id: `o${++orders}` };
      if (url.endsWith('/send-to-kitchen') && ++sends === 1) throw lost();
      return {};
    });
    useCartStore.getState().addProduct(PIZZA as never);
    await useCartStore.getState().submitOrder();
    useCartStore.getState().changeQuantity(useCartStore.getState().items[0].id, -1);
    useCartStore.getState().addProduct(DRINK as never);
    await useCartStore.getState().submitOrder();
    expect(calls('/send-to-kitchen')[1][0]).toBe('/orders/o1/send-to-kitchen');
    // Deleting a sent pizza is a change too: stop with the notice, the drink waits in the cart.
    expect(orders).toBe(1);
    expect(useCartStore.getState().errorKey).toBe('order.earlierSent');
    expect(useCartStore.getState().items.map((i) => i.productId)).toEqual(['drink']);
    expect(useCartStore.getState().lastOrderId).toBeNull();
    // The next tap sends only the drink, as its own order.
    await useCartStore.getState().submitOrder();
    const o2Items = calls('/items').filter(([u]) => String(u).startsWith('/orders/o2/'));
    expect(o2Items).toHaveLength(1);
    expect((o2Items[0][1] as { productId: string }).productId).toBe('drink');
    expect(orders).toBe(2);
    expect(useCartStore.getState().lastOrderId).toBe('o2');
  });
});
