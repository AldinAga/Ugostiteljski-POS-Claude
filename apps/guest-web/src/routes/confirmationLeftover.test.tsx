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
import { ConfirmationPage } from '@/routes';
import { useSessionStore } from '@/stores/session';
import { useCartStore } from '@/stores/cart';
import { useOrderStatusStore } from '@/orderStatus/orderStatus';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const get = apiClient.get as unknown as ReturnType<typeof vi.fn>;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  get.mockReset();
  get.mockResolvedValue([]);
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
  useCartStore.setState({ lastOrderId: 'old' });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function mount() {
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/poslato']}>
        <Routes>
          <Route path="/poslato" element={<ConfirmationPage />} />
          <Route path="/meni" element={<p data-testid="menu">menu</p>} />
        </Routes>
      </MemoryRouter>
    )
  );
}

describe('a leftover finished order after a re-scan', () => {
  it('is dropped and the guest lands on the menu, not on the old order', async () => {
    get.mockImplementation(async (url: string) =>
      url.startsWith('/guest/orders/')
        ? { orderId: 'old', orderStatus: 'closed', itemCounts: { served: 2 } }
        : []
    );
    await mount();
    expect(host.querySelector('[data-testid="menu"]')).not.toBeNull();
    expect(useCartStore.getState().lastOrderId).toBeNull();
  });

  it('a cancelled order stays on the page with its message (guest was offline, staff cancelled)', async () => {
    get.mockImplementation(async (url: string) =>
      url.startsWith('/guest/orders/')
        ? { orderId: 'old', orderStatus: 'cancelled', itemCounts: {} }
        : []
    );
    await mount();
    expect(host.querySelector('[data-testid="menu"]')).toBeNull();
    expect(host.querySelector('.order-status-announce.is-cancelled')).not.toBeNull();
  });

  it('an order that is still in progress stays on the confirmation page', async () => {
    get.mockImplementation(async (url: string) =>
      url.startsWith('/guest/orders/')
        ? { orderId: 'old', orderStatus: 'sent', itemCounts: { preparing: 1 } }
        : []
    );
    await mount();
    expect(host.querySelector('[data-testid="menu"]')).toBeNull();
    expect(useCartStore.getState().lastOrderId).toBe('old');
  });

  it('an order that finishes while the guest watches is not thrown away', async () => {
    let call = 0;
    get.mockImplementation(async (url: string) => {
      if (!url.startsWith('/guest/orders/')) return [];
      call += 1;
      return call === 1
        ? { orderId: 'old', orderStatus: 'sent', itemCounts: { ready: 1 } }
        : { orderId: 'old', orderStatus: 'closed', itemCounts: { served: 1 } };
    });
    await mount();
    await act(async () => {
      await useOrderStatusStore.getState().refresh('old');
    });
    expect(useOrderStatusStore.getState().finished).toBe(true);
    expect(host.querySelector('[data-testid="menu"]')).toBeNull();
    expect(useCartStore.getState().lastOrderId).toBe('old');
  });
});
