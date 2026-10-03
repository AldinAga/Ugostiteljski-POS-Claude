import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Product } from './catalog';

/**
 * Re-opening an occupied table (useCartStore.resumeTableOrder). The till is offline-first:
 *  1. the gateway is asked first -- a bill opened on this gateway reopens with the WAN down;
 *  2. only when the gateway has none is the cloud asked (GET /orders by table); a cloud-only bill
 *     (QR guest order) is ADOPTED by the gateway, which reads it from the cloud itself -- the till
 *     sends the order id and the table, never items or payments, and never calls GET /payments
 *     (waiters lack payments.view);
 *  3. while the bill is unknown the cart never opens a second order for the table.
 */

const cloudGet = vi.fn();
const gatewayGet = vi.fn();
const gatewayPost = vi.fn();

vi.mock('@/api/client', () => ({
  apiClient: { get: (...a: unknown[]) => cloudGet(...a), post: vi.fn(), patch: vi.fn() },
}));
vi.mock('@/api/gatewayClient', () => ({
  gatewayClient: {
    get: (...a: unknown[]) => gatewayGet(...a),
    post: (...a: unknown[]) => gatewayPost(...a),
  },
}));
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

const ITEM = {
  id: 'item-a',
  productId: 'prod-1',
  productName: 'Espresso',
  quantity: 2,
  unitPriceMinor: 25000,
  lineTotalMinor: 50000,
  status: 'sent',
  modifiers: [],
  note: null,
};

/** The gateway's OrderResponse for a bill it holds. */
const LOCAL_ORDER = {
  id: 'order-local',
  revision: 2,
  status: 'sent',
  currency: 'RSD',
  totalMinor: 50000,
  items: [ITEM],
};

/** What the gateway answers after adopting the QR bill (built from ITS cloud read). */
const ADOPTED = {
  id: 'order-qr',
  revision: 2,
  status: 'open',
  currency: 'RSD',
  totalMinor: 80000,
  items: [{ ...ITEM, id: 'qr-item-1', productName: 'Pljeskavica', lineTotalMinor: 80000 }],
};

const QR_OFFLINE = 'Račun je otvoren preko QR menija — potrebna je veza sa serverom.';

function gatewayError(status: number, data: Record<string, unknown>) {
  return Object.assign(new Error(String(status)), { response: { status, data } });
}

function cloudOnline(
  list = [
    { id: 'order-paid', status: 'paid' },
    { id: 'order-qr', status: 'open' },
  ]
) {
  cloudGet.mockImplementation(async (url: string) => {
    if (url === '/locations') return [{ id: 'loc-1' }];
    if (url === '/orders') return list;
    throw new Error(`unexpected GET ${url}`);
  });
}

function cloudOffline() {
  cloudGet.mockImplementation(async (url: string) => {
    if (url === '/locations') return [{ id: 'loc-1' }];
    throw Object.assign(new Error('Network Error'), { isAxiosError: true });
  });
}

function gatewayHas(order: unknown) {
  gatewayGet.mockImplementation(async (url: string) => {
    if (url === '/orders/open') return { order };
    throw new Error(`unexpected gateway GET ${url}`);
  });
}

function postedUrls() {
  return gatewayPost.mock.calls.map((c) => c[0]);
}

beforeEach(() => {
  cloudGet.mockReset();
  gatewayGet.mockReset();
  gatewayPost.mockReset();
  useCartStore.getState().reset();
  useCartStore.setState({ locationId: null });
  useCartStore.getState().selectTable('table-5', 'Sto 5');
});

describe('useCartStore.resumeTableOrder', () => {
  it("reopens the gateway's bill without the cloud (WAN down)", async () => {
    gatewayHas(LOCAL_ORDER);
    cloudOffline();

    await useCartStore.getState().resumeTableOrder();

    expect(gatewayGet).toHaveBeenCalledWith('/orders/open', { params: { tableId: 'table-5' } });
    // The best-effort check for other QR bills failed offline; it changes nothing.
    const state = useCartStore.getState();
    expect(state.billChoices).toEqual([]);
    expect(state.orderId).toBe('order-local');
    expect(state.items.map((i) => i.id)).toEqual(['item-a']);
    expect(state.error).toBeNull();
  });

  it('has the gateway adopt a cloud-only (QR) bill, sending only the order and the table', async () => {
    gatewayHas(null);
    cloudOnline();
    gatewayPost.mockImplementation(async (url: string) => {
      if (url === '/orders/order-qr/adopt') return ADOPTED;
      if (url === '/orders/order-qr/items') return { ...ADOPTED, revision: 3 };
      throw new Error(`unexpected POST ${url}`);
    });

    await useCartStore.getState().resumeTableOrder();

    expect(gatewayPost.mock.calls[0]).toEqual(['/orders/order-qr/adopt', { tableId: 'table-5' }]);
    // Only the table's order list is read from the cloud: no order detail, no payments.
    expect(cloudGet.mock.calls.map((c) => c[0]).sort()).toEqual(['/locations', '/orders']);
    expect(useCartStore.getState().orderId).toBe('order-qr');

    await useCartStore.getState().addProduct(product, 1, 'emp-1');
    // Never a second order for the table; the guest's items are not re-added.
    expect(postedUrls()).toEqual(['/orders/order-qr/adopt', '/orders/order-qr/items']);
  });

  it('says why when the bill is cloud-only and the cloud is unreachable, and opens no second bill', async () => {
    gatewayHas(null);
    cloudOffline();

    await useCartStore.getState().resumeTableOrder();
    expect(useCartStore.getState().error).toBe(QR_OFFLINE);

    expect(await useCartStore.getState().addProduct(product, 1, 'emp-1')).toBe(false);
    expect(gatewayPost).not.toHaveBeenCalled();
    expect(useCartStore.getState().error).toBe(QR_OFFLINE);

    // Back online: the next add finds the bill, adopts it and bills it.
    cloudOnline();
    gatewayPost.mockImplementation(async (url: string) =>
      url.endsWith('/adopt') ? ADOPTED : { ...ADOPTED, revision: 3 }
    );
    expect(await useCartStore.getState().addProduct(product, 1, 'emp-1')).toBe(true);
    expect(postedUrls()).toEqual(['/orders/order-qr/adopt', '/orders/order-qr/items']);
  });

  it("shows the gateway's own reason when the cloud cannot be reached from the gateway", async () => {
    gatewayHas(null);
    cloudOnline();
    gatewayPost.mockRejectedValue(
      gatewayError(503, { error: 'whatever the gateway says', code: 'CLOUD_UNREACHABLE' })
    );
    await useCartStore.getState().resumeTableOrder();
    expect(useCartStore.getState().error).toBe(QR_OFFLINE);
    expect(useCartStore.getState().orderId).toBeNull();
  });

  it('shows the refusal when another till already took the bill, and opens nothing', async () => {
    gatewayHas(null);
    cloudOnline();
    gatewayPost.mockRejectedValue(
      gatewayError(409, {
        error: 'Narudžbu je već preuzela druga kasa',
        code: 'ORDER_ADOPTED_ELSEWHERE',
      })
    );
    await useCartStore.getState().resumeTableOrder();
    expect(useCartStore.getState().error).toBe('Narudžbu je već preuzela druga kasa');
    expect(await useCartStore.getState().addProduct(product, 1, 'emp-1')).toBe(false);
    expect(postedUrls().every((u) => u.endsWith('/adopt'))).toBe(true);
  });

  it('treats a bill already paid at this till as no open bill (its payment is still syncing)', async () => {
    gatewayHas(null);
    cloudOnline();
    gatewayPost.mockImplementation(async (url: string) => {
      if (url.endsWith('/adopt')) {
        throw gatewayError(409, {
          error: 'Račun je već naplaćen na kasi',
          code: 'ORDER_CLOSED_LOCALLY',
        });
      }
      if (url === '/orders') {
        return {
          id: 'order-new',
          revision: 1,
          status: 'open',
          currency: 'RSD',
          totalMinor: 0,
          items: [],
        };
      }
      return {
        id: 'order-new',
        revision: 2,
        status: 'open',
        currency: 'RSD',
        totalMinor: 25000,
        items: [],
      };
    });

    await useCartStore.getState().resumeTableOrder();
    expect(useCartStore.getState()).toMatchObject({ orderId: null, error: null });

    expect(await useCartStore.getState().addProduct(product, 1, 'emp-1')).toBe(true);
    expect(postedUrls()).toEqual(['/orders/order-qr/adopt', '/orders', '/orders/order-new/items']);
  });

  it('leaves the cart empty when neither the gateway nor the cloud has an open bill', async () => {
    gatewayHas(null);
    cloudOnline([{ id: 'order-paid', status: 'paid' }]);
    gatewayPost
      .mockResolvedValueOnce({
        id: 'order-new',
        revision: 1,
        status: 'open',
        currency: 'RSD',
        totalMinor: 0,
        items: [],
      })
      .mockResolvedValueOnce({
        id: 'order-new',
        revision: 2,
        status: 'open',
        currency: 'RSD',
        totalMinor: 25000,
        items: [],
      });

    await useCartStore.getState().resumeTableOrder();
    expect(useCartStore.getState().orderId).toBeNull();
    expect(useCartStore.getState().error).toBeNull();

    await useCartStore.getState().addProduct(product, 1, 'emp-1');
    expect(postedUrls()).toEqual(['/orders', '/orders/order-new/items']);
  });

  it('makes a product tapped while the lookup is in flight wait for it', async () => {
    let release: (value: unknown) => void = () => undefined;
    gatewayGet.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    gatewayPost.mockResolvedValue({ ...LOCAL_ORDER, revision: 3 });

    const resumed = useCartStore.getState().resumeTableOrder();
    const added = useCartStore.getState().addProduct(product, 1, 'emp-1');
    await new Promise((r) => setTimeout(r, 0));
    release({ order: LOCAL_ORDER });
    await resumed;
    await added;

    expect(postedUrls()).toEqual(['/orders/order-local/items']);
  });

  it('drops a lookup that lands after the cashier switched tables', async () => {
    let release: (value: unknown) => void = () => undefined;
    gatewayGet.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    const resumed = useCartStore.getState().resumeTableOrder();
    await new Promise((r) => setTimeout(r, 0));

    useCartStore.getState().selectTable('table-8', 'Sto 8');
    release({ order: LOCAL_ORDER });
    await resumed;

    const state = useCartStore.getState();
    expect(state.tableId).toBe('table-8');
    expect(state.orderId).toBeNull();
    expect(state.items).toEqual([]);
  });

  it('with several open cloud bills, guesses none: offers them, opens nothing, adopts the one picked (N2)', async () => {
    gatewayHas(null);
    cloudOnline([
      { id: 'qr-new', status: 'sent', orderNumber: 14, totalMinor: 30000, adoptedByDeviceId: null },
      { id: 'qr-old', status: 'sent', orderNumber: 12, totalMinor: 80000, adoptedByDeviceId: null },
    ] as never);
    gatewayPost.mockImplementation(async (url: string) =>
      url === '/orders/qr-old/adopt'
        ? { ...ADOPTED, id: 'qr-old' }
        : { ...ADOPTED, id: 'qr-old', revision: 3 }
    );

    await useCartStore.getState().resumeTableOrder();

    let state = useCartStore.getState();
    expect(gatewayPost).not.toHaveBeenCalled();
    expect(state.billChoices.map((b) => [b.id, b.label, b.totalMinor])).toEqual([
      ['qr-new', 'QR račun', 30000],
      ['qr-old', 'QR račun', 80000],
    ]);
    expect(state.error).toBe('Za ovaj sto postoji 2 otvorenih računa — izaberite koji preuzimate.');
    // No product can open a third bill meanwhile.
    expect(await useCartStore.getState().addProduct(product, 1, 'emp-1')).toBe(false);
    expect(gatewayPost).not.toHaveBeenCalled();

    await useCartStore.getState().chooseBill('qr-old');

    state = useCartStore.getState();
    expect(gatewayPost.mock.calls[0]).toEqual(['/orders/qr-old/adopt', { tableId: 'table-5' }]);
    expect(state.orderId).toBe('qr-old');
    // The other bill stays offered; the picked one is now a bill the gateway holds.
    expect(state.billChoices.map((b) => [b.id, !!b.order])).toEqual([
      ['qr-new', false],
      ['qr-old', true],
    ]);
    expect(await useCartStore.getState().addProduct(product, 1, 'emp-1')).toBe(true);
    expect(postedUrls()).toEqual(['/orders/qr-old/adopt', '/orders/qr-old/items']);
  });

  it("lists every bill of the table: the waiter's, an adopted QR bill, and an untaken cloud one (R2)", async () => {
    const qrLocal = { ...ADOPTED, id: 'qr-local', totalMinor: 80000, adopted: true };
    gatewayGet.mockImplementation(async (url: string) => {
      if (url === '/orders/open')
        return { order: LOCAL_ORDER, orders: [{ ...LOCAL_ORDER, adopted: false }, qrLocal] };
      throw new Error(`unexpected gateway GET ${url}`);
    });
    cloudOnline([
      { id: 'order-local', status: 'sent', adoptedByDeviceId: 'gw-1' },
      { id: 'qr-local', status: 'sent', adoptedByDeviceId: 'gw-1' },
      {
        id: 'qr-extra',
        status: 'sent',
        orderNumber: 9,
        totalMinor: 25000,
        adoptedByDeviceId: null,
      },
    ] as never);

    await useCartStore.getState().resumeTableOrder();

    let state = useCartStore.getState();
    // The oldest (the waiter's) bill is open; nothing is hidden.
    expect(state.orderId).toBe('order-local');
    expect(state.billChoices.map((b) => [b.id, b.label])).toEqual([
      ['order-local', 'Račun konobara'],
      ['qr-local', 'QR račun'],
      ['qr-extra', 'QR račun'],
    ]);

    // Switching to the adopted QR bill needs no network; the waiter's bill stays one tap away.
    await useCartStore.getState().chooseBill('qr-local');
    state = useCartStore.getState();
    expect(state.orderId).toBe('qr-local');
    expect(gatewayPost).not.toHaveBeenCalled();
    expect(state.billChoices.map((b) => b.id)).toContain('order-local');

    await useCartStore.getState().chooseBill('order-local');
    expect(useCartStore.getState().orderId).toBe('order-local');
  });

  it('offers a cloud bill already claimed by this gateway but missing locally (lost claim response) and re-adopts it', async () => {
    gatewayHas(null);
    cloudOnline([{ id: 'order-qr', status: 'sent', adoptedByDeviceId: 'gw-1' }] as never);
    gatewayPost.mockResolvedValue(ADOPTED);

    await useCartStore.getState().resumeTableOrder();

    expect(gatewayPost.mock.calls[0]).toEqual(['/orders/order-qr/adopt', { tableId: 'table-5' }]);
    expect(useCartStore.getState().orderId).toBe('order-qr');
  });

  it('does not adopt for a table the cashier already left (M9)', async () => {
    gatewayHas(null);
    let releaseList: (value: unknown) => void = () => undefined;
    cloudGet.mockImplementation(async (url: string) => {
      if (url === '/locations') return [{ id: 'loc-1' }];
      if (url === '/orders')
        return new Promise((resolve) => {
          releaseList = resolve;
        });
      throw new Error(`unexpected GET ${url}`);
    });
    const resumed = useCartStore.getState().resumeTableOrder();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));

    useCartStore.getState().selectTable('table-8', 'Sto 8');
    releaseList([{ id: 'order-qr', status: 'open' }]);
    await resumed;

    expect(gatewayPost).not.toHaveBeenCalled();
  });
});
