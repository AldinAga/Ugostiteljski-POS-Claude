/** @author Ald1n <https://ald1n.com> */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import axios, { AxiosError } from 'axios';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: api }));

import { App } from '@/App';
import { useSessionStore } from '@/stores/session';
import { useCatalogStore } from '@/stores/catalog';
import { useCartStore } from '@/stores/cart';
import { useGuestRequestStore } from '@/stores/guestRequests';
import { useOrderStatusStore } from '@/orderStatus/orderStatus';
import { LANGS, MESSAGES, setLang } from '@/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION = {
  accessToken: 'jwt',
  tenantId: 'ten',
  locationId: 'loc',
  currency: 'RSD',
  tableId: 'tab',
  tableLabel: 'Sto 1',
  employeeId: 'emp',
};
const PIZZA_LINE = {
  id: 'i1',
  productId: 'p1',
  productName: 'Pizza Margherita',
  quantity: 1,
  unitPriceMinor: 120000,
  modifiers: [],
  note: '',
};

const NET = () => new AxiosError('Network Error', 'ERR_NETWORK');
const DOWN = () =>
  new AxiosError('x', 'ERR_BAD_RESPONSE', undefined, undefined, {
    status: 503,
    data: { statusCode: 503, message: 'Service Unavailable' },
    headers: {},
  } as never);

const roots: Array<{ unmount: () => void }> = [];

async function open(path: string) {
  window.history.pushState({}, '', path);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<App />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  return host;
}
const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
  vi.spyOn(axios, 'post').mockResolvedValue({ data: SESSION } as never);
  document.body.innerHTML = '';
  sessionStorage.clear();
  useSessionStore.setState({ session: null });
  useCatalogStore.setState({
    categories: [],
    products: [],
    loaded: false,
    isLoading: false,
    error: null,
    unavailable: false,
  });
  useCartStore.getState().reset();
  useCartStore.setState({
    isSubmitting: false,
    rateLimited: false,
    orderLocked: false,
    error: null,
    errorKey: null,
  });
  useGuestRequestStore.getState().reset();
  useOrderStatusStore.getState().reset();
  api.get.mockImplementation(async (url: string) => {
    if (url.startsWith('/catalog/categories'))
      return [{ id: 'c1', name: 'Pica', displayOrder: 0, isActive: true }];
    if (url.startsWith('/catalog/products'))
      return {
        data: [
          {
            id: 'p1',
            categoryId: 'c1',
            name: 'Pizza Margherita',
            basePriceMinor: 120000,
            currency: 'RSD',
            isActive: true,
            displayOrder: 0,
          },
        ],
      };
    return [];
  });
});
afterEach(() => {
  act(() => roots.splice(0).forEach((r) => r.unmount()));
  vi.restoreAllMocks();
});

describe.each(LANGS)('menu states: loading, empty, error with retry (%s)', (lang) => {
  beforeEach(() => setLang(lang));

  it('loading: skeleton cards and a status line for screen readers, no empty text yet', async () => {
    api.get.mockImplementation(() => new Promise(() => {}));
    const host = await open('/t/qr-token');
    expect(host.querySelectorAll('.product-card-skeleton').length).toBeGreaterThan(0);
    expect(host.querySelector('[role="status"]')?.textContent).toContain(
      MESSAGES[lang]['menu.loading']
    );
    expect(host.textContent).not.toContain(MESSAGES[lang]['menu.empty']);
  });

  it('empty: a plain sentence, no skeleton, no error', async () => {
    api.get.mockImplementation(async (url: string) =>
      url.startsWith('/catalog/products') ? { data: [] } : []
    );
    const host = await open('/t/qr-token');
    expect(host.textContent).toContain(MESSAGES[lang]['menu.empty']);
    expect(host.querySelectorAll('.product-card-skeleton')).toHaveLength(0);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('error: a message with a retry button that loads the menu without reloading the page', async () => {
    let failing = true;
    const ok = api.get.getMockImplementation();
    api.get.mockImplementation(async (url: string) => {
      if (failing) throw NET();
      return ok ? ok(url) : [];
    });
    const host = await open('/t/qr-token');
    const alert = host.querySelector('[role="alert"]') as HTMLElement;
    expect(alert.textContent).toContain(MESSAGES[lang]['menu.loadFailed']);
    const retry = Array.from(alert.querySelectorAll('button')).find(
      (b) => b.textContent === MESSAGES[lang]['menu.retry']
    );
    expect(retry).toBeDefined();

    failing = false;
    await click(retry);
    expect(host.textContent).toContain('Pizza Margherita');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});
