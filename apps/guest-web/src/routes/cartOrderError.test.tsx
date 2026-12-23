/** @author Ald1n <https://ald1n.com> */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AxiosError } from 'axios';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: api }));

import { MenuPage } from './MenuPage';
import { useSessionStore } from '@/stores/session';
import { useCatalogStore } from '@/stores/catalog';
import { useCartStore } from '@/stores/cart';
import { LANGS, setLang, translate, type Lang } from '@/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function httpError(status: number, data: Record<string, unknown>) {
  return new AxiosError('x', 'ERR_BAD_REQUEST', undefined, undefined, { status, data } as never);
}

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

async function openCart() {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/meni']}>
        <Routes>
          <Route path="/meni" element={<MenuPage />} />
        </Routes>
      </MemoryRouter>
    );
  });
  await act(async () => {
    (host.querySelector('.cart-pill') as HTMLButtonElement).click();
  });
  return host;
}
const dialog = () => document.querySelector('[role="dialog"]') as HTMLElement;
const submit = () => dialog().querySelector('.guest-submit-button') as HTMLButtonElement;

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
  document.body.innerHTML = '';
  setLang('sr');
  api.get.mockImplementation(async (u: string) =>
    u.startsWith('/catalog/products') ? { data: [] } : []
  );
  useSessionStore.setState({ session });
  useCatalogStore.setState({
    categories: [{ id: 'c1', name: 'Jela', icon: null }] as never,
    products: [],
    loaded: true,
    isLoading: false,
    error: null,
    unavailable: false,
  });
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
    lastOrderId: null,
    error: null,
    errorKey: null,
    orderLocked: false,
    isSubmitting: false,
  });
});
afterEach(() => {
  act(() => roots.splice(0).forEach((r) => r.unmount()));
});

// The cart sheet's backdrop covers the page, so an error shown only on the page is invisible and
// the guest sees nothing happen after tapping "send".
describe('a failed send is explained inside the open cart', () => {
  it.each(LANGS)(
    'shows the licence/module refusal in the sheet and locks the button (%s)',
    async (lang: Lang) => {
      setLang(lang);
      api.post.mockRejectedValue(
        httpError(402, { code: 'subscription_expired', reason: 'expired' })
      );
      await openCart();
      await act(async () => submit().click());
      expect(dialog().textContent).toContain(translate(lang, 'unavailable.order'));
      expect(dialog().textContent).not.toMatch(/licen|pretplat|subscription/i);
      expect(submit().disabled).toBe(true);
      // One attempt only: the locked button cannot fire it again.
      await act(async () => submit().click());
      expect(api.post).toHaveBeenCalledTimes(1);
    }
  );

  it('keeps the explanation and the lock after the banner is dismissed', async () => {
    api.post.mockRejectedValue(httpError(402, { code: 'licence_blocked' }));
    await openCart();
    await act(async () => submit().click());
    await act(async () => (dialog().querySelector('.banner-dismiss') as HTMLButtonElement).click());
    expect(dialog().textContent).toContain(translate('sr', 'unavailable.order'));
    expect(submit().disabled).toBe(true);
  });

  it('shows an ordinary failure in the sheet without locking the button', async () => {
    api.post.mockRejectedValue(httpError(500, { message: 'boom' }));
    await openCart();
    await act(async () => submit().click());
    expect(dialog().querySelector('[role="alert"]')).not.toBeNull();
    expect(submit().disabled).toBe(false);
  });
});
