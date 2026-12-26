/** @author Ald1n <https://ald1n.com> */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

vi.mock('@/api/client', () => ({
  API_BASE: '/api/backend',
  apiClient: { get: vi.fn(), post: vi.fn() },
}));

import { apiClient } from '@/api/client';
import { ConfirmationPage, MenuPage } from '@/routes';
import { useSessionStore } from '@/stores/session';
import { useCatalogStore } from '@/stores/catalog';
import { useCartStore } from '@/stores/cart';
import { useOrderStatusStore } from '@/orderStatus/orderStatus';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const get = apiClient.get as unknown as ReturnType<typeof vi.fn>;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  sessionStorage.clear();
  useOrderStatusStore.getState().reset();
  useSessionStore.setState({
    session: {
      accessToken: 't',
      tenantId: 'ten',
      locationId: 'loc',
      currency: 'RSD',
      tableId: 'tab',
      tableLabel: 'Sto 1',
      employeeId: 'emp',
    },
  });
  useCatalogStore.setState({
    categories: [{ id: 'c1', name: 'Pica', displayOrder: 0, isActive: true }] as never,
    products: [],
    loaded: true,
    isLoading: false,
    error: null,
    unavailable: false,
    fetchCatalog: async () => {},
  });
  useCartStore.setState({ items: [], lastOrderId: 'old' });
  get.mockReset();
  get.mockImplementation(async (url: string) => {
    if (url === '/guest/orders/old/status')
      return { orderId: 'old', orderStatus: 'closed', itemCounts: { served: 2 } };
    if (url === '/guest/orders/new/status')
      return { orderId: 'new', orderStatus: 'sent', itemCounts: { preparing: 1 } };
    return [];
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

// Scan a table whose last order is closed, then order again in the same tab: the new order has
// to land on the confirmation page. Bounced back to the menu, the guest would send it twice.
describe('scan a table with a closed order, then order', () => {
  it('lands on the menu first, then stays on the confirmation page for the new order', async () => {
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={['/poslato']}>
          <Routes>
            <Route path="/poslato" element={<ConfirmationPage />} />
            <Route path="/meni" element={<MenuPage />} />
          </Routes>
        </MemoryRouter>
      )
    );
    expect(host.querySelector('.guest-header-table')).not.toBeNull(); // the menu
    expect(host.querySelector('.confirmation-title')).toBeNull();
    expect(useCartStore.getState().lastOrderId).toBeNull();

    // the guest orders: the cart store gets the new order id and the menu moves to /poslato
    await act(async () => useCartStore.setState({ lastOrderId: 'new' }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(host.querySelector('.confirmation-title')).not.toBeNull();
    expect(host.querySelector('.guest-header-table')).toBeNull();
    expect(useCartStore.getState().lastOrderId).toBe('new');
  });
});
