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

type PostCfg = { headers?: Record<string, string> };

// The first send-to-kitchen fails; every other call works. Returns the send keys seen so far.
function backendFailingFirstSend(fail: () => Error) {
  let sends = 0;
  api.post.mockImplementation(async (url: string) => {
    if (url === '/orders') return { id: 'o1' };
    if (url.endsWith('/send-to-kitchen')) {
      sends += 1;
      if (sends === 1) throw fail();
    }
    return {};
  });
  return () =>
    api.post.mock.calls
      .filter(([u]) => String(u).endsWith('/send-to-kitchen'))
      .map(([, , cfg]) => (cfg as PostCfg | undefined)?.headers?.['Idempotency-Key']);
}

describe.each(LANGS)('no internet or server down, guest sees (%s)', (lang) => {
  beforeEach(() => setLang(lang));

  it.each([
    ['network', NET, 'order.retry.network'],
    ['server', DOWN, 'order.retry.server'],
  ] as const)(
    '%s: clear message, no success, retry finishes the SAME order with the same key',
    async (_name, fail, key) => {
      const sendKeys = backendFailingFirstSend(fail);
      const host = await open('/t/qr-token');
      await act(async () => useCartStore.setState({ items: [PIZZA_LINE] as never }));
      await click(host.querySelector('.cart-pill'));
      const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
      const send = () => dialog.querySelector('.guest-submit-button') as HTMLButtonElement;

      await click(send());
      expect(dialog.textContent).toContain(MESSAGES[lang][key]);
      expect(window.location.pathname).not.toBe('/poslato');
      expect(useCartStore.getState().lastOrderId).toBeNull();
      expect(useCartStore.getState().items).toHaveLength(1);
      expect(send().disabled).toBe(false);

      await click(send());
      // One order, one line, and the kitchen gets the same idempotency key twice (a replay).
      expect(api.post.mock.calls.filter(([u]) => u === '/orders')).toHaveLength(1);
      expect(api.post.mock.calls.filter(([u]) => String(u).endsWith('/items'))).toHaveLength(1);
      const keys = sendKeys();
      expect(keys).toHaveLength(2);
      expect(keys[0]).toBeTruthy();
      expect(keys[1]).toBe(keys[0]);
      expect(window.location.pathname).toBe('/poslato');
    }
  );

  it('menu cannot load offline: a clear message, no menu shown as if it were real', async () => {
    api.get.mockRejectedValue(NET());
    const host = await open('/t/qr-token');
    expect(host.textContent).toContain(MESSAGES[lang]['menu.loadFailed']);
    expect(host.textContent).not.toContain('Pizza Margherita');
    expect(host.querySelector('.cart-pill')).toBeNull();
  });
});
