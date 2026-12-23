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
import { translate, setLang } from '@/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function httpError(status: number, data: Record<string, unknown>) {
  return new AxiosError('x', 'ERR_BAD_REQUEST', undefined, undefined, { status, data } as never);
}

// Bodies copied from cloud-api (modules/licence/licence-refusal.ts, pinned by guest.service.spec.ts
// and licence-route-matrix.spec.ts). Blocked or no licence: the QR scan itself is refused with a
// 402 and NO reason. Genuine expiry: the scan works, the menu and request lists are readable, and
// every route that starts new work answers 402 subscription_expired with reason 'expired'.
const SERVER_BLOCKED_ON_SCAN = {
  statusCode: 402,
  message: 'Usluga trenutno nije dostupna.',
  code: 'licence_blocked',
};
const SERVER_EXPIRED_ON_WRITE = {
  statusCode: 402,
  message: 'Licenca je istekla.',
  code: 'subscription_expired',
  reason: 'expired',
};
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

async function scanQr() {
  window.history.pushState({}, '', '/t/qr-token');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<App />);
  });
  // Let the redeem promise, the redirect and the catalog load settle.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  return host;
}

const click = (el: Element | null) => act(async () => (el as HTMLElement).click());

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
  vi.spyOn(axios, 'post');
  document.body.innerHTML = '';
  sessionStorage.clear();
  setLang('sr');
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

describe('guest journey: blocked licence', () => {
  it('scan -> neutral "not available" page; no menu, no cart, no word about the licence', async () => {
    vi.mocked(axios.post).mockRejectedValue(httpError(402, SERVER_BLOCKED_ON_SCAN));
    const host = await scanQr();

    expect(window.location.pathname).toBe('/t/qr-token');
    expect(host.querySelector('[data-testid="unavailable-notice"]')).not.toBeNull();
    expect(host.querySelector('h1')?.textContent).toBe(translate('sr', 'unavailable.title'));
    expect(host.textContent).not.toMatch(/licen|pretplat|subscription|usluga trenutno/i);
    expect(host.textContent).not.toContain(translate('sr', 'redeem.failed'));
    expect(host.querySelector('.cart-pill')).toBeNull();
    expect(useSessionStore.getState().session).toBeNull();
    expect(api.get).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });
});

describe('guest journey: genuinely expired licence', () => {
  beforeEach(() => {
    vi.mocked(axios.post).mockResolvedValue({ data: SESSION } as never);
    api.post.mockRejectedValue(httpError(402, SERVER_EXPIRED_ON_WRITE));
  });

  async function openCartWithPizza(host: HTMLElement) {
    await act(async () => {
      useCartStore.setState({ items: [PIZZA_LINE] as never });
    });
    await click(host.querySelector('.cart-pill'));
    return document.querySelector('[role="dialog"]') as HTMLElement;
  }

  it('scan -> menu stays readable -> ordering is refused with a plain message and locks', async () => {
    const host = await scanQr();

    expect(window.location.pathname).toBe('/meni');
    expect(host.textContent).toContain('Pizza Margherita');
    expect(host.querySelector('[data-testid="unavailable-notice"]')).toBeNull();

    const dialog = await openCartWithPizza(host);
    const send = () => dialog.querySelector('.guest-submit-button') as HTMLButtonElement;
    await click(send());

    expect(api.post).toHaveBeenCalledTimes(1);
    expect(dialog.textContent).toContain(translate('sr', 'unavailable.order'));
    expect(dialog.textContent).not.toMatch(/licen|pretplat|subscription/i);
    expect(send().disabled).toBe(true);
    // The order did not go anywhere, so the guest is not taken to "sent".
    expect(window.location.pathname).toBe('/meni');
    await click(send());
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('calling the waiter is refused with its own plain message', async () => {
    const host = await scanQr();
    const callWaiter = Array.from(host.querySelectorAll('.guest-request-button')).find((b) =>
      b.textContent?.includes(translate('sr', 'request.callWaiter'))
    );
    expect(callWaiter).toBeDefined();
    await click(callWaiter!);

    const alert = host.querySelector('.guest-request-error[role="alert"]');
    expect(alert?.textContent).toBe(translate('sr', 'unavailable.callWaiter'));
    expect(host.textContent).not.toMatch(/licen|pretplat|subscription/i);
  });
});
