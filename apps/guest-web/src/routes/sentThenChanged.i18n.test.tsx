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

const DRINK_LINE = {
  ...PIZZA_LINE,
  id: 'i2',
  productId: 'p2',
  productName: 'Sok',
  unitPriceMinor: 30000,
};

// The guest sees the page, not the store: the notice must be on screen, not swallowed by a redirect.
describe.each(LANGS)('a change after the order was sent, page (%s)', (lang) => {
  beforeEach(() => setLang(lang));

  async function lostSendThen(edit: () => void) {
    let sends = 0;
    api.post.mockImplementation(async (url: string) => {
      if (url === '/orders') return { id: 'o1' };
      if (url.endsWith('/send-to-kitchen') && ++sends === 1) throw NET();
      return {};
    });
    const host = await open('/t/qr-token');
    await act(async () => useCartStore.setState({ items: [PIZZA_LINE] as never }));
    await click(host.querySelector('.cart-pill'));
    await click(document.querySelector('[role="dialog"] .guest-submit-button'));
    await act(async () => edit());
    if (!document.querySelector('[role="dialog"]')) await click(host.querySelector('.cart-pill'));
    await click(document.querySelector('[role="dialog"] .guest-submit-button'));
    return host;
  }

  it('note added after the send: the message is on the page, no jump to the status page', async () => {
    await lostSendThen(() =>
      useCartStore.setState({ items: [{ ...PIZZA_LINE, note: 'bez luka' }] as never })
    );
    expect(window.location.pathname).not.toBe('/poslato');
    expect(document.body.textContent).toContain(MESSAGES[lang]['order.earlierSent']);
  });

  it('pizza deleted, drink added: message on the page, the drink stays in the cart unsent', async () => {
    await lostSendThen(() => useCartStore.setState({ items: [DRINK_LINE] as never }));
    expect(window.location.pathname).not.toBe('/poslato');
    expect(document.body.textContent).toContain(MESSAGES[lang]['order.earlierSent']);
    expect(useCartStore.getState().items.map((i) => i.productId)).toEqual(['p2']);
    expect(api.post.mock.calls.filter(([u]) => u === '/orders')).toHaveLength(1);
  });
});
