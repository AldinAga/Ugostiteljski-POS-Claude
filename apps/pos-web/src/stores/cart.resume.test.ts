import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Product } from './catalog';

/**
 * Re-opening an occupied table (useCartStore.resumeTableOrder). The till is offline-first:
 *  1. the gateway is asked first -- a bill opened on this gateway reopens with the WAN down;
 *  2. only when the gateway has none is the cloud asked; a cloud-only bill (QR guest order) is
 *     ADOPTED by the gateway before the till touches it, so add / pay / void go through the
 *     gateway as for any other bill;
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

/** cloud-api GET /orders/:id for a QR guest bill (raw row + items, extra columns included). */
const CLOUD_ORDER = {
  id: 'order-qr',
  revision: 3,
  status: 'open',
  currency: 'RSD',
  totalMinor: 80000,
  paidMinor: 20000,
  tableId: 'table-5',
  areaId: 'area-1',
  businessDate: '2026-10-01',
  tenantId: 'tenant-1',
  items: [
    {
      id: 'qr-item-1',
      orderId: 'order-qr',
      productId: 'prod-2',
      productName: 'Pljeskavica',
      quantity: 1,
      unitPriceMinor: 80000,
      lineTotalMinor: 80000,
      status: 'pending',
      modifiers: [
        {
          id: 'oim-1',
          orderItemId: 'qr-item-1',
          modifierId: 'mod-1',
          name: 'Kajmak',
          priceDeltaMinor: 0,
        },
      ],
      note: 'Bez luka',
      displayOrder: 0,
    },
  ],
};

const ADOPTED = {
  id: 'order-qr',
  revision: 2,
  status: 'open',
  currency: 'RSD',
  totalMinor: 80000,
  items: [{ ...CLOUD_ORDER.items[0], modifiers: [{ name: 'Kajmak', priceDeltaMinor: 0 }] }],
};

const QR_OFFLINE = 'Račun je otvoren preko QR menija — potrebna je veza sa serverom.';

function cloudOnline() {
  cloudGet.mockImplementation(async (url: string) => {
    if (url === '/locations') return [{ id: 'loc-1' }];
    if (url === '/orders')
      return [
        { id: 'order-paid', status: 'paid' },
        { id: CLOUD_ORDER.id, status: 'open' },
      ];
    if (url === `/orders/${CLOUD_ORDER.id}`) return CLOUD_ORDER;
    if (url === '/payments')
      return {
        items: [
          {
            id: 'cloud-pay-1',
            orderId: CLOUD_ORDER.id,
            methodType: 'card',
            status: 'captured',
            amountMinor: 20000,
            tipMinor: 0,
            reference: '4242',
            currency: 'RSD',
          },
        ],
        total: 1,
      };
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
    expect(cloudGet.mock.calls.some((c) => c[0] === '/orders')).toBe(false);
    const state = useCartStore.getState();
    expect(state.orderId).toBe('order-local');
    expect(state.items.map((i) => i.id)).toEqual(['item-a']);
    expect(state.error).toBeNull();
  });

  it('adopts a cloud-only (QR) bill on the gateway, then bills it through the gateway', async () => {
    gatewayHas(null);
    cloudOnline();
    gatewayPost.mockImplementation(async (url: string) => {
      if (url === `/orders/${CLOUD_ORDER.id}/adopt`) return ADOPTED;
      if (url === `/orders/${CLOUD_ORDER.id}/items`) return { ...ADOPTED, revision: 3 };
      throw new Error(`unexpected POST ${url}`);
    });

    await useCartStore.getState().resumeTableOrder();

    const [, snapshot] = gatewayPost.mock.calls[0];
    expect(snapshot).toEqual({
      tableId: 'table-5',
      areaId: 'area-1',
      currency: 'RSD',
      businessDate: '2026-10-01',
      // The guest's online payment travels with the bill, so the closing receipt lists it.
      payments: [{ id: 'cloud-pay-1', methodType: 'card', amountMinor: 20000, reference: '4242' }],
      items: [
        {
          id: 'qr-item-1',
          productId: 'prod-2',
          productName: 'Pljeskavica',
          quantity: 1,
          unitPriceMinor: 80000,
          lineTotalMinor: 80000,
          status: 'pending',
          modifiers: [{ modifierId: 'mod-1', name: 'Kajmak', priceDeltaMinor: 0 }],
          note: 'Bez luka',
        },
      ],
    });
    expect(useCartStore.getState().orderId).toBe('order-qr');
    expect(useCartStore.getState().items.map((i) => i.id)).toEqual(['qr-item-1']);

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

  it('leaves the cart empty when neither the gateway nor the cloud has an open bill', async () => {
    gatewayHas(null);
    cloudGet.mockImplementation(async (url: string) => {
      if (url === '/locations') return [{ id: 'loc-1' }];
      if (url === '/orders') return [{ id: 'order-paid', status: 'paid' }];
      throw new Error(`unexpected GET ${url}`);
    });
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
});
