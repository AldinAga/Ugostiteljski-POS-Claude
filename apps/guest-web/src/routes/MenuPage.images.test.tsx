/** @author Ald1n <https://ald1n.com> */
import { describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { MenuPage } from './MenuPage';
import { useSessionStore } from '@/stores/session';
import { useCatalogStore, type Product } from '@/stores/catalog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const products: Product[] = Array.from({ length: 8 }, (_, i) => ({
  id: `p${i}`,
  categoryId: 'c1',
  name: `Jelo ${i}`,
  basePriceMinor: 10000,
  currency: 'RSD',
  isActive: true,
  displayOrder: i,
  imageUrl: `/menu/${i}.webp`,
}));

// Lighthouse measured the first card photo as LCP with loading="lazy": the browser held it back
// until layout, 1.4 s of resource load delay (menu performance 54-91 across three runs).
describe('menu photos above the fold', () => {
  it('loads the first row eagerly (first one high priority) and the rest lazily', () => {
    useSessionStore.setState({
      session: {
        accessToken: 't',
        tenantId: 'ten',
        locationId: 'loc',
        currency: 'RSD',
        tableId: 'tab',
        tableLabel: 'Sto 1',
        employeeId: 'emp',
      },
    });
    useCatalogStore.setState({
      categories: [{ id: 'c1', name: 'Jela', displayOrder: 0, isActive: true }] as never,
      products,
      loaded: true,
      isLoading: false,
      fetchCatalog: async () => {},
    });
    const host = document.createElement('div');
    const root = createRoot(host);
    act(() =>
      root.render(
        <MemoryRouter>
          <MenuPage />
        </MemoryRouter>
      )
    );
    const imgs = Array.from(host.querySelectorAll<HTMLImageElement>('.product-card-image img'));
    expect(imgs).toHaveLength(8);
    expect(imgs.slice(0, 4).map((i) => i.getAttribute('loading'))).toEqual([
      null,
      null,
      null,
      null,
    ]);
    expect(imgs[0].getAttribute('fetchpriority')).toBe('high');
    expect(imgs.slice(4).every((i) => i.getAttribute('loading') === 'lazy')).toBe(true);
    act(() => root.unmount());
  });
});
