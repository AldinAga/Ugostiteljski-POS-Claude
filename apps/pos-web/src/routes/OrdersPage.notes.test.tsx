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

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The owner's report was "Domaća kafa" offering "Napomena za kuhinju" with food chips. A product
 * without modifiers is the common path: the tile opens QuantityModal, whose chips come from the
 * prepArea OrdersPage derives from the product. This pins that wiring, not just the modal.
 */
const product = (id: string, name: string, kitchenStation: string | null): Product => ({
  id,
  categoryId: 'cat-1',
  name,
  basePriceMinor: 19000,
  currency: 'RSD',
  isActive: true,
  displayOrder: 0,
  kitchenStation,
  modifierGroups: [],
});

const PRODUCTS = [
  product('p-kafa', 'Domaća kafa', 'Beverages'),
  product('p-plj', 'Pljeskavica', 'Kitchen'),
  product('p-voda', 'Kisela voda', null),
];

let host: HTMLDivElement;
let root: Root;

function chips(): string[] {
  return [...host.querySelectorAll('[role="dialog"] .item-chip')].map((b) => b.textContent ?? '');
}

async function tapProduct(name: string) {
  const tile = [...host.querySelectorAll<HTMLButtonElement>('.product-tile')].find((b) =>
    b.textContent?.includes(name)
  );
  if (!tile) throw new Error(`No product tile "${name}" in: ${host.textContent}`);
  await act(async () => {
    tile.click();
  });
}

describe('OrdersPage: the add-item note follows the product station', () => {
  beforeEach(async () => {
    useAuthStore.setState({
      user: { id: 'emp-1', tenantId: 't-1' } as never,
      isAuthenticated: true,
    });
    useCartStore.setState({ orderId: 'order-1', tableLabel: 'Sto 1', items: [] });
    useCatalogStore.setState({
      categories: [{ id: 'cat-1', name: 'Meni', displayOrder: 0, isActive: true }],
      products: PRODUCTS,
      loaded: true,
      isLoading: false,
      error: null,
      // The page fetches on mount; the catalog above is the one under test.
      fetchCatalog: async () => {},
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/orders']}>
          <OrdersPage />
        </MemoryRouter>
      );
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('Domaća kafa (Beverages) gets drink notes under "Napomena za šank"', async () => {
    await tapProduct('Domaća kafa');

    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Napomena za šank');
    expect(dialog?.textContent).not.toContain('Napomena za kuhinju');
    expect(chips()).toEqual(['Bez šećera', 'Sa mlekom', 'Bez leda', 'Sa limunom', 'Za poneti']);
  });

  it('a Kitchen product gets food notes under "Napomena za kuhinju"', async () => {
    await tapProduct('Pljeskavica');

    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('Napomena za kuhinju');
    expect(chips()).toEqual([
      'Bez luka',
      'Ljuto',
      'Blago',
      'Dobro pečeno',
      'Alergija',
      'Za poneti',
    ]);
  });

  it('a product with no station gets only the universal notes', async () => {
    await tapProduct('Kisela voda');

    expect(chips()).toEqual(['Alergija', 'Za poneti']);
  });
});
