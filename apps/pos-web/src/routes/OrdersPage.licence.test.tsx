import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

const cloud = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const gateway = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: cloud }));
vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));

import { OrdersPage } from './OrdersPage';
import { useAuthStore, useCartStore, useCatalogStore, type Product } from '@/stores';
import { useLicenceLockStore } from '@/stores/licenceLock';
import { licenceLockMessage } from '@/utils/licenceLock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Owner's decision (2026-12-22): with the licence suspended or cancelled the till still takes
 * payment for open bills, but opens no new bill and adds no item. The product tiles are the way
 * in to both, so they are what this pins, and that "Naplati" stays.
 */
const PRODUCT: Product = {
  id: 'p-kafa',
  categoryId: 'cat-1',
  name: 'Domaća kafa',
  basePriceMinor: 19000,
  currency: 'RSD',
  isActive: true,
  displayOrder: 0,
  modifierGroups: [],
};

let host: HTMLDivElement;
let root: Root;

const tiles = () => [...host.querySelectorAll<HTMLButtonElement>('.product-tile')];
const button = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
    b.textContent?.includes(label)
  );

async function mount() {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/orders']}>
        <OrdersPage />
      </MemoryRouter>
    );
  });
}

beforeEach(() => {
  cloud.get.mockReset();
  gateway.post.mockReset();
  useLicenceLockStore.getState().clear();
  useAuthStore.setState({ user: { id: 'emp-1', tenantId: 't-1' } as never, isAuthenticated: true });
  useCartStore.setState({
    orderId: 'order-1',
    status: 'open',
    tableLabel: 'Sto 1',
    error: null,
    items: [
      {
        id: 'i1',
        productId: 'p-kafa',
        productName: 'Domaća kafa',
        quantity: 1,
        unitPriceMinor: 19000,
        lineTotalMinor: 19000,
        status: 'sent',
        modifiers: [],
        note: null,
      },
    ],
  });
  useCatalogStore.setState({
    categories: [{ id: 'cat-1', name: 'Meni', displayOrder: 0, isActive: true }],
    products: [PRODUCT],
    loaded: true,
    isLoading: false,
    error: null,
    fetchCatalog: async () => {},
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useLicenceLockStore.getState().clear();
});

describe('OrdersPage under a locked licence', () => {
  it('lets a product be added, with no banner, while nothing is locked', async () => {
    await mount();

    expect(host.querySelector('[data-testid="licence-lock-banner"]')).toBeNull();
    expect(tiles()[0].disabled).toBe(false);
  });

  it('says a licence refusal once: the dialog closes and only the banner keeps the message', async () => {
    await mount();
    // The lock arrives while the quantity dialog is open: the cart reports it exactly as the real
    // store does (the lock into the licence store, its message as the cart error).
    useCartStore.setState({
      addProduct: async () => {
        useLicenceLockStore.getState().report({
          isAxiosError: true,
          response: { status: 423, data: { error: 'Locked', reasonCode: 'ENTITLEMENT_SUSPENDED' } },
        });
        const lock = useLicenceLockStore.getState().lock;
        useCartStore.setState({ error: lock ? licenceLockMessage(lock) : null });
        return false;
      },
    });
    await act(async () => {
      tiles()[0].click();
    });
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

    await act(async () => {
      [...document.body.querySelectorAll('button')]
        .find((b) => b.textContent?.startsWith('Dodaj ('))
        ?.click();
    });

    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    const message = licenceLockMessage(useLicenceLockStore.getState().lock!);
    expect(host.textContent?.split(message).length).toBe(2); // exactly one occurrence
    expect(host.querySelector('[data-testid="licence-lock-banner"]')?.textContent).toContain(
      message
    );
    expect(useCartStore.getState().error).toBeNull();
  });

  it('keeps the dialog open for a failure that is not a licence refusal', async () => {
    await mount();
    useCartStore.setState({
      addProduct: async () => {
        useCartStore.setState({ error: 'Mreža nije dostupna.' });
        return false;
      },
    });
    await act(async () => {
      tiles()[0].click();
    });
    await act(async () => {
      [...document.body.querySelectorAll('button')]
        .find((b) => b.textContent?.startsWith('Dodaj ('))
        ?.click();
    });

    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.body.textContent).toContain('Mreža nije dostupna.');
  });

  it('keeps the dialog open for a network error even while a licence lock is already active', async () => {
    await mount();
    await act(async () => {
      tiles()[0].click();
    });
    // The lock is already on (another call reported it) when this add fails for another reason.
    await act(async () => {
      useLicenceLockStore.getState().report({
        isAxiosError: true,
        response: { status: 423, data: { error: 'Locked', reasonCode: 'ENTITLEMENT_SUSPENDED' } },
      });
    });
    useCartStore.setState({
      addProduct: async () => {
        useCartStore.setState({ error: 'Mreža nije dostupna.' });
        return false;
      },
    });
    await act(async () => {
      [...document.body.querySelectorAll('button')]
        .find((b) => b.textContent?.startsWith('Dodaj ('))
        ?.click();
    });

    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.body.textContent).toContain('Mreža nije dostupna.');
  });

  it('closes the product tiles, says why, and keeps "Naplati" for the open bill', async () => {
    useLicenceLockStore.getState().report({
      isAxiosError: true,
      response: { status: 402, data: { code: 'licence_blocked', reason: 'cancelled' } },
    });
    await mount();

    expect(tiles().every((t) => t.disabled)).toBe(true);
    const banner = host.querySelector('[data-testid="licence-lock-banner"]');
    expect(banner?.textContent).toContain('Licenca je blokirana');
    expect(banner?.textContent).toContain('naplatiti');
    expect(button('Naplati')?.disabled).toBe(false);
  });

  it.each([
    ['suspended', 'licence_blocked', 'suspendovana'],
    ['expired', 'subscription_expired', 'istekla'],
  ])('explains a closed tile on the tile itself for a %s licence', async (reason, code, word) => {
    useLicenceLockStore.getState().report({
      isAxiosError: true,
      response: { status: 402, data: { code, reason } },
    });
    await mount();

    const tile = tiles()[0];
    expect(tile.disabled).toBe(true);
    expect(tile.title).toContain(word);
    expect(tile.title).toContain('Novi artikli nisu dostupni');
    // The description points at text that exists: the banner's message.
    const target = host.querySelector(`#${tile.getAttribute('aria-describedby')}`);
    expect(target?.textContent).toContain(word);
  });

  it('leaves an open tile without a lock explanation', async () => {
    await mount();
    expect(tiles()[0].title).toBe('');
    expect(tiles()[0].hasAttribute('aria-describedby')).toBe(false);
  });

  it('asks the gateway, not the cloud, to lift a gateway lock, and only its own answer lifts it', async () => {
    useLicenceLockStore.getState().report({
      isAxiosError: true,
      response: { status: 423, data: { error: 'Locked', reasonCode: 'EXPIRED' } },
    });
    await mount();
    expect(tiles()[0].disabled).toBe(true);

    // The cloud being fine does not unlock the gateway: still locked while the gateway says so.
    cloud.get.mockResolvedValue({ state: 'VALID', reason: null });
    gateway.post.mockResolvedValueOnce({ hardLock: { isLocked: true } });
    await act(async () => {
      button('Proveri ponovo')?.click();
    });
    expect(gateway.post).toHaveBeenCalledWith('/api/entitlement/refresh');
    expect(cloud.get).not.toHaveBeenCalledWith('/licence/status');
    expect(tiles()[0].disabled).toBe(true);

    gateway.post.mockResolvedValueOnce({ hardLock: { isLocked: false } });
    await act(async () => {
      button('Proveri ponovo')?.click();
    });
    expect(tiles()[0].disabled).toBe(false);
    expect(host.querySelector('[data-testid="licence-lock-banner"]')).toBeNull();
  });

  it('keeps a gateway lock on when the refresh says nothing about it, or is throttled', async () => {
    useLicenceLockStore.getState().report({
      isAxiosError: true,
      response: { status: 423, data: { error: 'Locked' } },
    });
    await mount();

    // An answer with no hardLock (an older gateway, an error body) must not count as unlocked.
    gateway.post.mockResolvedValueOnce({});
    await act(async () => {
      button('Proveri ponovo')?.click();
    });
    expect(tiles()[0].disabled).toBe(true);

    // 429: the refresh is throttled, nothing was re-evaluated.
    gateway.post.mockRejectedValueOnce({ isAxiosError: true, response: { status: 429, data: {} } });
    await act(async () => {
      button('Proveri ponovo')?.click();
    });
    expect(tiles()[0].disabled).toBe(true);
    expect(host.querySelector('[data-testid="licence-lock-banner"]')).not.toBeNull();

    gateway.post.mockResolvedValueOnce({ hardLock: { isLocked: false } });
    await act(async () => {
      button('Proveri ponovo')?.click();
    });
    expect(tiles()[0].disabled).toBe(false);
  });

  it('does not let the cloud lifting hide a gateway lock that is still on', async () => {
    const refused = (status: number, data: unknown) => ({
      isAxiosError: true,
      response: { status, data },
    });
    useLicenceLockStore.getState().report(refused(423, { error: 'Locked' }));
    useLicenceLockStore.getState().report(refused(402, { code: 'licence_blocked' }));
    await mount();

    cloud.get.mockResolvedValue({ state: 'VALID', reason: null });
    gateway.post.mockResolvedValue({ hardLock: { isLocked: true } });
    await act(async () => {
      button('Proveri ponovo')?.click();
    });

    // The cloud side lifted, the gateway's did not: still closed, and the gateway's own say stays.
    expect(useLicenceLockStore.getState().cloud).toBeNull();
    expect(useLicenceLockStore.getState().gateway).not.toBeNull();
    expect(tiles()[0].disabled).toBe(true);
    expect(host.querySelector('[data-testid="licence-lock-banner"]')).not.toBeNull();
  });

  it('opens the tiles again once "Proveri ponovo" finds the licence usable', async () => {
    useLicenceLockStore.getState().report({
      isAxiosError: true,
      response: { status: 402, data: { code: 'subscription_expired', reason: 'expired' } },
    });
    await mount();
    expect(tiles()[0].disabled).toBe(true);

    cloud.get.mockResolvedValueOnce({ state: 'EXPIRED', reason: 'expired' });
    await act(async () => {
      button('Proveri ponovo')?.click();
    });
    expect(cloud.get).toHaveBeenCalledWith('/licence/status');
    expect(tiles()[0].disabled).toBe(true);

    cloud.get.mockResolvedValueOnce({ state: 'VALID', reason: null });
    await act(async () => {
      button('Proveri ponovo')?.click();
    });
    expect(tiles()[0].disabled).toBe(false);
    expect(host.querySelector('[data-testid="licence-lock-banner"]')).toBeNull();
  });
});
