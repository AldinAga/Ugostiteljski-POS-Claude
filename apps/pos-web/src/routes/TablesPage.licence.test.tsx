import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const cloud = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const gateway = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));

vi.mock('@/api/client', () => ({ apiClient: cloud }));
vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));
// The floor-plan cache is per restaurant, so it needs one.
vi.mock('@/utils/tenant', () => ({ getActiveTenantId: () => 'tenant-1' }));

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
    // The cloud half could not be checked, and the cashier is told instead of seeing it look empty.
    expect(useCartStore.getState().error).toContain('ne može proveriti');
  });

  it('stops trusting the cached plan only after the live one is read, even once the lock is lifted', async () => {
    // A good load first, so there is a plan to fall back on.
    await renderPage();
    await act(async () => root.unmount());
    host.remove();

    // A new page: the cloud refuses (402), the cached plan is shown, the lock is recorded.
    const refusal = {
      isAxiosError: true,
      response: { status: 402, data: { code: 'licence_blocked' } },
    };
    let cloudLocked = true;
    cloud.get.mockImplementation(async (url: string) => {
      if (url === '/locations') return [{ id: 'loc-1' }];
      if (cloudLocked && (url === '/areas' || url === '/tables')) throw refusal;
      if (url === '/licence/status') return { state: 'VALID', reason: null };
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
      // Live: the table that was reserved is now simply busy.
      if (url === '/tables')
        return [table('t-free', 1, 'available'), table('t-res', 3, 'occupied')];
      throw new Error(`unexpected GET ${url}`);
    });
    useTablesStore.setState({ areas: [], tables: [], loaded: false, fromCache: false });
    useCartStore.setState({ locationId: null });
    useLicenceLockStore.getState().report(refusal);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await renderPage();

    expect(useTablesStore.getState().fromCache).toBe(true);
    expect(tableButton('Sto 3').disabled).toBe(false); // cached "reserved" still opens

    // The lock is lifted by the banner's re-check; the plan on screen is still the cached one,
    // so it must still not be trusted, and the live plan must be read.
    cloudLocked = false;
    await act(async () => {
      [...host.querySelectorAll('button')]
        .find((b) => b.textContent?.includes('Proveri ponovo'))
        ?.click();
    });
    await flush();
    await flush();

    expect(useLicenceLockStore.getState().lock).toBeNull();
    expect(useTablesStore.getState().fromCache).toBe(false);
    expect(useTablesStore.getState().tables.find((t) => t.id === 't-res')?.status).toBe('occupied');
  });

  it('reads the live plan after a fetch that was already in flight when the lock lifted', async () => {
    await renderPage(); // caches the plan
    await act(async () => root.unmount());
    host.remove();

    const refusal = {
      isAxiosError: true,
      response: { status: 402, data: { code: 'licence_blocked' } },
    };
    let cloudLocked = true;
    cloud.get.mockImplementation(async (url: string) => {
      if (url === '/locations') return [{ id: 'loc-1' }];
      if (cloudLocked && (url === '/areas' || url === '/tables')) throw refusal;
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
      if (url === '/tables') return [table('t-free', 1, 'available')];
      throw new Error(`unexpected GET ${url}`);
    });
    useTablesStore.setState({ areas: [], tables: [], loaded: false, fromCache: false });
    useCartStore.setState({ locationId: null });
    useLicenceLockStore.getState().report(refusal);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await renderPage();
    expect(useTablesStore.getState().fromCache).toBe(true);

    // The lock lifts while another read is still running: fetchTables ignores a call made now.
    cloudLocked = false;
    const liveReads = () => cloud.get.mock.calls.filter((c) => c[0] === '/tables').length;
    const before = liveReads();
    useTablesStore.setState({ isLoading: true });
    await act(async () => useLicenceLockStore.getState().clear());
    await flush();
    expect(liveReads()).toBe(before);

    // That read is over: the plan must still be read live, not left cached for good.
    await act(async () => useTablesStore.setState({ isLoading: false }));
    await flush();
    await flush();
    expect(useTablesStore.getState().fromCache).toBe(false);
    expect(liveReads()).toBe(before + 1);
  });

  it('reads the live plan once per lifted lock: a failing read does not loop, a new lock re-arms it', async () => {
    await renderPage(); // caches the plan
    await act(async () => root.unmount());
    host.remove();

    const refusal = {
      isAxiosError: true,
      response: { status: 402, data: { code: 'licence_blocked' } },
    };
    let mode: 'locked' | 'down' = 'locked';
    cloud.get.mockImplementation(async (url: string) => {
      if (url === '/locations') return [{ id: 'loc-1' }];
      if (url === '/areas' || url === '/tables') {
        // Not a licence refusal: the cloud is simply failing, so nothing falls back to the cache.
        if (mode === 'down') {
          // A real read takes a while; without it React batches isLoading true->false away and a
          // loop could not show.
          await new Promise((r) => setTimeout(r, 5));
          throw { isAxiosError: true, response: { status: 500, data: {} } };
        }
        throw refusal;
      }
      throw new Error(`unexpected GET ${url}`);
    });
    useTablesStore.setState({ areas: [], tables: [], loaded: false, fromCache: false });
    useCartStore.setState({ locationId: null });
    useLicenceLockStore.getState().report(refusal);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await renderPage();
    expect(useTablesStore.getState().fromCache).toBe(true);

    const liveReads = () => cloud.get.mock.calls.filter((c) => c[0] === '/areas').length;
    const settle = async () => {
      for (let i = 0; i < 6; i += 1) await flush();
    };

    // First lift: the live read fails (500). It is tried once and not again.
    mode = 'down';
    let before = liveReads();
    await act(async () => useLicenceLockStore.getState().clear());
    await settle();
    expect(liveReads()).toBe(before + 1);
    expect(useTablesStore.getState().fromCache).toBe(true);

    // The licence locks again and lifts again: that is a new lift, so it is tried once more.
    await act(async () => useLicenceLockStore.getState().report(refusal));
    await settle();
    before = liveReads();
    await act(async () => useLicenceLockStore.getState().clear());
    await settle();
    expect(liveReads()).toBe(before + 1);
  });

  it('keeps opening any table while only the cached plan is on screen, lock or not', async () => {
    await renderPage(); // caches the plan
    await act(async () => root.unmount());
    host.remove();

    useTablesStore.setState({ areas: [], tables: [], loaded: false, fromCache: false });
    useCartStore.setState({ locationId: null });
    cloud.get.mockImplementation(async (url: string) => {
      if (url === '/locations') return [{ id: 'loc-1' }];
      throw { isAxiosError: true, response: { status: 402, data: { code: 'licence_blocked' } } };
    });
    useLicenceLockStore.getState().clear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await renderPage();

    // The lock store is empty (a bare reload), yet the plan is the cached one: statuses untrusted.
    expect(useTablesStore.getState().fromCache).toBe(true);
    expect(tableButton('Sto 3').disabled).toBe(false);
  });

  it('keeps a reserved table closed while nothing is locked', async () => {
    await renderPage();

    expect(tableButton('Sto 3').disabled).toBe(true);
  });
});
