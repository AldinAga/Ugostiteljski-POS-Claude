import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const cloud = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const gateway = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));

vi.mock('@/api/client', () => ({ apiClient: cloud }));
vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));

import { TablesPage } from './TablesPage';
import { useCartStore, useTablesStore } from '@/stores';
import { useLicenceLockStore } from '@/stores/licenceLock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Under a locked licence the plan may be a cached one, so a table it shows as reserved (or free)
 * can have been given a bill since. Every table must open, and be looked up on the gateway, or
 * that bill cannot be reached to be paid.
 */
const BILL = {
  id: 'order-new',
  revision: 2,
  status: 'sent',
  currency: 'RSD',
  totalMinor: 25000,
  items: [],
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

beforeEach(() => {
  cloud.get.mockReset();
  gateway.get.mockReset();
  gateway.post.mockReset();
  window.localStorage.clear();
  gateway.get.mockImplementation(
    async (url: string, config?: { params?: { tableId?: string } }) => {
      if (url === '/orders/open') {
        return config?.params?.tableId === 't-res'
          ? { order: BILL, orders: [BILL] }
          : { order: null, orders: [] };
      }
      throw new Error(`unexpected gateway GET ${url}`);
    }
  );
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
    if (url === '/tables') return [table('t-free', 1, 'available'), table('t-res', 3, 'reserved')];
    // The cloud half of the lookup is refused by the locked licence.
    if (url === '/orders') {
      throw { isAxiosError: true, response: { status: 402, data: { code: 'licence_blocked' } } };
    }
    throw new Error(`unexpected GET ${url}`);
  });
  useLicenceLockStore.getState().clear();
  useCartStore.getState().reset();
  useCartStore.setState({ locationId: null, error: null });
  useTablesStore.setState({ areas: [], tables: [], isLoading: false, error: null, loaded: false });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useLicenceLockStore.getState().clear();
});

describe('TablesPage under a locked licence', () => {
  it('opens a table the cached plan shows as reserved, and finds the bill it has since got', async () => {
    useLicenceLockStore.getState().report({
      isAxiosError: true,
      response: { status: 402, data: { code: 'licence_blocked', reason: 'suspended' } },
    });
    await renderPage();

    expect(tableButton('Sto 3').disabled).toBe(false);
    await act(async () => tableButton('Sto 3').click());
    await flush();

    expect(host.querySelector('[data-testid="orders-screen"]')).not.toBeNull();
    expect(useCartStore.getState().tableId).toBe('t-res');
    expect(useCartStore.getState().orderId).toBe('order-new');
  });

  it('looks up a table shown as free on the gateway too, and leaves it empty when it has no bill', async () => {
    useLicenceLockStore.getState().report({
      isAxiosError: true,
      response: { status: 402, data: { code: 'licence_blocked' } },
    });
    await renderPage();

    await act(async () => tableButton('Sto 1').click());
    await flush();

    expect(gateway.get).toHaveBeenCalledWith('/orders/open', { params: { tableId: 't-free' } });
    expect(useCartStore.getState().tableId).toBe('t-free');
    expect(useCartStore.getState().orderId).toBeNull();
    expect(useCartStore.getState().error).toBeNull();
  });

  it('keeps a reserved table closed while nothing is locked', async () => {
    await renderPage();

    expect(tableButton('Sto 3').disabled).toBe(true);
  });
});
