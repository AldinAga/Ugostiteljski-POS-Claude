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
import { LANGS, MESSAGES, setLang, type Lang } from '@/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function httpError(status: number, data: Record<string, unknown>) {
  return new AxiosError('x', 'ERR_BAD_REQUEST', undefined, undefined, { status, data } as never);
}

// What cloud-api sends (licence-refusal.ts, pinned by its guest.service and route-matrix specs).
const BLOCKED = httpError(402, {
  statusCode: 402,
  message: 'Usluga trenutno nije dostupna.',
  code: 'licence_blocked',
});
const EXPIRED = httpError(402, {
  statusCode: 402,
  message: 'Licenca je istekla.',
  code: 'subscription_expired',
  reason: 'expired',
});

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

// Words a guest must never read, in any of the three languages (licence, subscription, block).
const TECH_WORDS =
  /licen[cz]|pretplat|suspend|blokir|istek|subscription|expired|blocked|abonnement|lizenz|gesperrt|abgelaufen/i;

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
const text = (lang: Lang, key: keyof (typeof MESSAGES)['sr']) => MESSAGES[lang][key];

function catalogOk() {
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
}

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
  vi.spyOn(axios, 'post');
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
  useGuestRequestStore.getState().reset();
  useOrderStatusStore.getState().reset();
});
afterEach(() => {
  act(() => roots.splice(0).forEach((r) => r.unmount()));
  vi.restoreAllMocks();
});

describe.each(LANGS)('licence blocked, guest sees (%s)', (lang) => {
  beforeEach(() => setLang(lang));

  it('the scan: the neutral page in their language, nothing else', async () => {
    vi.mocked(axios.post).mockRejectedValue(BLOCKED);
    const host = await open('/t/qr-token');
    expect(host.querySelector('h1')?.textContent).toBe(text(lang, 'unavailable.title'));
    expect(host.textContent).toContain(text(lang, 'unavailable.body'));
    expect(host.textContent).not.toMatch(TECH_WORDS);
    expect(host.textContent).not.toContain(text(lang, 'redeem.failed'));
    expect(host.querySelector('.cart-pill')).toBeNull();
    expect(api.get).not.toHaveBeenCalled();
    // axe: one main landmark, or a screen reader finds no content region on this page.
    expect(host.querySelectorAll('main')).toHaveLength(1);
  });

  it('a session that is already open when the block starts: menu becomes the neutral page', async () => {
    useSessionStore.setState({ session: SESSION });
    api.get.mockRejectedValue(BLOCKED);
    const host = await open('/meni');
    expect(host.querySelector('[data-testid="unavailable-notice"]')).not.toBeNull();
    expect(host.querySelector('h1')?.textContent).toBe(text(lang, 'unavailable.title'));
    expect(host.textContent).not.toMatch(TECH_WORDS);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('the status of an order already sent: a plain sentence, not an error', async () => {
    useSessionStore.setState({ session: SESSION });
    useCartStore.setState({ lastOrderId: 'o1' });
    api.get.mockRejectedValue(BLOCKED);
    const host = await open('/poslato');
    expect(host.textContent).toContain(text(lang, 'unavailable.status'));
    expect(host.textContent).not.toMatch(TECH_WORDS);
    expect(host.querySelector('[role="status"]')).not.toBeNull();
    // The page stops asking: one status call, no retry loop.
    expect(api.get.mock.calls.filter(([u]) => String(u).includes('/status'))).toHaveLength(1);
  });
});

describe.each(LANGS)('licence expired, guest sees (%s)', (lang) => {
  beforeEach(() => {
    setLang(lang);
    vi.mocked(axios.post).mockResolvedValue({ data: SESSION } as never);
    catalogOk();
    api.post.mockRejectedValue(EXPIRED);
  });

  it('the menu stays readable', async () => {
    const host = await open('/t/qr-token');
    expect(window.location.pathname).toBe('/meni');
    expect(host.textContent).toContain('Pizza Margherita');
    expect(host.querySelector('[data-testid="unavailable-notice"]')).toBeNull();
    expect(host.textContent).not.toMatch(TECH_WORDS);
  });

  it('sending the order: plain refusal inside the cart, button locked, one request only', async () => {
    const host = await open('/t/qr-token');
    await act(async () => useCartStore.setState({ items: [PIZZA_LINE] as never }));
    await click(host.querySelector('.cart-pill'));
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const send = () => dialog.querySelector('.guest-submit-button') as HTMLButtonElement;
    await click(send());
    expect(dialog.textContent).toContain(text(lang, 'unavailable.order'));
    expect(dialog.textContent).not.toMatch(TECH_WORDS);
    expect(send().disabled).toBe(true);
    expect(window.location.pathname).toBe('/meni');
    await click(send());
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('calling the waiter and asking for the bill: each has its own plain refusal', async () => {
    const host = await open('/t/qr-token');
    const buttons = Array.from(host.querySelectorAll('.guest-request-button'));
    expect(buttons).toHaveLength(2);
    await click(buttons[0]);
    await click(buttons[1]);
    const errors = Array.from(host.querySelectorAll('.guest-request-error')).map(
      (e) => e.textContent
    );
    expect(errors).toEqual([
      text(lang, 'unavailable.callWaiter'),
      text(lang, 'unavailable.requestBill'),
    ]);
    expect(host.textContent).not.toMatch(TECH_WORDS);
  });

  it('the status of an order already sent keeps working', async () => {
    useSessionStore.setState({ session: SESSION });
    useCartStore.setState({ lastOrderId: 'o1' });
    api.get.mockImplementation(async (url: string) =>
      url.includes('/status')
        ? { orderId: 'o1', orderStatus: 'sent', itemCounts: { preparing: 1 } }
        : []
    );
    const host = await open('/poslato');
    expect(host.textContent).toContain(text(lang, 'orderStatus.step.preparing'));
    expect(host.textContent).not.toContain(text(lang, 'unavailable.status'));
    expect(host.textContent).not.toMatch(TECH_WORDS);
  });
});
