import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const cloud = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const gateway = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));

vi.mock('@/api/client', () => ({ apiClient: cloud }));
vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));

import { TablesPage } from './TablesPage';
import { useReceiptModeStore } from '@/stores/receiptMode';
import { useAuthStore, useCartStore, useTablesStore } from '@/stores';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OPEN_ORDER = {
  id: 'order-open',
  revision: 3,
  status: 'sent',
  currency: 'RSD',
  totalMinor: 25000,
  items: [
    {
      id: 'item-a',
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
};

const table = (id: string, number: number, status: string) => ({
  id,
  areaId: 'area-1',
  number,
  name: null,
  capacity: 4,
  status,
  position: { x: number * 10, y: 0 },
  isActive: true,
});

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function renderPage() {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/tables']}>
        <Routes>
          <Route path="/tables" element={<TablesPage />} />
          <Route path="/orders" element={<div data-testid="orders-screen" />} />
        </Routes>
      </MemoryRouter>
    );
  });
  await flush();
  await flush();
}

function tableButton(label: string): HTMLButtonElement {
  const button = [...host.querySelectorAll<HTMLButtonElement>('button.floor-table')].find((b) =>
    b.getAttribute('aria-label')?.startsWith(`${label},`)
  );
  if (!button) throw new Error(`no table button for ${label}`);
  return button;
}

describe('TablesPage — reopening an occupied table', () => {
  beforeEach(() => {
    cloud.get.mockReset();
    gateway.get.mockReset();
    gateway.post.mockReset();
    // The gateway holds the bill (it was opened at a till): the offline-first path.
    gateway.get.mockImplementation(async (url: string) => {
      if (url === '/orders/open') return { order: OPEN_ORDER };
      throw new Error(`unexpected gateway GET ${url}`);
    });
    cloud.get.mockImplementation(async (url: string) => {
      if (url === '/locations') return [{ id: 'loc-1' }];
      if (url === '/areas')
        return [
          {
            id: 'area-1',
            locationId: 'loc-1',
            name: 'Sala',
            code: 'S',
            displayOrder: 0,
            isActive: true,
          },
        ];
      if (url === '/tables')
        return [
          table('t-free', 1, 'available'),
          table('t-busy', 2, 'occupied'),
          table('t-res', 3, 'reserved'),
        ];
      if (url === '/orders') return [{ id: OPEN_ORDER.id, status: 'sent' }];
      if (url === `/orders/${OPEN_ORDER.id}`) return OPEN_ORDER;
      throw new Error(`unexpected GET ${url}`);
    });
    useCartStore.getState().reset();
    useCartStore.setState({ locationId: null });
    useTablesStore.setState({
      areas: [],
      tables: [],
      isLoading: false,
      error: null,
      loaded: false,
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("opens the occupied table's current bill on the order screen", async () => {
    await renderPage();

    await act(async () => tableButton('Sto 2').click());
    await flush();

    expect(host.querySelector('[data-testid="orders-screen"]')).not.toBeNull();
    const cart = useCartStore.getState();
    expect(cart.tableId).toBe('t-busy');
    expect(cart.orderId).toBe('order-open');
    expect(cart.items.map((i) => i.productName)).toEqual(['Espresso']);
  });

  it('seats a free table on a fresh cart without looking up an order', async () => {
    await renderPage();

    await act(async () => tableButton('Sto 1').click());
    await flush();

    expect(host.querySelector('[data-testid="orders-screen"]')).not.toBeNull();
    expect(useCartStore.getState().tableId).toBe('t-free');
    expect(useCartStore.getState().orderId).toBeNull();
    expect(cloud.get.mock.calls.some((c) => c[0] === '/orders')).toBe(false);
    expect(gateway.get).not.toHaveBeenCalled();
  });

  it('keeps a reserved table disabled', async () => {
    await renderPage();

    expect(tableButton('Sto 3').disabled).toBe(true);
    expect(tableButton('Sto 2').disabled).toBe(false);
  });

  describe('the Uređaji koji čekaju entry', () => {
    const entry = () =>
      [...host.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === 'Uređaji koji čekaju'
      );

    afterEach(() => useAuthStore.setState({ user: null, isAuthenticated: false }));

    it('is offered, and opens the dialog, with settings.manage in the cached session', async () => {
      useAuthStore.setState({
        user: { id: 'e1', tenantId: 't1', permissions: ['settings.manage'] },
        isAuthenticated: true,
      });
      await renderPage();

      gateway.get.mockResolvedValueOnce([]);
      await act(async () => {
        entry()?.click();
        // The dialog loads the waiting devices on open; let that answer land inside act.
        await new Promise((r) => setTimeout(r, 0));
      });

      expect(host.querySelector('[role="dialog"]')?.textContent).toContain('Uređaji koji čekaju');
    });

    it('is not offered without it', async () => {
      useAuthStore.setState({
        user: { id: 'e1', tenantId: 't1', permissions: ['orders.add_item'] },
        isAuthenticated: true,
      });
      await renderPage();

      expect(entry()).toBeUndefined();
    });
  });

  describe('test mode entry', () => {
    const entry = () =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Test režim');

    afterEach(() => useAuthStore.setState({ user: null, isAuthenticated: false }));

    it('is offered to the owner (fiscal.training.manage) and to nobody else', async () => {
      useAuthStore.setState({
        user: { id: 'e1', tenantId: 't1', permissions: ['fiscal.training.manage'] },
        isAuthenticated: true,
      });
      await renderPage();
      expect(entry()).toBeTruthy();
    });

    it('is not offered to a manager who only holds settings.manage', async () => {
      useAuthStore.setState({
        user: { id: 'e1', tenantId: 't1', permissions: ['settings.manage'] },
        isAuthenticated: true,
      });
      await renderPage();
      expect(entry()).toBeUndefined();
    });
  });

  describe('TEST REŽIM mark', () => {
    afterEach(() => useReceiptModeStore.getState().reset());

    it('is shown from the shared store while test mode is on, with no gateway read of its own', async () => {
      useReceiptModeStore.setState({ trainingMode: true });
      await renderPage();
      expect(host.textContent).toContain('TEST REŽIM');
      expect(gateway.get).not.toHaveBeenCalledWith('/fiscal/receipt-mode');
    });

    it('is absent while it is off', async () => {
      await renderPage();
      expect(host.textContent).not.toContain('TEST REŽIM');
    });
  });
});
