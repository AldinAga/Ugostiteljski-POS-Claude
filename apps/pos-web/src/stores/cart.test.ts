import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Product } from './catalog';

const getMock = vi.fn();
const postMock = vi.fn();
const patchMock = vi.fn();
const gatewayPostMock = vi.fn();
const gatewayGetMock = vi.fn();

vi.mock('@/api/client', () => ({
  apiClient: {
    get: (...args: unknown[]) => getMock(...args),
    post: (...args: unknown[]) => postMock(...args),
    patch: (...args: unknown[]) => patchMock(...args),
  },
}));

vi.mock('@/api/gatewayClient', () => ({
  gatewayClient: {
    post: (...args: unknown[]) => gatewayPostMock(...args),
    get: (...args: unknown[]) => gatewayGetMock(...args),
  },
}));

/**
 * Offline slice 2 (see docs/superpowers/specs/2026-08-18-offline-order-creation.md):
 * addProduct/sendToKitchen now route through the Site Gateway (gatewayPostMock), same as
 * ensureOrder already did in slice 1 — not through cloud-api (postMock) directly.
 */

vi.mock('@/utils/config', () => ({
  config: {
    tenant: { defaultTenantId: 'tenant-1' },
    api: { baseUrl: 'http://localhost', timeout: 1000 },
  },
}));

const { useCartStore } = await import('./cart');

const product: Product = {
  id: 'prod-1',
  categoryId: 'cat-1',
  name: 'Espresso',
  basePriceMinor: 25000,
  currency: 'RSD',
  isActive: true,
  displayOrder: 0,
};

function resetStore() {
  // reset() also drops any in-flight order-creation promise, which setState alone cannot.
  useCartStore.getState().reset();
  useCartStore.setState({
    locationId: null,
    orderId: null,
    revision: null,
    status: 'idle',
    items: [],
    totalMinor: 0,
    currency: 'RSD',
    isResolvingLocation: false,
    isCreatingOrder: false,
    isAddingItem: false,
    isSending: false,
    error: null,
  });
}

describe('useCartStore', () => {
  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
    patchMock.mockReset();
    gatewayPostMock.mockReset();
    gatewayGetMock.mockReset();
    resetStore();
  });

  it('resolves and caches the tenant location id', async () => {
    getMock.mockResolvedValueOnce([{ id: 'loc-1' }]);

    const id = await useCartStore.getState().resolveLocationId();
    expect(id).toBe('loc-1');
    expect(useCartStore.getState().locationId).toBe('loc-1');

    // Second call must not re-fetch — the id is cached on the store.
    await useCartStore.getState().resolveLocationId();
    expect(getMock).toHaveBeenCalledTimes(1);
  });

  describe('ensureOrder concurrency (duplicate-order guard)', () => {
    /** A gateway POST /orders that does not resolve until we say so. */
    function deferredOrderCreate() {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      gatewayPostMock.mockImplementation(async (path: string) => {
        if (path === '/orders') {
          await gate;
          return {
            id: 'order-1',
            revision: 1,
            status: 'open',
            currency: 'RSD',
            totalMinor: 0,
            items: [],
          };
        }
        return {
          id: 'order-1',
          revision: 2,
          status: 'open',
          currency: 'RSD',
          totalMinor: 0,
          items: [],
        };
      });
      return { release };
    }

    it('two concurrent ensureOrder calls create exactly ONE order', async () => {
      getMock.mockResolvedValue([{ id: 'loc-1' }]);
      const { release } = deferredOrderCreate();

      // Both callers observe orderId === null before the first POST resolves.
      const a = useCartStore.getState().ensureOrder('emp-1');
      const b = useCartStore.getState().ensureOrder('emp-1');
      release();
      const [first, second] = await Promise.all([a, b]);

      const createCalls = gatewayPostMock.mock.calls.filter(([path]) => path === '/orders');
      expect(createCalls).toHaveLength(1);
      expect(first).toEqual(second);
      expect(useCartStore.getState().orderId).toBe('order-1');
    });

    it('a rapid double-tap on "Add product" still opens exactly ONE order', async () => {
      getMock.mockResolvedValue([{ id: 'loc-1' }]);
      const { release } = deferredOrderCreate();

      const taps = Promise.all([
        useCartStore.getState().addProduct(product, 1, 'emp-1'),
        useCartStore.getState().addProduct(product, 1, 'emp-1'),
      ]);
      release();
      await taps;

      const createCalls = gatewayPostMock.mock.calls.filter(([path]) => path === '/orders');
      expect(createCalls).toHaveLength(1);
      // ...and every add-item went to that same single order.
      const itemCalls = gatewayPostMock.mock.calls.filter(([path]) =>
        String(path).includes('/items')
      );
      expect(itemCalls).toHaveLength(2);
      expect(itemCalls.every(([path]) => path === '/orders/order-1/items')).toBe(true);
    });

    it('does not leak the in-flight promise: a failed creation is retryable', async () => {
      getMock.mockResolvedValue([{ id: 'loc-1' }]);
      gatewayPostMock.mockRejectedValueOnce(new Error('gateway down'));

      await expect(useCartStore.getState().ensureOrder('emp-1')).rejects.toThrow();

      gatewayPostMock.mockResolvedValueOnce({
        id: 'order-2',
        revision: 1,
        status: 'open',
        currency: 'RSD',
        totalMinor: 0,
        items: [],
      });
      const retried = await useCartStore.getState().ensureOrder('emp-1');
      expect(retried.orderId).toBe('order-2');
    });

    it('returns the existing order without a POST once one is already open', async () => {
      useCartStore.setState({ orderId: 'order-9', revision: 3 });
      const result = await useCartStore.getState().ensureOrder('emp-1');
      expect(result).toEqual({ orderId: 'order-9', revision: 3 });
      expect(gatewayPostMock).not.toHaveBeenCalled();
    });
  });

  describe('reset() vs. in-flight work (wrong-table guard)', () => {
    /**
     * The scenario: the cashier taps "Add product" on table 5, the gateway POST is slow
     * (degraded WAN), they back out and select table 8 — which calls reset(). When table
     * 5's POST finally resolves, its result must NOT land in table 8's cart.
     *
     * reset() dropping `inFlightOrderCreation` cannot achieve this on its own: nulling a
     * variable does not cancel a promise, and its success path still runs `set()`.
     */
    function deferredOrderCreate(orderId: string) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      gatewayPostMock.mockImplementation(async (path: string) => {
        if (path === '/orders') {
          await gate;
          return {
            id: orderId,
            revision: 1,
            status: 'open',
            currency: 'RSD',
            totalMinor: 0,
            items: [],
          };
        }
        return {
          id: orderId,
          revision: 2,
          status: 'open',
          currency: 'RSD',
          totalMinor: 0,
          items: [],
        };
      });
      return { release };
    }

    it('an order creation that resolves AFTER a reset never lands in the new cart', async () => {
      getMock.mockResolvedValue([{ id: 'loc-1' }]);
      const { release } = deferredOrderCreate('order-table-5');

      // Table 5: creation starts and stalls mid-flight.
      const table5 = useCartStore.getState().ensureOrder('emp-1');

      // Cashier backs out and selects table 8.
      useCartStore.getState().reset();

      // Table 5's POST now resolves.
      release();
      await expect(table5).resolves.toEqual({ orderId: 'order-table-5', revision: 1 });

      // THE CONTRACT: table 8's cart is untouched. If orderId were 'order-table-5' here,
      // the next addProduct would silently bill table 5.
      const state = useCartStore.getState();
      expect(state.orderId).toBeNull();
      expect(state.revision).toBeNull();
      expect(state.status).toBe('idle');
      expect(state.items).toEqual([]);
      expect(state.totalMinor).toBe(0);
      // ...and the stale creation must not leave a spinner running on the new table either.
      expect(state.isCreatingOrder).toBe(false);
    });

    it('the new table opens its OWN order after a reset, not the stalled one', async () => {
      getMock.mockResolvedValue([{ id: 'loc-1' }]);
      const { release } = deferredOrderCreate('order-table-5');

      const table5 = useCartStore.getState().ensureOrder('emp-1');
      // ensureOrder resolves the location before it POSTs, so let that microtask run:
      // otherwise table 5's POST is still unissued and would consume the one-time mock
      // queued below for table 8.
      await new Promise((r) => setTimeout(r, 0));
      useCartStore.getState().reset();

      // Table 8 asks for an order while table 5's creation is still in flight. It must
      // NOT be served the previous table's in-flight creation.
      gatewayPostMock.mockResolvedValueOnce({
        id: 'order-table-8',
        revision: 1,
        status: 'open',
        currency: 'RSD',
        totalMinor: 0,
        items: [],
      });
      const table8 = await useCartStore.getState().ensureOrder('emp-1');
      expect(table8.orderId).toBe('order-table-8');
      expect(useCartStore.getState().orderId).toBe('order-table-8');

      // Table 5's creation resolving late must not clobber table 8's now-open order.
      release();
      await table5;
      expect(useCartStore.getState().orderId).toBe('order-table-8');

      // Two distinct tables, two distinct orders — the guard must not dedupe across a reset.
      const createCalls = gatewayPostMock.mock.calls.filter(([path]) => path === '/orders');
      expect(createCalls).toHaveLength(2);
    });

    it('an item added on the previous table does not appear in the new cart', async () => {
      getMock.mockResolvedValue([{ id: 'loc-1' }]);
      const { release } = deferredOrderCreate('order-table-5');

      // The full cashier path, not just ensureOrder: addProduct -> ensureOrder -> POST items.
      const tap = useCartStore.getState().addProduct(product, 1, 'emp-1');
      useCartStore.getState().reset();
      release();
      await tap;

      // The item really was billed — to table 5's order, where the cashier put it.
      expect(
        gatewayPostMock.mock.calls.some(([path]) => path === '/orders/order-table-5/items')
      ).toBe(true);

      // But table 8's cart shows none of it.
      const state = useCartStore.getState();
      expect(state.orderId).toBeNull();
      expect(state.items).toEqual([]);
      expect(state.totalMinor).toBe(0);
      expect(state.isAddingItem).toBe(false);
    });

    it('a failure on the previous table does not surface as an error on the new one', async () => {
      getMock.mockResolvedValue([{ id: 'loc-1' }]);
      let reject!: (err: Error) => void;
      gatewayPostMock.mockImplementation(
        () =>
          new Promise((_resolve, rej) => {
            reject = rej;
          })
      );

      const table5 = useCartStore.getState().ensureOrder('emp-1');
      // The POST is only issued after resolveLocationId() settles, so `reject` does not
      // exist yet on the synchronous next line — let the location microtask run first.
      await new Promise((r) => setTimeout(r, 0));
      useCartStore.getState().reset();
      reject(new Error('gateway down'));
      await expect(table5).rejects.toThrow();

      expect(useCartStore.getState().error).toBeNull();
      expect(useCartStore.getState().isCreatingOrder).toBe(false);
    });
  });

  it('creates the order and adds the item via the Site Gateway (local-first, both slices)', async () => {
    getMock.mockResolvedValueOnce([{ id: 'loc-1' }]);
    gatewayPostMock.mockResolvedValueOnce({
      id: 'order-1',
      revision: 1,
      status: 'open',
      currency: 'RSD',
      totalMinor: 0,
      items: [],
    });
    gatewayPostMock.mockResolvedValueOnce({
      id: 'order-1',
      revision: 2,
      status: 'open',
      currency: 'RSD',
      totalMinor: 25000,
      items: [
        {
          id: 'item-1',
          productId: 'prod-1',
          productName: 'Espresso',
          quantity: 1,
          unitPriceMinor: 25000,
          lineTotalMinor: 25000,
          status: 'pending',
        },
      ],
    });

    await useCartStore.getState().addProduct(product, 1, 'emp-1');

    // Order CREATE goes to the Site Gateway (local-first, slice 1).
    expect(gatewayPostMock).toHaveBeenCalledTimes(2);
    expect(gatewayPostMock).toHaveBeenNthCalledWith(
      1,
      '/orders',
      expect.objectContaining({
        id: expect.any(String),
        tenantId: 'tenant-1',
        locationId: 'loc-1',
        employeeId: 'emp-1',
      })
    );
    // Adding the item also goes through the Site Gateway now (slice 2), not cloud-api directly.
    expect(gatewayPostMock).toHaveBeenNthCalledWith(
      2,
      '/orders/order-1/items',
      expect.objectContaining({ id: expect.any(String), productId: 'prod-1', quantity: 1 })
    );
    expect(postMock).not.toHaveBeenCalled();

    const state = useCartStore.getState();
    expect(state.orderId).toBe('order-1');
    expect(state.revision).toBe(2);
    expect(state.items).toHaveLength(1);
    expect(state.totalMinor).toBe(25000);
    expect(state.error).toBeNull();
  });

  it('reuses the existing order on a second addProduct call (no duplicate order-create)', async () => {
    useCartStore.setState({ locationId: 'loc-1', orderId: 'order-1', revision: 3, status: 'open' });
    gatewayPostMock.mockResolvedValueOnce({
      id: 'order-1',
      revision: 4,
      status: 'open',
      currency: 'RSD',
      totalMinor: 50000,
      items: [
        {
          id: 'item-2',
          productId: 'prod-1',
          productName: 'Espresso',
          quantity: 2,
          unitPriceMinor: 25000,
          lineTotalMinor: 50000,
          status: 'pending',
        },
      ],
    });

    await useCartStore.getState().addProduct(product, 2, 'emp-1');

    expect(gatewayPostMock).toHaveBeenCalledTimes(1);
    expect(gatewayPostMock).toHaveBeenCalledWith(
      '/orders/order-1/items',
      expect.objectContaining({ quantity: 2 })
    );
  });

  it('sends the product station code to the gateway, and omits it for a product without one', async () => {
    // Without it the gateway stores NULL and the item never reaches its offline kitchen board.
    // Full bodies, not objectContaining: the gateway schema is additionalProperties:false.
    useCartStore.setState({ locationId: 'loc-1', orderId: 'order-1', revision: 3, status: 'open' });
    const reply = {
      id: 'order-1',
      revision: 4,
      status: 'open',
      currency: 'RSD',
      totalMinor: 25000,
      items: [],
    };
    gatewayPostMock.mockResolvedValue(reply);
    const base = {
      id: expect.any(String),
      productId: product.id,
      productName: product.name,
      quantity: 1,
      unitPriceMinor: product.basePriceMinor,
      employeeId: 'emp-1',
    };

    await useCartStore
      .getState()
      .addProduct({ ...product, kitchenStation: 'Beverages' }, 1, 'emp-1');
    expect(gatewayPostMock).toHaveBeenLastCalledWith('/orders/order-1/items', {
      ...base,
      kitchenStation: 'Beverages',
    });

    for (const none of [null, undefined, '']) {
      await useCartStore.getState().addProduct({ ...product, kitchenStation: none }, 1, 'emp-1');
      expect(gatewayPostMock).toHaveBeenLastCalledWith('/orders/order-1/items', base);
    }
  });

  it('sends selected modifiers and the note to the gateway and maps them onto the cart line', async () => {
    useCartStore.setState({ locationId: 'loc-1', orderId: 'order-1', revision: 3, status: 'open' });
    gatewayPostMock.mockResolvedValueOnce({
      id: 'order-1',
      revision: 4,
      status: 'open',
      currency: 'RSD',
      totalMinor: 30000,
      items: [
        {
          id: 'item-9',
          productId: 'prod-1',
          productName: 'Espresso',
          quantity: 1,
          unitPriceMinor: 25000,
          lineTotalMinor: 30000,
          status: 'pending',
          modifiers: [{ modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, quantity: 1 }],
          note: 'Bez šećera',
        },
      ],
    });

    const ok = await useCartStore.getState().addProduct(product, 1, 'emp-1', {
      modifiers: [{ modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, quantity: 1 }],
      note: 'Bez šećera',
    });

    expect(ok).toBe(true);
    // Full body, not objectContaining: the gateway schema is additionalProperties:false, so
    // any extra field would be rejected there and must fail here too.
    expect(gatewayPostMock).toHaveBeenCalledWith('/orders/order-1/items', {
      id: expect.any(String),
      productId: product.id,
      productName: product.name,
      quantity: 1,
      unitPriceMinor: product.basePriceMinor,
      employeeId: 'emp-1',
      modifiers: [{ modifierId: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, quantity: 1 }],
      note: 'Bez šećera',
    });
    const line = useCartStore.getState().items[0];
    expect(line.modifiers).toEqual([{ name: 'Ovseno', priceDeltaMinor: 5000 }]);
    expect(line.note).toBe('Bez šećera');
  });

  it('omits modifiers and note entirely when none were chosen (payload unchanged for plain items)', async () => {
    useCartStore.setState({ locationId: 'loc-1', orderId: 'order-1', revision: 3, status: 'open' });
    gatewayPostMock.mockResolvedValueOnce({
      id: 'order-1',
      revision: 4,
      status: 'open',
      currency: 'RSD',
      totalMinor: 0,
      items: [],
    });
    await useCartStore.getState().addProduct(product, 1, 'emp-1');
    const body = gatewayPostMock.mock.calls.at(-1)![1];
    expect(body).not.toHaveProperty('modifiers');
    expect(body).not.toHaveProperty('note');
  });

  it('surfaces an error and does not hang when adding an item fails', async () => {
    useCartStore.setState({ locationId: 'loc-1', orderId: 'order-1', revision: 3, status: 'open' });
    gatewayPostMock.mockRejectedValueOnce(new Error('boom'));

    // false lets the item dialog stay open so modifiers and note survive a failed add.
    await expect(useCartStore.getState().addProduct(product, 1, 'emp-1')).resolves.toBe(false);

    const state = useCartStore.getState();
    expect(state.isAddingItem).toBe(false);
    expect(state.error).toBeTruthy();
  });

  it('sends only pending items to the kitchen and refuses to send with nothing pending', async () => {
    useCartStore.setState({
      locationId: 'loc-1',
      orderId: 'order-1',
      revision: 2,
      status: 'open',
      items: [],
    });

    await useCartStore.getState().sendToKitchen('emp-1');
    expect(gatewayPostMock).not.toHaveBeenCalled();
    expect(useCartStore.getState().error).toMatch(/nema/i);

    useCartStore.setState({
      items: [
        {
          id: 'item-1',
          productId: 'prod-1',
          productName: 'Espresso',
          quantity: 1,
          unitPriceMinor: 25000,
          lineTotalMinor: 25000,
          status: 'pending',
          modifiers: [],
          note: null,
        },
      ],
      error: null,
    });
    gatewayPostMock.mockResolvedValueOnce({
      id: 'order-1',
      revision: 3,
      status: 'sent',
      currency: 'RSD',
      totalMinor: 25000,
      items: [
        {
          id: 'item-1',
          productId: 'prod-1',
          productName: 'Espresso',
          quantity: 1,
          unitPriceMinor: 25000,
          lineTotalMinor: 25000,
          status: 'sent',
        },
      ],
    });

    await useCartStore.getState().sendToKitchen('emp-1');

    // Send-to-kitchen also goes through the Site Gateway now (slice 2) — no Idempotency-Key
    // header needed, the gateway's local send-to-kitchen is itself idempotent.
    expect(gatewayPostMock).toHaveBeenCalledWith('/orders/order-1/send-to-kitchen', {
      employeeId: 'emp-1',
    });
    expect(postMock).not.toHaveBeenCalled();
    expect(useCartStore.getState().status).toBe('sent');
  });

  it('reset() clears the order but not the cached location', () => {
    useCartStore.setState({
      locationId: 'loc-1',
      orderId: 'order-1',
      revision: 5,
      status: 'sent',
      items: [
        {
          id: 'item-1',
          productId: 'prod-1',
          productName: 'Espresso',
          quantity: 1,
          unitPriceMinor: 25000,
          lineTotalMinor: 25000,
          status: 'sent',
          modifiers: [],
          note: null,
        },
      ],
      totalMinor: 25000,
    });

    useCartStore.getState().reset();

    const state = useCartStore.getState();
    expect(state.orderId).toBeNull();
    expect(state.revision).toBeNull();
    expect(state.items).toEqual([]);
    expect(state.status).toBe('idle');
    expect(state.locationId).toBe('loc-1');
  });

  // Final review C1: the removal went to cloud-api only, so the gateway -- whose total every
  // payment and the fiscal receipt use -- kept charging for the removed item.
  it('removeItem voids the item on the Site Gateway, never on cloud-api directly', async () => {
    const line = (id: string, lineTotalMinor: number, status = 'pending') => ({
      id,
      productId: 'prod-1',
      productName: id,
      quantity: 1,
      unitPriceMinor: lineTotalMinor,
      lineTotalMinor,
      status,
      modifiers: [],
      note: null,
    });
    useCartStore.setState({
      orderId: 'order-1',
      revision: 3,
      status: 'open',
      items: [line('keep', 4000), line('drop', 6000)],
      totalMinor: 10000,
    });
    gatewayPostMock.mockResolvedValueOnce({
      id: 'order-1',
      revision: 3,
      status: 'open',
      currency: 'RSD',
      totalMinor: 4000,
      items: [line('keep', 4000), line('drop', 6000, 'voided')],
    });

    await useCartStore.getState().removeItem('drop', 'emp-1');

    expect(gatewayPostMock).toHaveBeenCalledWith('/orders/order-1/items/drop/void', {
      employeeId: 'emp-1',
      reason: 'Uklonjeno pre slanja u kuhinju',
    });
    expect(patchMock).not.toHaveBeenCalled();
    const state = useCartStore.getState();
    expect(state.items.map((i) => i.id)).toEqual(['keep']);
    expect(state.totalMinor).toBe(4000);
    expect(state.isAddingItem).toBe(false);
  });

  it('removeItem shows the gateway refusal and keeps the item when the bill is already paid', async () => {
    useCartStore.setState({
      orderId: 'order-1',
      revision: 2,
      status: 'open',
      items: [
        {
          id: 'drop',
          productId: 'prod-1',
          productName: 'drop',
          quantity: 1,
          unitPriceMinor: 6000,
          lineTotalMinor: 6000,
          status: 'pending',
          modifiers: [],
          note: null,
        },
      ],
      totalMinor: 6000,
    });
    gatewayPostMock.mockRejectedValueOnce({
      response: { status: 409, data: { error: 'Račun je plaćen', code: 'ORDER_CLOSED' } },
    });

    await useCartStore.getState().removeItem('drop', 'emp-1');

    const state = useCartStore.getState();
    expect(state.items.map((i) => i.id)).toEqual(['drop']);
    expect(state.error).toBe('Račun je već plaćen — stavka se više ne može ukloniti.');
  });

  // A lost answer is not a refusal: the gateway may have voided the line already. The old text
  // said "Neuspešno" (or showed a 5xx body's own `error` string) as if nothing had happened.
  it.each([
    ['a dropped connection', undefined],
    ['a 500 whose body carries its own error text', { status: 500, data: { error: 'Greška' } }],
    [
      'a 504 from a proxy with an html body',
      { status: 504, data: '<html>Gateway Time-out</html>' },
    ],
  ])('removeItem does not claim failure after %s', async (_name, response) => {
    useCartStore.setState({
      orderId: 'order-1',
      revision: 2,
      status: 'open',
      items: [
        {
          id: 'drop',
          productId: 'prod-1',
          productName: 'drop',
          quantity: 1,
          unitPriceMinor: 6000,
          lineTotalMinor: 6000,
          status: 'pending',
          modifiers: [],
          note: null,
        },
      ],
      totalMinor: 6000,
    });
    gatewayPostMock.mockRejectedValueOnce(response ? { response } : new Error('Network Error'));

    await useCartStore.getState().removeItem('drop', 'emp-1');

    const state = useCartStore.getState();
    expect(state.error).toContain('nije sigurno da je stavka uklonjena');
    expect(state.error).not.toContain('Neuspešno');
    expect(state.error).not.toBe('Greška');
    expect(state.isAddingItem).toBe(false);
  });

  // This screen has no refresh control, so a message that asks for one leaves the cashier staring
  // at a line that may already be voided. The cart re-reads the gateway's copy by itself.
  describe('removeItem re-reads the bill after an uncertain failure', () => {
    const line = (id: string, lineTotalMinor: number, status = 'pending') => ({
      id,
      productId: 'prod-1',
      productName: id,
      quantity: 1,
      unitPriceMinor: lineTotalMinor,
      lineTotalMinor,
      status,
      modifiers: [],
      note: null,
    });
    const seedCart = () =>
      useCartStore.setState({
        orderId: 'order-1',
        revision: 3,
        status: 'open',
        items: [line('keep', 4000), line('drop', 6000)],
        totalMinor: 10000,
      });
    // The gateway booked the void; only its answer was lost.
    const booked = {
      id: 'order-1',
      revision: 4,
      status: 'open',
      currency: 'RSD',
      totalMinor: 4000,
      items: [line('keep', 4000), line('drop', 6000, 'voided')],
    };

    it.each([
      ['a 504', { response: { status: 504, data: '<html>Gateway Time-out</html>' } }],
      ['a dropped connection', new Error('Network Error')],
    ])('after %s the cart shows what the gateway holds', async (_name, failure) => {
      seedCart();
      gatewayPostMock.mockRejectedValueOnce(failure);
      gatewayGetMock.mockResolvedValueOnce(booked);

      await useCartStore.getState().removeItem('drop', 'emp-1');

      expect(gatewayGetMock).toHaveBeenCalledWith('/orders/order-1/local');
      const state = useCartStore.getState();
      expect(state.items.map((i) => i.id)).toEqual(['keep']);
      expect(state.totalMinor).toBe(4000);
      expect(state.revision).toBe(4);
      expect(state.error).toContain('Račun je ponovo učitan');
      expect(state.isAddingItem).toBe(false);
    });

    it('does not say it re-read the bill when the re-read failed too', async () => {
      seedCart();
      gatewayPostMock.mockRejectedValueOnce({ response: { status: 504, data: '' } });
      gatewayGetMock.mockRejectedValueOnce(new Error('Network Error'));

      await useCartStore.getState().removeItem('drop', 'emp-1');

      const state = useCartStore.getState();
      expect(state.error).toContain('nije sigurno da je stavka uklonjena');
      expect(state.error).not.toContain('ponovo učitan');
      expect(state.items.map((i) => i.id)).toEqual(['keep', 'drop']); // nothing was invented
    });

    it('keeps the cart when the re-read answer has no line list', async () => {
      seedCart();
      gatewayPostMock.mockRejectedValueOnce({ response: { status: 504, data: '' } });
      // The shape the gateway used to return: a raw row, no items.
      gatewayGetMock.mockResolvedValueOnce({ order: { id: 'order-1' }, synced: false });

      await useCartStore.getState().removeItem('drop', 'emp-1');

      const state = useCartStore.getState();
      expect(state.error).not.toContain('ponovo učitan');
      expect(state.items.map((i) => i.id)).toEqual(['keep', 'drop']);
    });

    it('re-reads for a line that is already gone, instead of telling the cashier to refresh', async () => {
      seedCart();
      gatewayPostMock.mockRejectedValueOnce({
        response: { status: 404, data: { error: 'x', code: 'ITEM_NOT_FOUND' } },
      });
      gatewayGetMock.mockResolvedValueOnce(booked);

      await useCartStore.getState().removeItem('drop', 'emp-1');

      expect(useCartStore.getState().items.map((i) => i.id)).toEqual(['keep']);
      expect(useCartStore.getState().error).toBe('Stavka nije pronađena; račun je ponovo učitan.');
    });

    it('does not re-read for a plain refusal: the bill did not change', async () => {
      seedCart();
      gatewayPostMock.mockRejectedValueOnce({
        response: { status: 409, data: { error: 'x', code: 'ORDER_CLOSED' } },
      });

      await useCartStore.getState().removeItem('drop', 'emp-1');

      expect(gatewayGetMock).not.toHaveBeenCalled();
      expect(useCartStore.getState().error).toBe(
        'Račun je već plaćen — stavka se više ne može ukloniti.'
      );
    });
  });
});
