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

function httpError(status: number, data: Record<string, unknown>) {
  return new AxiosError('x', 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    data,
    headers: {},
  } as never);
}
const DRINK_LINE = {
  ...PIZZA_LINE,
  id: 'i2',
  productId: 'p2',
  productName: 'Sok',
  unitPriceMinor: 30000,
};
const TECH_WORDS = /licen[cz]|pretplat|suspend|blokir|subscription|blocked|lizenz|gesperrt/i;

describe.each(LANGS)(
  'old, revoked or foreign QR code, and a session that ends mid-order (%s)',
  (lang) => {
    beforeEach(() => setLang(lang));

    it('an old or foreign code (401): plain "not valid, scan again", nothing sent', async () => {
      vi.mocked(axios.post).mockRejectedValue(httpError(401, { message: 'Nevažeći QR kod.' }));
      const host = await open('/t/old-token');
      expect(host.textContent).toContain(MESSAGES[lang]['redeem.invalid']);
      expect(host.textContent).not.toContain(MESSAGES[lang]['redeem.failed']);
      expect(host.textContent).not.toMatch(TECH_WORDS);
      expect(host.querySelector('.cart-pill')).toBeNull();
      expect(api.get).not.toHaveBeenCalled();
      expect(api.post).not.toHaveBeenCalled();
    });

    it('a revoked table (404): "table not available, call the staff", nothing sent', async () => {
      vi.mocked(axios.post).mockRejectedValue(httpError(404, { message: 'Sto nije pronađen.' }));
      const host = await open('/t/revoked-token');
      expect(host.textContent).toContain(MESSAGES[lang]['redeem.tableUnavailable']);
      expect(api.get).not.toHaveBeenCalled();
      expect(api.post).not.toHaveBeenCalled();
    });

    it('session ends in the middle of an order (401): back to the scan screen, no order, no success', async () => {
      api.post.mockRejectedValue(httpError(401, { message: 'Unauthorized' }));
      const host = await open('/t/qr-token');
      await act(async () => useCartStore.setState({ items: [PIZZA_LINE] as never }));
      await click(host.querySelector('.cart-pill'));
      await click(document.querySelector('[role="dialog"] .guest-submit-button'));

      expect(api.post).toHaveBeenCalledTimes(1);
      expect(window.location.pathname).toBe('/');
      expect(document.body.textContent).toContain(MESSAGES[lang]['landing.scan']);
      expect(useSessionStore.getState().session).toBeNull();
      expect(useCartStore.getState().lastOrderId).toBeNull();
      expect(document.body.textContent).not.toMatch(TECH_WORDS);
    });

    it('table closed in the middle of an order (409): no success, nothing more is sent', async () => {
      api.post.mockRejectedValue(
        httpError(409, { statusCode: 409, message: 'Porudžbina je već zatvorena.' })
      );
      const host = await open('/t/qr-token');
      await act(async () => useCartStore.setState({ items: [PIZZA_LINE] as never }));
      await click(host.querySelector('.cart-pill'));
      await click(document.querySelector('[role="dialog"] .guest-submit-button'));

      expect(api.post).toHaveBeenCalledTimes(1);
      expect(window.location.pathname).not.toBe('/poslato');
      expect(useCartStore.getState().lastOrderId).toBeNull();
      expect(useCartStore.getState().items).toHaveLength(1);
      expect(document.body.textContent).not.toMatch(TECH_WORDS);
    });

    async function lostThen401(): Promise<{ sendKeys: () => Array<string | undefined> }> {
      let sends = 0;
      api.post.mockImplementation(async (url: string) => {
        if (url === '/orders') return { id: 'o1' };
        if (url.endsWith('/send-to-kitchen')) {
          sends += 1;
          if (sends === 1) throw new AxiosError('Network Error', 'ERR_NETWORK'); // went through, answer lost
          if (sends === 2) throw httpError(401, { message: 'Unauthorized' }); // session ended on the retry
        }
        return {};
      });
      const host = await open('/t/qr-token');
      await act(async () => useCartStore.setState({ items: [PIZZA_LINE] as never }));
      await click(host.querySelector('.cart-pill'));
      await click(document.querySelector('[role="dialog"] .guest-submit-button'));
      await click(document.querySelector('[role="dialog"] .guest-submit-button'));
      expect(window.location.pathname).toBe('/');
      expect(useSessionStore.getState().session).toBeNull();
      // Scan again: the page is rebuilt, the session comes back for the same table.
      act(() => roots.splice(0).forEach((r) => r.unmount()));
      document.body.innerHTML = '';
      return {
        sendKeys: () =>
          api.post.mock.calls
            .filter(([u]) => String(u).endsWith('/send-to-kitchen'))
            .map(
              ([, , c]) =>
                (c as { headers?: Record<string, string> } | undefined)?.headers?.[
                  'Idempotency-Key'
                ]
            ),
      };
    }

    it('lost answer, then 401, then a new scan: the SAME keys finish the order, nothing is cooked twice', async () => {
      const { sendKeys } = await lostThen401();
      const host = await open('/t/qr-token');
      expect(window.location.pathname).toBe('/meni');
      expect(useCartStore.getState().items).toHaveLength(1); // the cart came back
      await click(host.querySelector('.cart-pill'));
      await click(document.querySelector('[role="dialog"] .guest-submit-button'));

      const keys = sendKeys();
      expect(keys).toHaveLength(3);
      expect(new Set(keys).size).toBe(1);
      expect(api.post.mock.calls.filter(([u]) => u === '/orders')).toHaveLength(1);
      expect(useCartStore.getState().lastOrderId).toBe('o1');
    });

    it('after the re-scan the guest adds a drink: the earlier order is finished first, with its key', async () => {
      const { sendKeys } = await lostThen401();
      const host = await open('/t/qr-token');
      await act(async () =>
        useCartStore.setState({ items: [...useCartStore.getState().items, DRINK_LINE] as never })
      );
      await click(host.querySelector('.cart-pill'));
      await click(document.querySelector('[role="dialog"] .guest-submit-button'));

      const keys = sendKeys();
      expect(new Set(keys.slice(0, 3)).size).toBe(1); // the pizza order, replayed
      const pizzaAdds = api.post.mock.calls.filter(
        ([u, b]) => String(u).endsWith('/items') && (b as { productId: string }).productId === 'p1'
      );
      expect(pizzaAdds).toHaveLength(1); // the pizza is on one order only
      // Only the surplus (the drink) becomes a NEW order, after the old one was finished.
      const orders = api.post.mock.calls.filter(([u]) => u === '/orders');
      expect(orders).toHaveLength(2);
      const drinkAdds = api.post.mock.calls.filter(
        ([u, b]) => String(u).endsWith('/items') && (b as { productId: string }).productId === 'p2'
      );
      expect(drinkAdds).toHaveLength(1);
      expect(new Set(keys).size).toBe(2); // the old key, and one key for the new order
      expect(keys[3]).not.toBe(keys[0]);
    });
  }
);
