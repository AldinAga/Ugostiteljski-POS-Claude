import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

const cloud = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const gateway = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: cloud }));
vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));

import { OrdersPage } from './OrdersPage';
import { useAuthStore, useCartStore, useCatalogStore } from '@/stores';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

async function mount(permissions: string[] | undefined) {
  useAuthStore.setState({
    user: { id: 'emp-1', tenantId: 't-1', permissions } as never,
    isAuthenticated: true,
  });
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/orders']}>
        <OrdersPage />
      </MemoryRouter>
    );
  });
}

const fiscalButton = () =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => b.textContent === 'Fiskalni računi'
  );

describe('OrdersPage: the "Fiskalni računi" entry follows the fiscal permissions', () => {
  beforeEach(() => {
    gateway.get.mockResolvedValue({ documents: [] });
    useCartStore.setState({ orderId: 'order-1', locationId: 'loc-1', items: [] });
    useCatalogStore.setState({
      categories: [],
      products: [],
      loaded: true,
      isLoading: false,
      error: null,
      fetchCatalog: async () => {},
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('is absent for a cashier holding none of the three keys', async () => {
    await mount(['orders.create', 'orders.read']);
    expect(fiscalButton()).toBeUndefined();
  });

  it('is absent when the permission list is unknown', async () => {
    await mount(undefined);
    expect(fiscalButton()).toBeUndefined();
  });

  it('opens the panel for a holder of any one key', async () => {
    await mount(['pos.fiscal.copy']);
    await act(async () => {
      fiscalButton()!.click();
    });
    expect(host.querySelector('[role="dialog"][aria-label="Fiskalni računi"]')).not.toBeNull();
    expect(gateway.get).toHaveBeenCalledWith('/fiscal/invoices', {
      params: { orderId: 'order-1' },
    });
  });
});
