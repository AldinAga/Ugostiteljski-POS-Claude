/** @author Ald1n <https://ald1n.com> */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AxiosError } from 'axios';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: api }));

import { MenuPage } from './MenuPage';
import { ConfirmationPage } from './ConfirmationPage';
import { isServiceUnavailable } from '@/api/unavailable';
import { useSessionStore } from '@/stores/session';
import { useCatalogStore } from '@/stores/catalog';
import { useCartStore } from '@/stores/cart';
import { useOrderStatusStore } from '@/orderStatus/orderStatus';
import { LANGS, MESSAGES, setLang, translate, type Lang } from '@/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function httpError(status: number, data: Record<string, unknown>) {
  return new AxiosError('x', 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    data,
  } as never);
}
// What cloud-api really sends (LicenceGuard / ModuleGuard through ErrorFilter).
const LICENCE_EXPIRED = httpError(402, {
  statusCode: 402,
  message: 'Licenca je istekla ili suspendovana.',
  code: 'subscription_expired',
});
const MODULE_OFF = httpError(403, {
  statusCode: 403,
  message: "Module 'catalog' is disabled for this tenant",
  error: 'Forbidden',
});

const session = {
  accessToken: 't',
  tenantId: 'ten',
  locationId: 'loc',
  currency: 'RSD',
  tableId: 'tab',
  tableLabel: 'Sto 1',
  employeeId: 'emp',
};

const roots: Array<{ unmount: () => void }> = [];

async function mount(path: string) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/meni" element={<MenuPage />} />
          <Route path="/poslato" element={<ConfirmationPage />} />
        </Routes>
      </MemoryRouter>
    );
  });
  return { host, root };
}

afterEach(() => {
  // Unmounting stops earlier tests' status polling, so call counts stay per-test.
  act(() => roots.splice(0).forEach((r) => r.unmount()));
});

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
  document.body.innerHTML = '';
  setLang('sr');
  useSessionStore.setState({ session });
  useCatalogStore.setState({
    categories: [],
    products: [],
    loaded: false,
    isLoading: false,
    error: null,
    unavailable: false,
  });
  useCartStore.setState({ items: [], lastOrderId: null, error: null, isSubmitting: false });
  useOrderStatusStore.getState().reset();
});

describe('isServiceUnavailable', () => {
  it('recognises what the server sends and nothing else', () => {
    expect(isServiceUnavailable(LICENCE_EXPIRED)).toBe(true);
    expect(isServiceUnavailable(httpError(402, { code: 'no_entitlement' }))).toBe(true);
    expect(isServiceUnavailable(MODULE_OFF)).toBe(true);
    expect(
      isServiceUnavailable(httpError(403, { message: "Module 'orders' is not entitled" }))
    ).toBe(true);
    expect(isServiceUnavailable(httpError(403, { message: 'Forbidden resource' }))).toBe(false);
    // Licence contract: a client that does not know a 402 code treats it as a block.
    expect(isServiceUnavailable(httpError(402, { code: 'something_else' }))).toBe(true);
    expect(
      isServiceUnavailable(httpError(402, { code: 'licence_blocked', reason: 'suspended' }))
    ).toBe(true);
    expect(isServiceUnavailable(httpError(500, { message: "Module 'x'" }))).toBe(false);
    expect(isServiceUnavailable(new Error('boom'))).toBe(false);
  });
});

describe('menu unavailable', () => {
  it.each(LANGS)(
    'shows the full-page notice in %s, not the generic error or a blank page',
    async (lang: Lang) => {
      setLang(lang);
      api.get.mockRejectedValue(lang === 'en' ? LICENCE_EXPIRED : MODULE_OFF);
      const { host } = await mount('/meni');

      expect(host.querySelector('h1')?.textContent).toBe(translate(lang, 'unavailable.title'));
      expect(host.textContent).toContain(translate(lang, 'unavailable.body'));
      expect(host.textContent).not.toContain(translate(lang, 'menu.loadFailed'));
      expect(host.querySelector('[role="alert"]')).toBeNull();
      expect(document.activeElement).toBe(host.querySelector('h1'));
      // No retry loop: one catalog attempt (two parallel calls), nothing more.
      const catalogCalls = api.get.mock.calls.filter(([u]) => String(u).startsWith('/catalog/'));
      expect(catalogCalls).toHaveLength(2);
    }
  );

  it('a plain failure still gets the generic retry banner', async () => {
    api.get.mockRejectedValue(httpError(500, { message: 'boom' }));
    const { host } = await mount('/meni');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      translate('sr', 'menu.loadFailed')
    );
    expect(host.querySelector('[data-testid="unavailable-notice"]')).toBeNull();
  });
});

describe('order status while the menu is unavailable', () => {
  it('still shows the existing order status', async () => {
    useCartStore.setState({ lastOrderId: 'o1' });
    // The guest comes back to /meni after an earlier failed load: the flag is already set.
    useCatalogStore.setState({ unavailable: true });
    api.get.mockImplementation(async (url: string) => {
      if (url === '/guest/orders/o1/status') {
        return { orderId: 'o1', orderStatus: 'sent', itemCounts: { preparing: 1 } };
      }
      throw MODULE_OFF;
    });
    const { host } = await mount('/meni');
    expect(host.querySelector('.order-status')).not.toBeNull();
    expect(host.textContent).toContain(translate('sr', 'orderStatus.step.preparing'));
    expect(host.querySelector('[data-testid="unavailable-notice"]')).toBeNull();
  });

  it.each(LANGS)(
    'says so once in %s, as role=status, when status is refused too',
    async (lang: Lang) => {
      setLang(lang);
      useCartStore.setState({ lastOrderId: 'o1' });
      api.get.mockRejectedValue(LICENCE_EXPIRED);
      const { host } = await mount('/poslato');
      const note = host.querySelector('[role="status"]');
      expect(note?.textContent).toBe(translate(lang, 'unavailable.status'));
      expect(host.querySelector('[role="alert"]')).toBeNull();
      // Polling stopped. Only status calls count: the request bar on this page also reads /guest/requests once.
      const statusCalls = api.get.mock.calls.filter(([url]) => String(url).includes('/status'));
      expect(statusCalls).toHaveLength(1);
    }
  );
});

describe('sending an order while unavailable', () => {
  it.each(LANGS)('gives the clear message in %s and does not retry', async (lang: Lang) => {
    setLang(lang);
    useCartStore.setState({
      items: [
        {
          id: 'i1',
          productId: 'p1',
          productName: 'Pizza',
          quantity: 1,
          unitPriceMinor: 1000,
          modifiers: [],
          note: '',
        },
      ] as never,
    });
    api.post.mockRejectedValue(MODULE_OFF);
    await act(async () => {
      await useCartStore.getState().submitOrder();
    });
    expect(useCartStore.getState().error).toBe(translate(lang, 'unavailable.order'));
    expect(useCartStore.getState().error).not.toBe(translate(lang, 'cart.submitFailed'));
    expect(api.post).toHaveBeenCalledTimes(1);
  });
});

describe('message tables', () => {
  it('every unavailable.* key has text in every language', () => {
    for (const lang of LANGS) {
      for (const k of ['title', 'body', 'order', 'status']) {
        const text = (MESSAGES[lang] as Record<string, string>)[`unavailable.${k}`];
        expect((text ?? '').trim(), `${lang}:${k}`).not.toBe('');
      }
    }
  });
});
