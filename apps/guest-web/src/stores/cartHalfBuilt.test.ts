/** @author Ald1n <https://ald1n.com> */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const post = vi.fn();
const get = vi.fn();
vi.mock('@/api/client', () => ({
  apiClient: { post: (...a: unknown[]) => post(...a), get: (...a: unknown[]) => get(...a) },
}));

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

    // 503 may or may not have been written, so it is not a clear refusal (see the next describe).
    it.runIf(status !== 503)(
      'a drink the guest deleted after the refusal is never added, sent or charged',
      async () => {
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
      }
    );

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

// No response or a 5xx on add-item: the line may be on the bill with its answer lost. It must not be
// dropped or changed: replay it with the same id (the server dedupes) and tell the guest.
describe.each([
  ['network error', () => Object.assign(new Error('Network Error'), { isAxiosError: true })],
  ['503', () => refuse(503)],
])('add-item ends without a clear answer (%s)', (_name, fail) => {
  beforeEach(() => {
    vi.useFakeTimers();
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
    useSessionStore.setState({ session: { ...SESSION } } as never);
  });
  afterEach(() => vi.useRealTimers());

  // 'first' = the pizza (added 0) is the unknown line; 'second' = the drink (added 1).
  it.each([
    ['first', 'pizza'],
    ['second', 'drink'],
  ])(
    'the %s line was written, then the guest deleted it: on the bill exactly once, guest told',
    async (_pos, unknown) => {
      let tries = 0;
      post.mockImplementation(async (url: string, body: { productId?: string }) => {
        if (url === '/orders') return { id: 'o1' };
        if (body?.productId === unknown && ++tries === 1) throw fail();
        return {};
      });
      useCartStore.getState().addProduct(PIZZA as never);
      useCartStore.getState().addProduct(DRINK as never);
      await useCartStore.getState().submitOrder();
      await vi.advanceTimersByTimeAsync(31_000);
      const line = useCartStore.getState().items.find((l) => l.productId === unknown)!;
      useCartStore.getState().changeQuantity(line.id, -1); // deleted
      await useCartStore.getState().submitOrder();

      const posts = calls('/items').filter(
        ([, b]) => (b as { productId: string }).productId === unknown
      );
      expect(posts).toHaveLength(2); // the lost try and ONE replay
      expect((posts[0][1] as { id: string }).id).toBe((posts[1][1] as { id: string }).id);
      expect(useCartStore.getState().errorKey).toBe('order.earlierSent'); // the guest is told
      expect(calls('/orders')).toHaveLength(1);
    }
  );

  it('the unknown line edited (quantity up) by the guest is not changed on the order; the extra is new', async () => {
    let tries = 0;
    post.mockImplementation(async (url: string, body: { productId?: string }) => {
      if (url === '/orders') return { id: `o${calls('/orders').length}` };
      if (body?.productId === 'pizza' && ++tries === 1) throw fail();
      return {};
    });
    useCartStore.getState().addProduct(PIZZA as never);
    await useCartStore.getState().submitOrder();
    await vi.advanceTimersByTimeAsync(31_000);
    useCartStore.getState().addProduct(PIZZA as never); // 1 -> 2
    await useCartStore.getState().submitOrder();

    const pizzaOnO1 = calls('/items').filter(
      ([u, b]) =>
        String(u).startsWith('/orders/o1/') && (b as { productId: string }).productId === 'pizza'
    );
    expect(pizzaOnO1.map(([, b]) => (b as { quantity: number }).quantity)).toEqual([1, 1]);
    const extra = calls('/items').filter(([u]) => String(u).startsWith('/orders/o2/'));
    expect(extra.map(([, b]) => (b as { quantity: number }).quantity)).toEqual([1]);
  });
});

// The order-status read distinguishes a paid bill from other write refusals.
describe('the earlier order is dead (voided, cancelled or closed)', () => {
  beforeEach(() => {
    post.mockReset();
    get.mockReset();
    setLang('sr');
    useCartStore.getState().reset();
    useCartStore.setState({
      isSubmitting: false,
      rateLimited: false,
      error: null,
      errorKey: null,
      lastOrderId: null,
    });
    useSessionStore.setState({ session: { ...SESSION } } as never);
  });

  it.each(['voided', 'cancelled'])(
    '%s: the attempt is dropped and a new cart goes through',
    async (state) => {
      get.mockResolvedValue({ orderStatus: state, itemCounts: {} });
      let orders = 0;
      let drinkTries = 0;
      post.mockImplementation(async (url: string, body: { productId?: string }) => {
        if (url === '/orders') return { id: `o${++orders}` };
        if (body?.productId === 'drink' && ++drinkTries === 1) throw refuse(503);
        if (
          url === '/orders/o1/send-to-kitchen' ||
          (url === '/orders/o1/items' && drinkTries === 2)
        ) {
          throw refuse(400); // the dead order refuses everything
        }
        return {};
      });
      useCartStore.getState().addProduct(PIZZA as never);
      useCartStore.getState().addProduct(DRINK as never);
      await useCartStore.getState().submitOrder(); // 503 on the drink
      useCartStore.getState().addProduct(FRIES as never);
      await useCartStore.getState().submitOrder(); // finishing o1 -> 400 -> status says dead
      expect(useCartStore.getState().errorKey).toBe('order.earlierClosed');
      await useCartStore.getState().submitOrder(); // the guest sends again: a new order

      expect(orders).toBe(2);
      expect(useCartStore.getState().lastOrderId).toBe('o2');
    }
  );

  it.each([
    [400, true],
    [409, true],
    [409, false],
  ])(
    'closed order refusing a write with %i leaves only new lines in the cart (edited: %s)',
    async (status, edited) => {
      get.mockResolvedValue({ orderStatus: 'closed', itemCounts: {} });
      let orders = 0;
      let drinkTries = 0;
      post.mockImplementation(async (url: string, body: { productId?: string }) => {
        if (url === '/orders') return { id: `o${++orders}` };
        if (body?.productId === 'drink' && ++drinkTries === 1) throw refuse(503);
        if (url.startsWith('/orders/o1/') && drinkTries > 1) throw refuse(status);
        return {};
      });
      useCartStore.getState().addProduct(PIZZA as never);
      useCartStore.getState().addProduct(DRINK as never);
      await useCartStore.getState().submitOrder(); // Pizza written; the drink's answer was lost.
      if (edited) useCartStore.getState().addProduct(FRIES as never);
      await useCartStore.getState().submitOrder();

      expect(get).toHaveBeenCalledWith('/guest/orders/o1/status');
      const { errorKey, items } = useCartStore.getState();
      const newProducts = edited ? ['fries'] : [];
      expect(errorKey).toBe('order.earlierClosedWaiter');
      expect(items.map((l) => l.productId)).toEqual(newProducts);
      await useCartStore.getState().submitOrder();
      expect(productsOn('o2')).toEqual(newProducts);
      expect(orders).toBe(edited ? 2 : 1);
    }
  );

  it('keeps the started attempt when the status check after a conflict fails', async () => {
    get.mockRejectedValueOnce(refuse(504)).mockResolvedValueOnce({ orderStatus: 'closed' });
    post
      .mockResolvedValueOnce({ id: 'o1' })
      .mockResolvedValueOnce({}) // Pizza was written.
      .mockRejectedValueOnce(refuse(503)) // The drink may have been written.
      .mockRejectedValue(refuse(409));
    useCartStore.getState().addProduct(PIZZA as never);
    useCartStore.getState().addProduct(DRINK as never);
    await useCartStore.getState().submitOrder();
    await useCartStore.getState().submitOrder();
    await useCartStore.getState().submitOrder();

    expect(calls('/orders')).toHaveLength(1);
    expect(useCartStore.getState().items).toEqual([]);
    expect(useCartStore.getState().errorKey).toBe('order.earlierClosedWaiter');
  });
});

// The lost answer must stay "unsure" through a LATER clear refusal of the same line.
describe('lost answer, then a clear refusal on the retry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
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
    useSessionStore.setState({ session: { ...SESSION } } as never);
  });
  afterEach(() => vi.useRealTimers());

  it.each([401, 429])(
    '%i on the retry keeps the line, so a deleted line is replayed once',
    async (status) => {
      let tries = 0;
      post.mockImplementation(async (url: string, body: { productId?: string }) => {
        if (url === '/orders') return { id: 'o1' };
        if (body?.productId === 'drink') {
          tries += 1;
          if (tries === 1) throw Object.assign(new Error('Network Error'), { isAxiosError: true });
          if (tries === 2) throw refuse(status);
        }
        return {};
      });
      useCartStore.getState().addProduct(PIZZA as never);
      useCartStore.getState().addProduct(DRINK as never);
      await useCartStore.getState().submitOrder(); // drink: answer lost
      await vi.advanceTimersByTimeAsync(31_000);
      await useCartStore.getState().submitOrder(); // plain retry: refused with a clear status
      useSessionStore.setState({ session: { ...SESSION } } as never); // a 401 ends it; re-scan
      await vi.advanceTimersByTimeAsync(31_000);
      const drink = useCartStore.getState().items.find((l) => l.productId === 'drink')!;
      useCartStore.getState().changeQuantity(drink.id, -1); // the guest deletes it
      await useCartStore.getState().submitOrder();

      const drinks = calls('/items').filter(
        ([, b]) => (b as { productId: string }).productId === 'drink'
      );
      expect(drinks).toHaveLength(3); // lost, refused, one replay
      expect(new Set(drinks.map(([, b]) => (b as { id: string }).id)).size).toBe(1);
      expect(useCartStore.getState().errorKey).toBe('order.earlierSent');
    }
  );
});
