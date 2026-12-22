/** @author Ald1n <https://ald1n.com> */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import axios, { AxiosError } from 'axios';

vi.mock('@/api/client', () => ({
  API_BASE: '/api/backend',
  apiClient: { get: vi.fn().mockResolvedValue([]), post: vi.fn() },
}));

import { LANGS, MESSAGES, setLang, translate, type Lang, type MessageKey } from '@/i18n';
import { LandingPage, MenuPage, RedeemPage, ConfirmationPage } from '@/routes';
import { Footer } from '@/components/Footer';
import { OfflineBar } from '@/components/OfflineBar';
import { AllergenInfo } from '@/components/AllergenInfo';
import { GuestRequestBar } from '@/components/GuestRequestBar';
import { OrderStatusView } from '@/orderStatus/OrderStatusTracker';
import { useSessionStore } from '@/stores/session';
import { useCatalogStore, type Product } from '@/stores/catalog';
import { useCartStore } from '@/stores/cart';
import { useNetworkStore } from '@/stores/network';
import { useGuestRequestStore } from '@/stores/guestRequests';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Table = Record<string, string>;
const table = (l: Lang) => MESSAGES[l] as Table;
const KEYS = Object.keys(MESSAGES.sr) as MessageKey[];

// Same text in all three languages on purpose: the language names are shown in their own tongue.
const IDENTICAL_ALLOWED = new Set<string>(['lang.sr', 'lang.en', 'lang.de']);

describe('message tables: completeness and honesty', () => {
  it.each(LANGS)('%s has every key with a non-empty value', (lang) => {
    for (const key of KEYS) expect(table(lang)[key]?.trim(), `${lang}:${key}`).toBeTruthy();
  });

  it('no key has the same value in sr, en and de (unless allowed)', () => {
    const same = KEYS.filter(
      (k) => table('sr')[k] === table('en')[k] && table('en')[k] === table('de')[k]
    ).filter((k) => !IDENTICAL_ALLOWED.has(k));
    expect(same).toEqual([]);
  });

  it('en and de keep the same text only where it is legitimate (e.g. OK)', () => {
    const same = KEYS.filter((k) => table('en')[k] === table('de')[k]).filter(
      (k) => !IDENTICAL_ALLOWED.has(k)
    );
    expect(same.sort()).toEqual(['menu.ok', 'options.optional']);
  });
});

/**
 * Static fragments of the other languages' texts that must never show on a page in `lang`.
 * A fragment is skipped when this language's own table contains it (shared words such as
 * "Soja" or "OK"), and language names are skipped because they are shown in every language.
 */
function foreignFragments(lang: Lang): string[] {
  const own = Object.values(table(lang));
  const out = new Set<string>();
  for (const other of LANGS.filter((l) => l !== lang)) {
    for (const key of KEYS) {
      if (key.startsWith('lang.')) continue;
      for (const raw of table(other)[key].split(/\{\w+\}/)) {
        const frag = raw.trim().replace(/^[:·—\s]+|[:·—\s]+$/g, '');
        if (frag.length >= 5 && !own.some((o) => o.includes(frag))) out.add(frag);
      }
    }
  }
  return [...out];
}

/** Visible text plus every attribute a screen reader or tooltip can surface. */
function surface(root: ParentNode): string {
  const parts: string[] = [(root as HTMLElement).textContent ?? ''];
  root.querySelectorAll('*').forEach((el) => {
    for (const a of ['aria-label', 'title', 'alt', 'placeholder', 'aria-valuetext']) {
      const v = el.getAttribute(a);
      if (v) parts.push(v);
    }
  });
  return parts.join(' | ');
}

function expectNoForeign(lang: Lang, text: string, where: string) {
  const hits = foreignFragments(lang).filter((f) => text.includes(f));
  expect(hits, `${where} (${lang}) shows text from another language`).toEqual([]);
}

function product(over: Partial<Product>): Product {
  return {
    id: 'p',
    categoryId: 'c1',
    name: 'ZZ',
    basePriceMinor: 10000,
    currency: 'RSD',
    isActive: true,
    displayOrder: 0,
    ...over,
  };
}

const session = {
  accessToken: 't',
  tenantId: 'ten',
  locationId: 'loc',
  currency: 'RSD',
  tableId: 'tab',
  tableLabel: 'T1',
  employeeId: 'emp',
  branding: { logoUrl: 'https://x.test/l.png', tenantName: 'ZZ Bar' },
} as never;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  document.head.innerHTML = '<meta name="description" content="x">';
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  useSessionStore.setState({ session });
  useNetworkStore.setState({ online: true });
  useCartStore.setState({ items: [], error: null, errorKey: null, lastOrderId: null });
  useGuestRequestStore.getState().reset();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  setLang('sr');
});

async function render(node: React.ReactElement) {
  await act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>));
}

describe.each(LANGS)('every guest screen in %s', (lang) => {
  beforeEach(() => setLang(lang));

  it('sets title, meta description and html lang from the dictionary', () => {
    expect(document.documentElement.lang).toBe(lang);
    expect(document.title).toBe(translate(lang, 'meta.title'));
    expect(document.querySelector('meta[name="description"]')?.getAttribute('content')).toBe(
      translate(lang, 'meta.description')
    );
  });

  it('landing + footer + logo', async () => {
    await render(
      <>
        <LandingPage />
        <Footer />
      </>
    );
    // Landing redirects when a session exists, so look at it without one too.
    useSessionStore.setState({ session: null });
    await render(
      <>
        <LandingPage />
        <Footer />
      </>
    );
    expect(host.textContent).toContain(translate(lang, 'landing.scan'));
    expect(host.textContent).toContain(translate(lang, 'footer.developedBy'));
    expectNoForeign(lang, surface(host), 'landing');
  });

  it.each([
    ['no token', undefined, 'redeem.invalid'],
    ['404', 404, 'redeem.tableUnavailable'],
    ['500', 500, 'redeem.failed'],
  ] as const)('redeem error (%s)', async (_n, status, key) => {
    useSessionStore.setState({ session: null });
    vi.spyOn(axios, 'post').mockRejectedValue(
      new AxiosError('boom', 'ERR_BAD_RESPONSE', undefined, undefined, {
        status: status ?? 500,
      } as never)
    );
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={[status ? '/t/abc' : '/t/']}>
          <Routes>
            <Route path="/t/:token?" element={<RedeemPage />} />
          </Routes>
        </MemoryRouter>
      )
    );
    expect(host.textContent).toContain(translate(lang, key));
    expectNoForeign(lang, surface(host), `redeem ${key}`);
  });

  it('redeem connecting', async () => {
    useSessionStore.setState({ session: null });
    vi.spyOn(axios, 'post').mockReturnValue(new Promise(() => {}));
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={['/t/abc']}>
          <Routes>
            <Route path="/t/:token" element={<RedeemPage />} />
          </Routes>
        </MemoryRouter>
      )
    );
    expect(host.textContent).toContain(translate(lang, 'redeem.connecting'));
    expectNoForeign(lang, surface(host), 'redeem connecting');
  });

  it('confirmation page', async () => {
    await render(<ConfirmationPage />);
    expect(host.textContent).toContain(translate(lang, 'confirm.title'));
    expect(host.textContent).toContain(translate(lang, 'confirm.orderMore'));
    expectNoForeign(lang, surface(host), 'confirmation');
  });

  it.each(['received', 'preparing', 'ready', 'cancelled'] as const)(
    'order status %s',
    async (step) => {
      await render(<OrderStatusView step={step} />);
      expect(host.textContent).toContain(translate(lang, `orderStatus.announce.${step}`));
      expectNoForeign(lang, surface(host), `order status ${step}`);
    }
  );

  it('offline bar and waiter bar (errors, cooldown, open and acknowledged states)', async () => {
    useNetworkStore.setState({ online: false });
    useGuestRequestStore.setState({
      latest: {
        call_waiter: { status: 'open' },
        request_bill: { status: 'acknowledged' },
      } as never,
      errors: { call_waiter: translate(lang, 'request.offline') },
      errorKeys: { call_waiter: 'request.offline' },
    });
    await render(
      <>
        <OfflineBar />
        <GuestRequestBar />
      </>
    );
    expect(host.textContent).toContain(translate(lang, 'offline.banner'));
    expect(host.textContent).toContain(translate(lang, 'request.offline'));
    expectNoForeign(lang, surface(host), 'offline + waiter bar');

    useGuestRequestStore.getState().reset();
    useNetworkStore.setState({ online: true });
    await render(<GuestRequestBar />);
    expectNoForeign(lang, surface(host), 'waiter bar idle');
  });

  it('allergen info: unknown, none declared, contains and traces, detail disclaimer', async () => {
    const sets: Partial<Product>[] = [
      {},
      { allergensDeclared: true },
      {
        allergensDeclared: true,
        allergens: ['gluten', 'milk', 'tree_nuts'],
        allergenTraces: ['soy', 'sulphites'],
      },
    ];
    for (const s of sets) {
      await render(<AllergenInfo product={product(s)} detail />);
      expectNoForeign(lang, surface(host), 'allergens');
    }
  });

  it('menu: items, options sheet, cart sheet, errors, empty state', async () => {
    const opts = product({
      id: 'o',
      name: 'ZZ2',
      allergensDeclared: true,
      allergens: ['eggs', 'fish'],
      modifierGroups: [
        {
          id: 'g1',
          name: 'ZZ-g',
          minSelect: 1,
          maxSelect: 1,
          isRequired: true,
          displayOrder: 0,
          modifiers: [
            { id: 'm', name: 'ZZ-m', priceDeltaMinor: 0, isDefault: false, displayOrder: 0 },
          ],
        },
        {
          id: 'g2',
          name: 'ZZ-h',
          minSelect: 0,
          maxSelect: null,
          isRequired: false,
          displayOrder: 1,
          modifiers: [
            { id: 'n', name: 'ZZ-n', priceDeltaMinor: 100, isDefault: false, displayOrder: 0 },
          ],
        },
        {
          id: 'g3',
          name: 'ZZ-i',
          minSelect: 2,
          maxSelect: 3,
          isRequired: true,
          displayOrder: 2,
          modifiers: [
            { id: 'q', name: 'ZZ-q', priceDeltaMinor: 0, isDefault: false, displayOrder: 0 },
          ],
        },
      ],
    });
    useCatalogStore.setState({
      categories: [{ id: 'c1', name: 'ZZ-cat', displayOrder: 0, isActive: true }] as never,
      products: [product({ id: 'a', name: 'ZZ1', allergensDeclared: true }), opts],
      loaded: true,
      isLoading: false,
      error: 'x',
      errorKey: 'menu.loadFailed',
      fetchCatalog: async () => {},
    });
    useCartStore.setState({
      items: [
        {
          id: 'i1',
          productId: 'a',
          productName: 'ZZ1',
          quantity: 2,
          unitPriceMinor: 10000,
          modifiers: [],
          note: '',
        },
      ],
      error: 'x',
      errorKey: 'order.retry.network',
    });
    await render(<MenuPage />);
    const click = async (el: Element | null) => {
      expect(el).not.toBeNull();
      await act(async () => (el as HTMLElement).click());
    };
    expectNoForeign(lang, surface(host), 'menu');

    // Cart sheet.
    await click(host.querySelector('.cart-pill'));
    expectNoForeign(lang, surface(document.body), 'cart sheet');
    // Options sheet for the item with modifier groups.
    await click(
      document.body.querySelector(`[aria-label="${translate(lang, 'menu.add', { name: 'ZZ2' })}"]`)
    );
    expect(document.body.textContent).toContain(translate(lang, 'options.pickOne'));
    expectNoForeign(lang, surface(document.body), 'options sheet');
  });

  it('menu empty and loading states', async () => {
    useCatalogStore.setState({
      categories: [],
      products: [],
      loaded: true,
      isLoading: false,
      error: null,
      errorKey: null,
      fetchCatalog: async () => {},
    });
    await render(<MenuPage />);
    expectNoForeign(lang, surface(host), 'menu empty');
    useCatalogStore.setState({ loaded: false, isLoading: true });
    await render(<MenuPage />);
    expect(host.textContent).toContain(translate(lang, 'menu.loading'));
    expectNoForeign(lang, surface(host), 'menu loading');
  });
});

describe('stored errors follow a language switch', () => {
  it('cart, catalog and waiter-bar errors are re-translated, not left in the old language', async () => {
    setLang('sr');
    useCatalogStore.setState({
      categories: [],
      products: [],
      loaded: true,
      isLoading: false,
      error: translate('sr', 'menu.loadFailed'),
      errorKey: 'menu.loadFailed',
      fetchCatalog: async () => {},
    });
    useCartStore.setState({
      error: translate('sr', 'cart.submitFailed'),
      errorKey: 'cart.submitFailed',
    });
    await render(<MenuPage />);
    expect(host.textContent).toContain(translate('sr', 'menu.loadFailed'));
    await act(async () => setLang('de'));
    expect(host.textContent).toContain(translate('de', 'menu.loadFailed'));
    expect(host.textContent).toContain(translate('de', 'cart.submitFailed'));
    expect(host.textContent).not.toContain(translate('sr', 'menu.loadFailed'));
  });

  it('waiter bar error switches language', async () => {
    setLang('sr');
    useGuestRequestStore.setState({
      errors: { call_waiter: translate('sr', 'request.error') },
      errorKeys: { call_waiter: 'request.error' },
    });
    await render(<GuestRequestBar />);
    expect(host.textContent).toContain(translate('sr', 'request.error'));
    await act(async () => setLang('en'));
    expect(host.textContent).toContain(translate('en', 'request.error'));
    expect(host.textContent).not.toContain(translate('sr', 'request.error'));
  });
});
