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

function httpError(status: number, data: Record<string, unknown>) {
  return new AxiosError('x', 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    data,
    headers: {},
  } as never);
}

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
// A Serbian sentence from the server must not reach an English or German page.
const SERVER_SR = 'Porudžbina je već zatvorena.';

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
  // A test that leaves a request hanging or a cooldown running must not lock the next one.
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

async function openCart() {
  const host = await open('/t/qr-token');
  await act(async () => useCartStore.setState({ items: [PIZZA_LINE] as never }));
  await click(host.querySelector('.cart-pill'));
  const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
  const send = () => dialog.querySelector('.guest-submit-button') as HTMLButtonElement;
  return { dialog, send };
}

describe.each(LANGS)('sending the order fails, guest sees (%s)', (lang) => {
  beforeEach(() => setLang(lang));

  it('409 (order already closed): the generic sentence, never the Serbian server text, no fake success', async () => {
    api.post.mockRejectedValue(httpError(409, { statusCode: 409, message: SERVER_SR }));
    const { dialog, send } = await openCart();
    await click(send());
    // Serbian pages show the server's own Serbian sentence; EN/DE get the generic text instead.
    if (lang === 'sr') {
      expect(dialog.textContent).toContain(SERVER_SR);
    } else {
      expect(dialog.textContent).toContain(MESSAGES[lang]['cart.submitFailed']);
      expect(dialog.textContent).not.toContain(SERVER_SR);
    }
    expect(window.location.pathname).toBe('/meni');
    expect(useCartStore.getState().lastOrderId).toBeNull();
    // The cart stays, and the guest may try again.
    expect(useCartStore.getState().items).toHaveLength(1);
    expect(send().disabled).toBe(false);
  });

  it('429: the rate-limit sentence in this language, button locked, one request', async () => {
    api.post.mockRejectedValue(httpError(429, { statusCode: 429 }));
    const { dialog, send } = await openCart();
    await click(send());
    expect(dialog.textContent).toContain(MESSAGES[lang]['order.retry.rateLimited']);
    expect(send().disabled).toBe(true);
    await click(send());
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/meni');
  });

  it('lost connection: says a retry is safe, keeps the cart, is never "sent"', async () => {
    api.post.mockRejectedValue(new AxiosError('Network Error', 'ERR_NETWORK'));
    const { dialog, send } = await openCart();
    await click(send());
    expect(dialog.textContent).toContain(MESSAGES[lang]['order.retry.network']);
    expect(window.location.pathname).toBe('/meni');
    expect(useCartStore.getState().lastOrderId).toBeNull();
    expect(useCartStore.getState().items).toHaveLength(1);
    expect(send().disabled).toBe(false);
  });

  it('a double tap while the first request is in flight sends one request', async () => {
    api.post.mockReturnValue(new Promise(() => {}));
    const { send } = await openCart();
    await click(send());
    await click(send());
    expect(api.post).toHaveBeenCalledTimes(1);
  });
});
