/** @author Ald1n <https://ald1n.com> */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const post = vi.fn();
vi.mock('@/api/client', () => ({ apiClient: { post: (...a: unknown[]) => post(...a) } }));

const { useCartStore } = await import('./cart');
const { useSessionStore } = await import('./session');
const { setLang } = await import('@/i18n');

const refuse = (status: number) => Object.assign(new Error('x'), { response: { status } });
const SESSION = {
  accessToken: 't',
  tenantId: 'tenant-1',
  locationId: 'loc-1',
  tableId: 'table-1',
  employeeId: 'guest-emp',
};
const PIZZA = { id: 'pizza', name: 'Pizza', basePriceMinor: 120000 };
const DRINK = { id: 'drink', name: 'Sok', basePriceMinor: 30000 };
const FRIES = { id: 'fries', name: 'Pomfrit', basePriceMinor: 40000 };
const calls = (suffix: string) =>
  post.mock.calls.filter(([u]) => String(u).endsWith(suffix) || u === suffix);
const productsOn = (orderId: string) =>
  calls('/items')
    .filter(([u]) => String(u).startsWith(`/orders/${orderId}/`))
    .map(([, b]) => (b as { productId: string }).productId);

// An error (401/429/503) can hit after SOME lines were added to the open order but before the
// send to the kitchen. Those lines are on the table's open bill; building a fresh order for the
// changed cart would put them there a second time.
describe.each([401, 429, 503])(
  'error %i after the first line was added, before the send',
  (status) => {
    beforeEach(() => {
      post.mockReset();
      setLang('sr');
      useCartStore.getState().reset();
      useCartStore.setState({
        isSubmitting: false,
        rateLimited: false,
        error: null,
        errorKey: null,
        lastOrderId: null,
      });
      useSessionStore.setState({ session: SESSION } as never);
    });

    it('the half-built order is finished first, only the new line becomes a new order', async () => {
      vi.useFakeTimers();
      try {
        let orders = 0;
        let drinkTries = 0;
        post.mockImplementation(async (url: string, body: { productId?: string }) => {
          if (url === '/orders') return { id: `o${++orders}` };
          if (body?.productId === 'drink' && ++drinkTries === 1) throw refuse(status);
          return {};
        });
        useCartStore.getState().addProduct(PIZZA as never);
        useCartStore.getState().addProduct(DRINK as never);
        await useCartStore.getState().submitOrder(); // pizza added, drink refused
        expect(productsOn('o1')).toEqual(['pizza', 'drink']); // (the refused attempt is recorded)
        await vi.advanceTimersByTimeAsync(31_000); // lets a 429 cooldown end
        useSessionStore.setState({ session: { ...SESSION } } as never); // a 401 ends it; the guest re-scans

        useCartStore.getState().addProduct(FRIES as never); // the guest changed the cart
        await useCartStore.getState().submitOrder();

        const pizzaPosts = calls('/items').filter(
          ([, b]) => (b as { productId: string }).productId === 'pizza'
        );
        expect(pizzaPosts).toHaveLength(1); // the pizza is on ONE order, never two
        expect(productsOn('o2')).toEqual(['fries']); // the new order carries only the surplus
        expect(calls('/send-to-kitchen').map(([u]) => u)).toEqual([
          '/orders/o1/send-to-kitchen',
          '/orders/o2/send-to-kitchen',
        ]);
        expect(orders).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a drink the guest deleted after the refusal is never added, sent or charged', async () => {
      vi.useFakeTimers();
      try {
        let orders = 0;
        let drinkTries = 0;
        post.mockImplementation(async (url: string, body: { productId?: string }) => {
          if (url === '/orders') return { id: `o${++orders}` };
          if (body?.productId === 'drink' && ++drinkTries === 1) throw refuse(status);
          return {};
        });
        useCartStore.getState().addProduct(PIZZA as never);
        useCartStore.getState().addProduct(DRINK as never);
        await useCartStore.getState().submitOrder(); // pizza added, drink refused
        await vi.advanceTimersByTimeAsync(31_000);
        useSessionStore.setState({ session: { ...SESSION } } as never);
        const drinkLine = useCartStore.getState().items.find((l) => l.productId === 'drink')!;
        useCartStore.getState().changeQuantity(drinkLine.id, -1);
        useCartStore.getState().addProduct(FRIES as never);
        await useCartStore.getState().submitOrder();

        const drinkSent = calls('/items').filter(
          ([, b]) => (b as { productId: string }).productId === 'drink'
        );
        expect(drinkSent).toHaveLength(1); // only the refused first try, never again
        expect(productsOn('o1')).toEqual(['pizza', 'drink']);
        expect(productsOn('o2')).toEqual(['fries']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a drink the guest kept is added to o1 exactly once, with the same id in both tries', async () => {
      vi.useFakeTimers();
      try {
        let drinkTries = 0;
        post.mockImplementation(async (url: string, body: { productId?: string }) => {
          if (url === '/orders') return { id: 'o1' };
          if (body?.productId === 'drink' && ++drinkTries === 1) throw refuse(status);
          return {};
        });
        useCartStore.getState().addProduct(PIZZA as never);
        useCartStore.getState().addProduct(DRINK as never);
        await useCartStore.getState().submitOrder();
        await vi.advanceTimersByTimeAsync(31_000);
        useSessionStore.setState({ session: { ...SESSION } } as never);
        useCartStore.getState().addProduct(FRIES as never);
        await useCartStore.getState().submitOrder();

        const drinks = calls('/items').filter(
          ([, b]) => (b as { productId: string }).productId === 'drink'
        );
        expect(drinks).toHaveLength(2); // the refused try and the retry...
        expect((drinks[0][1] as { id: string }).id).toBe((drinks[1][1] as { id: string }).id); // ...same id
      } finally {
        vi.useRealTimers();
      }
    });
  }
);

// A definite refusal while finishing the earlier order must not push its lines onto a second order.
describe.each([400, 422])('finishing the half-built order is refused with %i', (status) => {
  it('the pizza already on o1 is not sent again on o2', async () => {
    useCartStore.getState().reset();
    post.mockReset();
    useCartStore.setState({ isSubmitting: false, rateLimited: false, error: null, errorKey: null });
    useSessionStore.setState({ session: { ...SESSION } } as never);
    let orders = 0;
    let drinkTries = 0;
    post.mockImplementation(async (url: string, body: { productId?: string }) => {
      if (url === '/orders') return { id: `o${++orders}` };
      if (body?.productId === 'drink' && ++drinkTries <= 2)
        throw refuse(drinkTries === 1 ? 503 : status);
      return {};
    });
    useCartStore.getState().addProduct(PIZZA as never);
    useCartStore.getState().addProduct(DRINK as never);
    await useCartStore.getState().submitOrder(); // 503
    useCartStore.getState().addProduct(FRIES as never);
    await useCartStore.getState().submitOrder(); // finishing o1 is refused

    expect(orders).toBe(1); // no second order
    expect(
      calls('/items').filter(([, b]) => (b as { productId: string }).productId === 'pizza')
    ).toHaveLength(1);
    expect(useCartStore.getState().error).toBeTruthy(); // the guest sees it
    expect(useCartStore.getState().lastOrderId).toBeNull();
  });
});
