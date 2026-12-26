/** @author Ald1n <https://ald1n.com> */
import { describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { MenuPage } from './MenuPage';
import { useSessionStore } from '@/stores/session';
import { useCatalogStore, type Product } from '@/stores/catalog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function product(id: string, categoryId: string): Product {
  return {
    id,
    categoryId,
    name: `Jelo ${id}`,
    basePriceMinor: 10000,
    currency: 'RSD',
    isActive: true,
    displayOrder: 0,
  };
}

describe('MenuPage first paint', () => {
  it('never puts another category into the DOM, not even for one frame', () => {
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
      categories: [
        { id: 'c1', name: 'Pica', displayOrder: 0, isActive: true },
        { id: 'c2', name: 'Jela', displayOrder: 1, isActive: true },
      ] as never,
      products: [product('a', 'c1'), product('b', 'c2'), product('c', 'c2')],
      loaded: true,
      isLoading: false,
      // The mount effect calls this; a real call would hit the network.
      fetchCatalog: async () => {},
    });

    const host = document.createElement('div');
    // Records every node ever added: a final-DOM check cannot see a product that was rendered
    // for one frame and removed again, which is exactly the shift Lighthouse measured (CLS 0.48,
    // ~920 kB of images) when the default category was set from an effect.
    const observer = new MutationObserver(() => {});
    observer.observe(host, { childList: true, subtree: true });
    const root = createRoot(host);
    act(() =>
      root.render(
        <MemoryRouter>
          <MenuPage />
        </MemoryRouter>
      )
    );

    const everAdded = observer
      .takeRecords()
      .flatMap((r) => Array.from(r.addedNodes))
      .map((n) => n.textContent ?? '')
      .join('|');
    observer.disconnect();

    expect(everAdded).toContain('Jelo a');
    expect(everAdded).not.toContain('Jelo b');
    expect(everAdded).not.toContain('Jelo c');
    act(() => root.unmount());
  });
});
