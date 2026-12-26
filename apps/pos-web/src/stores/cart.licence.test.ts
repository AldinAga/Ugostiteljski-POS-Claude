import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Product } from './catalog';

const getMock = vi.fn();
const gatewayGetMock = vi.fn();
const gatewayPostMock = vi.fn();

vi.mock('@/api/client', () => ({
  apiClient: { get: (...args: unknown[]) => getMock(...args) },
}));
vi.mock('@/api/gatewayClient', () => ({
  gatewayClient: {
    get: (...args: unknown[]) => gatewayGetMock(...args),
    post: (...args: unknown[]) => gatewayPostMock(...args),
  },
}));
vi.mock('@/utils/config', () => ({
  config: {
    tenant: { defaultTenantId: 'tenant-1' },
    api: { baseUrl: 'http://localhost', timeout: 1000 },
  },
}));

const { useCartStore } = await import('./cart');
const { useLicenceLockStore } = await import('./licenceLock');

/**
 * A locked licence (docs/licence-402-contract-for-clients.md) closes new bills and new items but
 * leaves an open bill reachable: the till must find its location and its bill without the cloud
 * routes cloud-api now refuses with 402, and must not try to add an item at all.
 */
const locked = (code = 'licence_blocked', reason = 'suspended') => ({
  isAxiosError: true,
  response: {
    status: 402,
    data: { code, reason, message: 'Licenca je blokirana.', error: 'Payment Required' },
  },
});

const product: Product = {
  id: 'prod-1',
  categoryId: 'cat-1',
  name: 'Espresso',
  basePriceMinor: 25000,
  currency: 'RSD',
  isActive: true,
  displayOrder: 0,
};

const openBill = {
  id: 'order-9',
  revision: 3,
  status: 'open',
  currency: 'RSD',
  totalMinor: 25000,
  tableId: 'table-9',
  adopted: false,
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
};

beforeEach(() => {
  getMock.mockReset();
  gatewayGetMock.mockReset();
  gatewayPostMock.mockReset();
  window.localStorage.clear();
  useLicenceLockStore.getState().clear();
  useCartStore.getState().reset();
  useCartStore.setState({ locationId: null, error: null });
});

afterEach(() => useLicenceLockStore.getState().clear());

describe('cart under a locked licence', () => {
  it('takes no new item: nothing is sent to the gateway and the cashier is told why', async () => {
    useCartStore.setState({ locationId: 'loc-1', orderId: 'order-9', revision: 3, status: 'open' });
    useLicenceLockStore.getState().report(locked());

    const ok = await useCartStore.getState().addProduct(product, 1, 'emp-1');

    expect(ok).toBe(false);
    expect(gatewayPostMock).not.toHaveBeenCalled();
    expect(getMock).not.toHaveBeenCalled();
    const state = useCartStore.getState();
    expect(state.error).toContain('Licenca je blokirana');
    expect(state.error).toContain('naplatiti');
    expect(state.error).not.toContain('Payment Required');
    expect(state.isAddingItem).toBe(false);
  });

  it('adds items again once the lock is cleared', async () => {
    useCartStore.setState({ locationId: 'loc-1', orderId: 'order-9', revision: 3, status: 'open' });
    useLicenceLockStore.getState().report(locked());
    useLicenceLockStore.getState().clear();
    gatewayPostMock.mockResolvedValueOnce({ ...openBill, revision: 4 });

    expect(await useCartStore.getState().addProduct(product, 1, 'emp-1')).toBe(true);
    expect(gatewayPostMock).toHaveBeenCalledTimes(1);
  });

  it('keeps using the last known location when GET /locations answers 402', async () => {
    getMock.mockResolvedValueOnce([{ id: 'loc-1' }]);
    expect(await useCartStore.getState().resolveLocationId()).toBe('loc-1');

    // A new page load: nothing in memory, the cloud refuses the lookup.
    useCartStore.setState({ locationId: null });
    getMock.mockRejectedValueOnce(locked());

    expect(await useCartStore.getState().resolveLocationId()).toBe('loc-1');
    expect(useCartStore.getState().error).toBeNull();
  });

  it('still fails when the 402 comes with no location ever seen, and when the failure is not a lock', async () => {
    getMock.mockRejectedValueOnce(locked());
    await expect(useCartStore.getState().resolveLocationId()).rejects.toBeTruthy();
    expect(useCartStore.getState().error).toContain('Licenca je blokirana');

    getMock.mockResolvedValueOnce([{ id: 'loc-1' }]);
    useCartStore.setState({ locationId: null, error: null });
    await useCartStore.getState().resolveLocationId();
    useCartStore.setState({ locationId: null });
    getMock.mockRejectedValueOnce({ isAxiosError: true, response: { status: 500, data: {} } });
    await expect(useCartStore.getState().resolveLocationId()).rejects.toBeTruthy();
  });

  it('after the licence is renewed, the first item finds the QR bill only the cloud knew, not a second bill', async () => {
    useCartStore.setState({ locationId: 'loc-1', tableId: 'table-9', tableLabel: 'Sto 9' });
    // While locked: the gateway has no bill and the cloud half of the lookup is refused.
    gatewayGetMock.mockResolvedValueOnce({ order: null, orders: [] });
    getMock.mockRejectedValueOnce(locked());
    await useCartStore.getState().resumeTableOrder();

    // Renewed: the till adds an item. The lookup must run again before any bill is opened.
    gatewayGetMock.mockResolvedValueOnce({ order: null, orders: [] });
    getMock.mockResolvedValueOnce([
      { id: 'qr-1', status: 'open', totalMinor: 5000, orderNumber: 7 },
    ]);
    gatewayPostMock
      .mockResolvedValueOnce({ ...openBill, id: 'qr-1', revision: 1, items: [] }) // adopt
      .mockResolvedValueOnce({ ...openBill, id: 'qr-1', revision: 2 }); // add item

    expect(await useCartStore.getState().addProduct(product, 1, 'emp-1')).toBe(true);

    const paths = gatewayPostMock.mock.calls.map((c) => c[0]);
    expect(paths).toEqual(['/orders/qr-1/adopt', '/orders/qr-1/items']);
    expect(useCartStore.getState().orderId).toBe('qr-1');
  });

  it('shows the till bill but says a QR bill may be hidden, when the cloud refuses with a local bill', async () => {
    useCartStore.setState({ locationId: 'loc-1', tableId: 'table-9', tableLabel: 'Sto 9' });
    gatewayGetMock.mockResolvedValueOnce({ order: openBill, orders: [openBill] });
    getMock.mockRejectedValueOnce(locked());

    await useCartStore.getState().resumeTableOrder();

    const state = useCartStore.getState();
    expect(state.orderId).toBe('order-9');
    expect(state.items.map((i) => i.id)).toEqual(['item-1']);
    expect(state.error).toContain('QR');
    expect(state.isLoadingOrder).toBe(false);
  });

  it('stays quiet for a local bill when the cloud is merely unreachable', async () => {
    useCartStore.setState({ locationId: 'loc-1', tableId: 'table-9', tableLabel: 'Sto 9' });
    gatewayGetMock.mockResolvedValueOnce({ order: openBill, orders: [openBill] });
    getMock.mockRejectedValueOnce(new Error('Network Error'));

    await useCartStore.getState().resumeTableOrder();

    expect(useCartStore.getState().orderId).toBe('order-9');
    expect(useCartStore.getState().error).toBeNull();
  });

  it('says so when the table cannot be checked, instead of looking empty', async () => {
    useCartStore.setState({ locationId: 'loc-1', tableId: 'table-9', tableLabel: 'Sto 9' });
    gatewayGetMock.mockResolvedValueOnce({ order: null, orders: [] });
    getMock.mockRejectedValueOnce(locked());

    await useCartStore.getState().resumeTableOrder();

    const state = useCartStore.getState();
    expect(state.orderId).toBeNull();
    expect(state.error).toContain('ne može proveriti');
    expect(state.isLoadingOrder).toBe(false);
  });
});
