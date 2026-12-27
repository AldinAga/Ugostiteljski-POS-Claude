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

/**
 * The two states licence-states.i18n.test.tsx does not run: GRACE (the licence ran out of period
 * but is inside grace_until, so the server answers everything like a valid one) and a venue that
 * has no module for the route (403 "Module '...'", the guard's own message, not a licence code).
 * Bodies are what cloud-api sends: licence-route-matrix.spec.ts pins GRACE as "every route
 * answers" and ModuleGuard throws ForbiddenException("Module '<name>' ...").
 */
function httpError(status: number, data: Record<string, unknown>) {
  return new AxiosError('x', 'ERR_BAD_REQUEST', undefined, undefined, { status, data } as never);
}
const NO_ORDERS = httpError(403, {
  statusCode: 403,
  message: "Module 'orders' is not enabled for this tenant",
});
const NO_CATALOG = httpError(403, {
  statusCode: 403,
  message: "Module 'catalog' is not enabled for this tenant",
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
const TECH_WORDS =
  /licen[cz]|pretplat|suspend|blokir|istek|grace|modul|module|subscription|expired|blocked|abonnement|lizenz|gesperrt|abgelaufen/i;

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
    if (url.includes('/status'))
      return { orderId: 'o1', orderStatus: 'sent', itemCounts: { preparing: 1 } };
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

describe.each(LANGS)('licence in grace, guest sees (%s)', (lang) => {
  beforeEach(() => {
    setLang(lang);
    vi.mocked(axios.post).mockResolvedValue({ data: SESSION } as never);
    catalogOk();
    api.post.mockImplementation(async (url: string) => {
      if (url === '/orders') return { id: 'o1' };
      if (url === '/guest/requests')
        return {
          id: 'r1',
          type: 'call_waiter',
          status: 'open',
          createdAt: new Date().toISOString(),
        };
      return {};
    });
  });

  it('is the same as a valid licence: menu, no notice, no licence wording anywhere', async () => {
    const host = await open('/t/qr-token');
    expect(window.location.pathname).toBe('/meni');
    expect(host.textContent).toContain('Pizza Margherita');
    expect(host.querySelector('[data-testid="unavailable-notice"]')).toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).not.toMatch(TECH_WORDS);
  });

  it('the order goes through to the kitchen and the guest lands on the status page', async () => {
    const host = await open('/t/qr-token');
    await act(async () => useCartStore.setState({ items: [PIZZA_LINE] as never }));
    await click(host.querySelector('.cart-pill'));
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    await click(dialog.querySelector('.guest-submit-button'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(api.post.mock.calls.map(([u]) => u)).toContain('/orders');
    expect(window.location.pathname).toBe('/poslato');
    expect(document.body.textContent).not.toMatch(TECH_WORDS);
    expect(document.body.textContent).not.toContain(text(lang, 'unavailable.order'));
  });

  it('the waiter call is accepted, with no refusal text', async () => {
    const host = await open('/t/qr-token');
    await click(host.querySelectorAll('.guest-request-button')[0]);
    expect(api.post.mock.calls.map(([u]) => u)).toContain('/guest/requests');
    expect(host.querySelector('.guest-request-error')).toBeNull();
    expect(host.textContent).not.toContain(text(lang, 'unavailable.callWaiter'));
  });
});

describe.each(LANGS)('venue without the catalog module, guest sees (%s)', (lang) => {
  beforeEach(() => setLang(lang));

  it('the scan lands on the neutral page: no menu, no module wording', async () => {
    vi.mocked(axios.post).mockResolvedValue({ data: SESSION } as never);
    api.get.mockRejectedValue(NO_CATALOG);
    const host = await open('/t/qr-token');
    expect(host.querySelector('h1')?.textContent).toBe(text(lang, 'unavailable.title'));
    expect(host.textContent).toContain(text(lang, 'unavailable.body'));
    expect(host.textContent).not.toMatch(TECH_WORDS);
    expect(host.querySelector('.cart-pill')).toBeNull();
    expect(host.querySelectorAll('main')).toHaveLength(1);
  });
});

describe.each(LANGS)('venue without the orders module, guest sees (%s)', (lang) => {
  beforeEach(() => {
    setLang(lang);
    vi.mocked(axios.post).mockResolvedValue({ data: SESSION } as never);
    catalogOk();
    api.post.mockRejectedValue(NO_ORDERS);
  });

  it('the menu is still readable (the catalog module is on)', async () => {
    const host = await open('/t/qr-token');
    expect(host.textContent).toContain('Pizza Margherita');
    expect(host.querySelector('[data-testid="unavailable-notice"]')).toBeNull();
  });

  it('sending the order: plain refusal in the cart, button locked, one request', async () => {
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

  it('waiter call and bill: each gets its own plain refusal', async () => {
    const host = await open('/t/qr-token');
    const buttons = Array.from(host.querySelectorAll('.guest-request-button'));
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

  it('the status of an order already sent: a plain sentence, one call, no retry loop', async () => {
    useSessionStore.setState({ session: SESSION });
    useCartStore.setState({ lastOrderId: 'o1' });
    api.get.mockRejectedValue(NO_ORDERS);
    const host = await open('/poslato');
    expect(host.textContent).toContain(text(lang, 'unavailable.status'));
    expect(host.textContent).not.toMatch(TECH_WORDS);
    expect(api.get.mock.calls.filter(([u]) => String(u).includes('/status'))).toHaveLength(1);
  });
});
