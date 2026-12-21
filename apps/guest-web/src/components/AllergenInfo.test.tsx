import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { AllergenInfo } from './AllergenInfo';
import { MenuPage } from '@/routes/MenuPage';
import { setLang } from '@/i18n';
import { useSessionStore, type GuestSession } from '@/stores/session';
import { useCatalogStore, type Product } from '@/stores/catalog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const base: Product = {
  id: 'p1',
  categoryId: 'c1',
  name: 'Jelo',
  basePriceMinor: 1000,
  currency: 'RSD',
  isActive: true,
  displayOrder: 0,
};

function mount(node: React.ReactNode) {
  const host = document.createElement('div');
  const root = createRoot(host);
  act(() => root.render(node));
  return { host, unmount: () => act(() => root.unmount()) };
}

beforeEach(() => setLang('sr'));
afterEach(() => setLang('sr'));

describe('AllergenInfo', () => {
  it('undeclared dish with an empty list says unknown and never "contains none"', () => {
    const { host } = mount(
      <AllergenInfo product={{ ...base, allergens: [], allergensDeclared: false }} />
    );
    expect(host.textContent).toContain('Alergeni: nepoznato');
    expect(host.textContent).not.toContain('ne sadrži');
  });

  it('missing allergensDeclared counts as undeclared', () => {
    const { host } = mount(<AllergenInfo product={{ ...base, allergens: [] }} />);
    expect(host.textContent).toContain('nepoznato');
  });

  it('declared dish with nothing listed shows the sentence about the dish, not per allergen', () => {
    const { host } = mount(
      <AllergenInfo
        product={{ ...base, allergens: [], allergenTraces: [], allergensDeclared: true }}
      />
    );
    expect(host.textContent).toContain('ne sadrži nijedan od 14');
    expect(host.textContent).not.toContain('nepoznato');
  });

  it('lists contains and traces by name (text, not only icons)', () => {
    const { host } = mount(
      <AllergenInfo
        product={{
          ...base,
          allergens: ['gluten', 'milk'],
          allergenTraces: ['sesame'],
          allergensDeclared: true,
        }}
        detail
      />
    );
    expect(host.textContent).toContain('Sadrži: Gluten (žitarice), Mleko (laktoza)');
    expect(host.textContent).toContain('Može da sadrži tragove: Susam');
    expect(host.querySelectorAll('svg[aria-hidden="true"]').length).toBe(2);
  });
});

describe('MenuPage flags', () => {
  const session = (menu?: GuestSession['menu']): GuestSession => ({
    accessToken: 't',
    tenantId: 'ten',
    locationId: 'loc',
    currency: 'RSD',
    tableId: 'tab',
    tableLabel: 'Sto 1',
    employeeId: 'emp',
    menu,
  });
  const products: Product[] = [
    {
      ...base,
      id: 'a',
      name: 'Jelo A',
      description: 'Stari opis',
      descriptions: { en: 'English text' },
      allergens: ['milk'],
      allergensDeclared: true,
    },
    { ...base, id: 'b', name: 'Jelo B', allergens: ['milk'], allergensDeclared: false },
    { ...base, id: 'c', name: 'Jelo C', allergens: ['fish'], allergensDeclared: true },
  ];

  function render(menu?: GuestSession['menu']) {
    useSessionStore.setState({ session: session(menu) });
    useCatalogStore.setState({
      categories: [{ id: 'c1', name: 'Jela', displayOrder: 0, isActive: true }] as never,
      products,
      loaded: true,
      isLoading: false,
      fetchCatalog: async () => {},
    });
    return mount(
      <MemoryRouter>
        <MenuPage />
      </MemoryRouter>
    );
  }

  it('flags off or absent: no allergen or description text at all', () => {
    for (const menu of [undefined, { showAllergens: false, showDescriptions: false }]) {
      const { host, unmount } = render(menu);
      expect(host.textContent).toContain('Jelo A');
      expect(host.textContent).not.toContain('Stari opis');
      expect(host.textContent).not.toContain('nepoznato');
      expect(host.textContent).not.toContain('Mleko');
      expect(host.querySelector('.allergen-filter')).toBeNull();
      unmount();
    }
  });

  it('description falls back to legacy text, then to nothing', () => {
    const on = render({ showDescriptions: true });
    expect(on.host.textContent).toContain('Stari opis'); // sr: no descriptions.sr -> legacy
    expect(on.host.querySelectorAll('.product-card-desc').length).toBe(1); // B and C have none
    on.unmount();
    setLang('en');
    const en = render({ showDescriptions: true });
    expect(en.host.textContent).toContain('English text');
    expect(en.host.textContent).not.toContain('Stari opis');
    en.unmount();
  });

  it('filter hides dishes containing the allergen but keeps undeclared ones, labelled', () => {
    const { host, unmount } = render({ showAllergens: true });
    expect(host.textContent).toContain('Jelo B');
    const chip = Array.from(host.querySelectorAll<HTMLButtonElement>('.allergen-filter-chip')).find(
      (b) => b.textContent === 'Mleko (laktoza)'
    )!;
    act(() => chip.click());
    expect(host.textContent).not.toContain('Jelo A');
    expect(host.textContent).toContain('Jelo C');
    expect(host.textContent).toContain('Jelo B');
    expect(host.textContent).toContain('Alergeni: nepoznato');
    unmount();
  });
});
