/** @author Ald1n <https://ald1n.com> */
import { describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { ConfirmationPage, LandingPage, MenuPage, RedeemPage } from '@/routes';
import { useSessionStore } from '@/stores/session';
import { useCatalogStore } from '@/stores/catalog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const session = {
  accessToken: 't',
  tenantId: 'ten',
  locationId: 'loc',
  currency: 'RSD',
  tableId: 'tab',
  tableLabel: 'Sto 1',
  employeeId: 'emp',
};

function render(page: JSX.Element): { host: HTMLElement; unmount: () => void } {
  const host = document.createElement('div');
  const root = createRoot(host);
  act(() => root.render(<MemoryRouter>{page}</MemoryRouter>));
  return { host, unmount: () => act(() => root.unmount()) };
}

// axe rules landmark-one-main, region and page-has-heading-one (Lighthouse "accessibility").
const SCREENS: Array<[string, () => JSX.Element, boolean]> = [
  ['landing (no session)', () => <LandingPage />, false],
  ['redeem (bad token)', () => <RedeemPage />, false],
  ['menu', () => <MenuPage />, true],
  ['confirmation', () => <ConfirmationPage />, true],
];

describe('every screen has one main landmark and one h1', () => {
  it.each(SCREENS)('%s', (_name, page, withSession) => {
    useSessionStore.setState({ session: withSession ? session : null });
    useCatalogStore.setState({
      categories: [],
      products: [],
      loaded: true,
      fetchCatalog: async () => {},
    });
    const { host, unmount } = render(page());
    expect(host.querySelectorAll('main')).toHaveLength(1);
    const h1 = host.querySelectorAll('h1');
    expect(h1).toHaveLength(1);
    expect(h1[0].textContent?.trim()).not.toBe('');
    unmount();
  });
});
