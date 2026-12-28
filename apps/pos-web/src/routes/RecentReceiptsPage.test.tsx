import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const cloud = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const gateway = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: cloud }));
vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));

import { RecentReceiptsPage } from './RecentReceiptsPage';
import { TablesPage } from './TablesPage';
import { useAuthStore, useCartStore, useTablesStore } from '@/stores';
import { useLicenceLockStore } from '@/stores/licenceLock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

async function mount(element: JSX.Element, path: string, permissions: string[] | undefined) {
  useAuthStore.setState({
    user: { id: 'emp-1', tenantId: 't-1', permissions } as never,
    isAuthenticated: true,
  });
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/tables" element={<TablesPage />} />
          <Route path="/fiscal" element={element} />
        </Routes>
      </MemoryRouter>
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

const navButton = () =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => b.textContent === 'Nedavni računi'
  );

beforeEach(() => {
  cloud.get.mockReset();
  // The tables screen reads the licence once (LicenceGraceNotice); a valid one shows no warning.
  cloud.get.mockImplementation(async (url: string) => {
    if (url === '/licence/status') return { state: 'VALID', graceUntil: null };
    throw new Error(`unexpected cloud GET ${url}`);
  });
  gateway.get.mockReset();
  gateway.get.mockImplementation(async (url: string) => {
    if (url === '/fiscal/profiles') return { profiles: [], effectiveComplianceMode: 'optional' };
    return { documents: [] };
  });
  useCartStore.setState({ locationId: 'loc-1', currency: 'RSD' } as never);
  useTablesStore.setState({ tables: [], areas: [], isLoading: false, error: null } as never);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  useLicenceLockStore.getState().clear();
  act(() => root.unmount());
  host.remove();
});

describe('"Nedavni računi" entry on the tables screen', () => {
  it('is absent for a cashier holding none of the fiscal keys, and when the list is unknown', async () => {
    for (const permissions of [['orders.read'], undefined]) {
      await mount(<RecentReceiptsPage />, '/tables', permissions);
      expect(navButton()).toBeUndefined();
    }
  });

  it('opens the screen for a holder of any one fiscal key', async () => {
    await mount(<RecentReceiptsPage />, '/tables', ['pos.fiscal.copy']);
    await act(async () => {
      navButton()!.click();
    });
    expect(host.querySelector('h1')?.textContent).toBe('Nedavni računi');
    expect(gateway.get).toHaveBeenCalledWith('/fiscal/invoices', { params: { limit: 50 } });
  });
});

describe('RecentReceiptsPage', () => {
  it('tells the cashier why the actions are gone once the gateway is known to be locked', async () => {
    await mount(<RecentReceiptsPage />, '/fiscal', ['pos.fiscal.copy']);
    expect(host.querySelector('[data-testid="licence-lock-banner"]')).toBeNull();
    await act(async () => {
      useLicenceLockStore.getState().report({
        isAxiosError: true,
        response: {
          status: 423,
          data: { error: 'Locked', reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry: true },
        },
      });
    });
    expect(host.querySelector('[data-testid="licence-lock-banner"]')).not.toBeNull();
  });

  it('refuses to show fiscal actions without any fiscal permission', async () => {
    await mount(<RecentReceiptsPage />, '/fiscal', ['orders.read']);
    expect(host.textContent).toContain('Nemate dozvolu');
    expect(gateway.get).not.toHaveBeenCalledWith('/fiscal/invoices', expect.anything());
  });
});
