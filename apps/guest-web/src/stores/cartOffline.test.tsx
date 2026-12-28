import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const post = vi.fn();
vi.mock('@/api/client', () => ({ apiClient: { post: (...a: unknown[]) => post(...a) } }));

const { useCartStore } = await import('./cart');
const { useSessionStore } = await import('./session');
const { useNetworkStore } = await import('./network');
const { OfflineBar } = await import('@/components/OfflineBar');
const { MESSAGES, LANGS, setLang } = await import('@/i18n');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const session = (tableId: string) =>
  ({
    accessToken: 't' + tableId,
    tenantId: 'ten',
    locationId: 'loc',
    tableId,
    employeeId: 'emp',
  }) as never;
const product = { id: 'p1', name: 'Pivo', basePriceMinor: 300 } as never;
const keyOf = (c: unknown[]) =>
  (c[2] as { headers: Record<string, string> }).headers['Idempotency-Key'];
const timeout = () => Object.assign(new Error('timeout'), { code: 'ECONNABORTED' });

beforeEach(() => {
  post.mockReset();
  sessionStorage.clear();
  setLang('sr');
  // Clears the module-level attempt too: one test's unconfirmed send must not leak into the next.
  useCartStore.getState().reset();
  useSessionStore.setState({ session: session('A') });
  useCartStore.setState({ items: [], isSubmitting: false, error: null, lastOrderId: null });
  useCartStore.getState().addProduct(product);
});

describe('cart persistence', () => {
  it('survives a reload for the same table and not for another', async () => {
    expect(JSON.parse(sessionStorage.getItem('guest-cart')!).items).toHaveLength(1);
    vi.resetModules();
    const fresh = await import('./cart');
    expect(fresh.useCartStore.getState().items).toHaveLength(1);
    useSessionStore.setState({ session: session('B') });
    expect(useCartStore.getState().items).toHaveLength(0);
  });
});

describe('retry with idempotency keys', () => {
  it('reuses the same keys on retry, adds each line once, and uses new keys after success', async () => {
    post
      .mockResolvedValueOnce({ id: 'o1' }) // create
      .mockResolvedValueOnce({}) // item
      .mockRejectedValueOnce(timeout()); // send times out
    await useCartStore.getState().submitOrder();
    expect(useCartStore.getState().error).toBe(MESSAGES.sr['order.retry.network']);
    expect(useCartStore.getState().items).toHaveLength(1);

    post.mockResolvedValue({ id: 'o1' });
    await useCartStore.getState().submitOrder();
    const creates = post.mock.calls.filter((c) => c[0] === '/orders');
    const sends = post.mock.calls.filter((c) => String(c[0]).endsWith('/send-to-kitchen'));
    expect(post.mock.calls.filter((c) => String(c[0]).endsWith('/items'))).toHaveLength(1);
    expect(sends).toHaveLength(2);
    expect(keyOf(sends[0])).toBe(keyOf(sends[1]));
    expect(creates.map(keyOf)).toHaveLength(1);
    expect(useCartStore.getState().items).toHaveLength(0);

    post.mockClear();
    useCartStore.getState().addProduct(product);
    await useCartStore.getState().submitOrder();
    expect(keyOf(post.mock.calls.find((c) => c[0] === '/orders')!)).not.toBe(keyOf(creates[0]));
  });

  it('retries a timed-out create with the same key', async () => {
    post.mockRejectedValueOnce(timeout());
    await useCartStore.getState().submitOrder();
    post.mockResolvedValue({ id: 'o1' });
    await useCartStore.getState().submitOrder();
    const creates = post.mock.calls.filter((c) => c[0] === '/orders');
    expect(creates).toHaveLength(2);
    expect(keyOf(creates[0])).toBe(keyOf(creates[1]));
  });

  it('uses a new key when the cart changed between attempts', async () => {
    post.mockRejectedValueOnce(timeout());
    await useCartStore.getState().submitOrder();
    useCartStore.getState().addProduct(product);
    post.mockResolvedValue({ id: 'o2' });
    await useCartStore.getState().submitOrder();
    const creates = post.mock.calls.filter((c) => c[0] === '/orders');
    expect(keyOf(creates[0])).not.toBe(keyOf(creates[1]));
  });

  it('against a server that dedupes by Idempotency-Key, a lost create response and a retry make one order', async () => {
    // Fake server: the create is applied, then the response is lost. A request with no key can
    // never be recognised as a retry, so it creates a second order -- the header is what matters.
    const serverOrders = new Map<string, string>();
    let created = 0;
    let loseNextCreateResponse = true;
    post.mockImplementation(
      async (url: string, _body: unknown, cfg?: { headers?: Record<string, string> }) => {
        if (url === '/orders') {
          const key = cfg?.headers?.['Idempotency-Key'];
          let id = key ? serverOrders.get(key) : undefined;
          if (!id) {
            id = `o${++created}`;
            if (key) serverOrders.set(key, id);
          }
          if (loseNextCreateResponse) {
            loseNextCreateResponse = false;
            throw timeout();
          }
          return { id };
        }
        return {};
      }
    );
    await useCartStore.getState().submitOrder();
    await useCartStore.getState().submitOrder();
    expect(created).toBe(1);
  });

  it('a reload after a lost send response still retries with the same keys and the same order', async () => {
    // The send is applied on the server but its response is lost; the guest reloads the page.
    // The cart survives in sessionStorage, so the attempt has to survive with it -- otherwise
    // the next tap gets new keys and the server opens a second order.
    post
      .mockResolvedValueOnce({ id: 'o1' }) // create
      .mockResolvedValueOnce({}) // item
      .mockRejectedValueOnce(timeout()); // send: outcome unknown
    await useCartStore.getState().submitOrder();
    const createKey = keyOf(post.mock.calls[0]);
    const sendKey = keyOf(post.mock.calls[2]);

    vi.resetModules(); // the reload: module state is gone, sessionStorage stays
    post.mockReset();
    post.mockResolvedValue({});
    const fresh = await import('./cart');
    await fresh.useCartStore.getState().submitOrder();

    expect(post.mock.calls.filter((c) => c[0] === '/orders')).toHaveLength(0); // no second order
    expect(post.mock.calls.filter((c) => String(c[0]).endsWith('/items'))).toHaveLength(0);
    const send = post.mock.calls.find((c) => String(c[0]).endsWith('/send-to-kitchen'))!;
    expect(send[0]).toBe('/orders/o1/send-to-kitchen');
    expect(keyOf(send)).toBe(sendKey);
    expect(createKey).toBeTruthy();
    expect(fresh.useCartStore.getState().lastOrderId).toBe('o1');
  });

  it('a reload does not carry an attempt over to a changed cart', async () => {
    post
      .mockResolvedValueOnce({ id: 'o1' })
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(timeout());
    await useCartStore.getState().submitOrder();

    vi.resetModules();
    post.mockReset();
    post.mockResolvedValue({ id: 'o2' });
    const fresh = await import('./cart');
    fresh.useCartStore.getState().addProduct(product); // quantity changes -> new signature
    await fresh.useCartStore.getState().submitOrder();
    // The first send may have gone through, so the earlier order is finished FIRST (same order id,
    // its own key) and only then is the extra quantity sent as ONE new order: nothing is cooked twice.
    expect(post.mock.calls[0][0]).toBe('/orders/o1/send-to-kitchen');
    expect(post.mock.calls.filter((c) => c[0] === '/orders')).toHaveLength(1);
    expect(post.mock.calls.findIndex((c) => c[0] === '/orders')).toBeGreaterThan(0);
  });

  it('an attempt saved for table A is never resumed at table B, even with a byte-identical cart', async () => {
    post
      .mockResolvedValueOnce({ id: 'o1' })
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(timeout());
    await useCartStore.getState().submitOrder();
    const createKeyA = keyOf(post.mock.calls[0]);
    expect(sessionStorage.getItem('guest-order-attempt')).not.toBeNull();

    // Hand the very same cart (same line ids, so the same signature) to table B. Only the
    // attempt's own table check can now tell the two apart; a different signature would
    // discard it first and prove nothing about that check.
    const cart = JSON.parse(sessionStorage.getItem('guest-cart')!);
    sessionStorage.setItem('guest-cart', JSON.stringify({ ...cart, source: 'ten:B' }));
    vi.resetModules();
    post.mockReset();
    post.mockResolvedValue({ id: 'o2' });
    useSessionStore.setState({ session: session('B') });
    const fresh = await import('./cart');
    expect(fresh.useCartStore.getState().items).toHaveLength(1); // B really got the cart
    await fresh.useCartStore.getState().submitOrder();

    const create = post.mock.calls.find((c) => c[0] === '/orders')!;
    expect(create).toBeDefined(); // a new order, not table A's o1
    expect(keyOf(create)).not.toBe(createKeyA);
    expect(post.mock.calls.some((c) => String(c[0]).includes('/orders/o1/'))).toBe(false);
  });

  it('a lost add-item response is retried with the same item id, so the server keeps one line', async () => {
    // Fake server: add-item is deduped by the client item id (OrderService.addItem). The first
    // response is lost after the server applied it; the guest then reloads and taps again.
    const lines = new Map<string, number>();
    let lose = true;
    post.mockImplementation(async (url: string, body: { id?: string; quantity?: number }) => {
      if (url === '/orders') return { id: 'o1' };
      if (url.endsWith('/items')) {
        const id = body.id ?? `anon-${lines.size}`; // no id: the server cannot tell a retry
        if (!lines.has(id)) lines.set(id, body.quantity ?? 0);
        if (lose) {
          lose = false;
          throw timeout();
        }
      }
      return {};
    });
    await useCartStore.getState().submitOrder();
    vi.resetModules();
    const fresh = await import('./cart');
    await fresh.useCartStore.getState().submitOrder();
    expect(lines.size).toBe(1);
    expect(fresh.useCartStore.getState().lastOrderId).toBe('o1');
  });

  it('gives every cart line its own item id, kept across retries', async () => {
    useCartStore.getState().addProduct({ id: 'p2', name: 'Kafa', basePriceMinor: 200 } as never);
    post
      .mockResolvedValueOnce({ id: 'o1' })
      .mockResolvedValueOnce({}) // item 1
      .mockRejectedValueOnce(timeout()); // item 2 lost
    await useCartStore.getState().submitOrder();
    post.mockResolvedValue({});
    await useCartStore.getState().submitOrder();
    const ids = post.mock.calls.filter((c) => String(c[0]).endsWith('/items')).map((c) => c[1].id);
    expect(ids).toHaveLength(3); // item 1 once, item 2 twice (the retry)
    expect(ids[1]).toBe(ids[2]);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids.every((i: unknown) => /^[0-9a-f-]{36}$/.test(String(i)))).toBe(true);
  });

  it.each([false, true])(
    'a 409 on the order (e.g. bill already paid) drops the saved attempt (reload: %s), so the next tap opens a fresh order',
    async (reload) => {
      const conflict = Object.assign(new Error('409'), {
        response: { status: 409, data: { message: 'Račun je plaćen' } },
      });
      post
        .mockResolvedValueOnce({ id: 'o1' }) // create
        .mockResolvedValueOnce({}) // item
        .mockRejectedValueOnce(conflict); // send: the order is dead
      await useCartStore.getState().submitOrder();
      expect(useCartStore.getState().items).toHaveLength(1); // the cart is kept
      expect(sessionStorage.getItem('guest-order-attempt')).toBeNull();
      const createKeyBefore = keyOf(post.mock.calls[0]);

      let store = useCartStore;
      if (reload) {
        vi.resetModules();
        store = (await import('./cart')).useCartStore;
      }
      post.mockReset();
      post.mockResolvedValue({ id: 'o2' });
      await store.getState().submitOrder();

      const create = post.mock.calls.find((c) => c[0] === '/orders')!;
      expect(create).toBeDefined(); // not o1 again
      expect(keyOf(create)).not.toBe(createKeyBefore);
      expect(post.mock.calls.some((c) => String(c[0]).includes('/orders/o1/'))).toBe(false);
      expect(store.getState().lastOrderId).toBe('o2');
    }
  );

  it('a 5xx keeps the attempt, only a 409 drops it', async () => {
    const boom = Object.assign(new Error('500'), { response: { status: 500, data: {} } });
    post.mockResolvedValueOnce({ id: 'o1' }).mockResolvedValueOnce({}).mockRejectedValueOnce(boom);
    await useCartStore.getState().submitOrder();
    expect(sessionStorage.getItem('guest-order-attempt')).not.toBeNull();
  });

  // cloud-api's ErrorFilter answers an unhandled failure with Nest's English default; the guest
  // must get our own sentence, in their language, with the promise that a retry is safe.
  it.each(LANGS)(
    'a 5xx shows our own retry sentence in %s, never the server text',
    async (lang) => {
      setLang(lang);
      const boom = Object.assign(new Error('500'), {
        response: { status: 500, data: { statusCode: 500, message: 'Internal server error' } },
      });
      post.mockRejectedValueOnce(boom);
      await useCartStore.getState().submitOrder();
      const s = useCartStore.getState();
      expect(s.error).toBe(MESSAGES[lang]['order.retry.server']);
      expect(s.errorKey).toBe('order.retry.server');
      expect(s.error).not.toMatch(/internal server error/i);
      expect(s.lastOrderId).toBeNull();
      expect(s.items.length).toBe(1);
    }
  );

  it("a 4xx still shows the server's own Serbian sentence in sr only", async () => {
    const refuse = Object.assign(new Error('400'), {
      response: { status: 400, data: { message: 'Porudžbinu sada vodi konobar.' } },
    });
    post.mockRejectedValueOnce(refuse);
    await useCartStore.getState().submitOrder();
    expect(useCartStore.getState().error).toBe('Porudžbinu sada vodi konobar.');
  });

  it('retrying after a 5xx on send replays the same keys and creates one order', async () => {
    const boom = Object.assign(new Error('503'), { response: { status: 503, data: {} } });
    post.mockResolvedValueOnce({ id: 'o1' }).mockResolvedValueOnce({}).mockRejectedValueOnce(boom);
    await useCartStore.getState().submitOrder();
    post.mockResolvedValue({});
    await useCartStore.getState().submitOrder();
    const creates = post.mock.calls.filter((c) => c[0] === '/orders');
    expect(creates).toHaveLength(1);
    const sends = post.mock.calls.filter((c) => String(c[0]).endsWith('/send-to-kitchen'));
    expect(sends).toHaveLength(2);
    expect(keyOf(sends[0])).toBe(keyOf(sends[1]));
    expect(useCartStore.getState().lastOrderId).toBe('o1');
  });

  // saveLastOrder after a successful send is keyed by table: a re-scan (new token, same table)
  // keeps the order, another table does not. Keyed by accessToken this fails.
  it('remembers the sent order for the table, not for the token', async () => {
    post.mockResolvedValueOnce({ id: 'o7' }).mockResolvedValue({});
    await useCartStore.getState().submitOrder();
    expect(useCartStore.getState().lastOrderId).toBe('o7');
    expect(JSON.parse(sessionStorage.getItem('guest-last-order')!)).toMatchObject({
      orderId: 'o7',
      source: 'ten:A',
    });
    const rescan = { ...(session('A') as object), accessToken: 'brand-new-token' } as never;
    useSessionStore.setState({ session: rescan });
    expect(useCartStore.getState().lastOrderId).toBe('o7');
    useSessionStore.setState({ session: session('B') });
    expect(useCartStore.getState().lastOrderId).toBeNull();
  });

  it('a double tap sends one request chain', async () => {
    post.mockResolvedValue({ id: 'o1' });
    const first = useCartStore.getState().submitOrder();
    const second = useCartStore.getState().submitOrder();
    await Promise.all([first, second]);
    expect(post.mock.calls.filter((c) => c[0] === '/orders')).toHaveLength(1);
  });
});

describe('offline bar and messages', () => {
  it('is role=status, not alert, and only shown offline', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    useNetworkStore.setState({ online: true });
    await act(async () => root.render(<OfflineBar />));
    expect(host.querySelector('[role]')).toBeNull();
    await act(async () => useNetworkStore.setState({ online: false }));
    const bar = host.querySelector('.banner--offline')!;
    expect(bar.getAttribute('role')).toBe('status');
    expect(host.querySelector('[role=alert]')).toBeNull();
    expect(bar.textContent).toBe(MESSAGES.sr['offline.banner']);
    act(() => root.unmount());
  });

  it.each(['offline.banner', 'order.retry.network'] as const)('%s exists in sr/en/de', (key) => {
    const texts = LANGS.map((l) => MESSAGES[l][key]);
    texts.forEach((x) => expect(x.trim()).not.toBe(''));
    expect(new Set(texts).size).toBe(3);
  });
});
