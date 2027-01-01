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

const nameOf = (el: Element) => (el.getAttribute('aria-label') ?? el.textContent ?? '').trim();

describe.each(LANGS)('screen reader and focus on the guest pages (%s)', (lang) => {
  beforeEach(() => setLang(lang));

  it('every button on the menu and in the cart sheet has a name', async () => {
    const host = await open('/t/qr-token');
    await act(async () => useCartStore.setState({ items: [PIZZA_LINE] as never }));
    const before = Array.from(host.querySelectorAll('button'));
    expect(before.length).toBeGreaterThan(0);
    for (const button of before)
      expect(nameOf(button), button.outerHTML.slice(0, 120)).not.toBe('');

    await click(host.querySelector('.cart-pill'));
    const sheet = document.querySelector('[role="dialog"]') as HTMLElement;
    for (const button of Array.from(sheet.querySelectorAll('button')))
      expect(nameOf(button), button.outerHTML.slice(0, 120)).not.toBe('');
    // The sheet itself is named, or a screen reader says only "dialog".
    expect(sheet.getAttribute('aria-label') ?? sheet.getAttribute('aria-labelledby')).toBeTruthy();
  });

  it('closing the cart sheet gives focus back to the button that opened it', async () => {
    const host = await open('/t/qr-token');
    await act(async () => useCartStore.setState({ items: [PIZZA_LINE] as never }));
    const pill = host.querySelector('.cart-pill') as HTMLElement;
    pill.focus();
    await click(pill);
    expect(
      document.activeElement &&
        document.querySelector('[role="dialog"]')?.contains(document.activeElement)
    ).toBe(true);
    await act(async () => {
      document
        .querySelector('[role="dialog"]')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(pill);
  });

  it('a failed send is announced as an alert, in the page language', async () => {
    api.post.mockRejectedValue(new AxiosError('Network Error', 'ERR_NETWORK'));
    const host = await open('/t/qr-token');
    await act(async () => useCartStore.setState({ items: [PIZZA_LINE] as never }));
    await click(host.querySelector('.cart-pill'));
    await click(document.querySelector('[role="dialog"] .guest-submit-button'));
    const alert = document.querySelector('[role="dialog"] [role="alert"]');
    expect(alert?.textContent).toContain(MESSAGES[lang]['order.retry.network']);
  });

  it('a failed waiter call is announced as an alert', async () => {
    api.post.mockRejectedValue(new AxiosError('Network Error', 'ERR_NETWORK'));
    const host = await open('/t/qr-token');
    await click(host.querySelector('.guest-request-button'));
    expect(host.querySelector('.guest-request-error')?.getAttribute('role')).toBe('alert');
    expect(host.querySelector('.guest-request-error')?.textContent).toBeTruthy();
  });

  it('after the order is sent, the page change is announced: the heading takes focus', async () => {
    useSessionStore.setState({ session: SESSION as never });
    useCartStore.setState({ lastOrderId: 'o1' });
    api.get.mockImplementation(async (url: string) =>
      url.includes('/status')
        ? { orderId: 'o1', orderStatus: 'sent', itemCounts: { preparing: 1 } }
        : []
    );
    await open('/poslato');
    const active = document.activeElement as HTMLElement;
    expect(active.tagName).toBe('H1');
    expect(active.textContent).toBe(MESSAGES[lang]['confirm.title']);
  });
});
