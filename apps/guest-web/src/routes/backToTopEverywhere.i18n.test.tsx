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
import { useGuestRequestStore } from '@/stores/guestRequests';
import { useOrderStatusStore } from '@/orderStatus/orderStatus';
import { LANGS, MESSAGES, setLang } from '@/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BLOCKED = new AxiosError('x', 'ERR_BAD_REQUEST', undefined, undefined, {
  status: 402,
  data: { statusCode: 402, message: 'Usluga trenutno nije dostupna.', code: 'licence_blocked' },
} as never);

const SESSION = {
  accessToken: 'jwt',
  tenantId: 'ten',
  locationId: 'loc',
  currency: 'RSD',
  tableId: 'tab',
  tableLabel: 'Sto 1',
  employeeId: 'emp',
};

const roots: Array<{ unmount: () => void }> = [];

async function open(path: string) {
  window.history.pushState({}, '', path);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<App />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  return host;
}

function scrollPastFirstScreen() {
  act(() => {
    vi.stubGlobal('scrollY', 5000);
    window.dispatchEvent(new Event('scroll'));
  });
}

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
  vi.spyOn(axios, 'post');
  vi.stubGlobal('innerHeight', 800);
  vi.stubGlobal('scrollY', 0);
  vi.stubGlobal('scrollTo', vi.fn());
  document.body.innerHTML = '';
  sessionStorage.clear();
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
  useGuestRequestStore.getState().reset();
  useOrderStatusStore.getState().reset();
});
afterEach(() => {
  act(() => roots.splice(0).forEach((r) => r.unmount()));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// The owner's rule: every page of the guest app has "Back to top", also the neutral page a
// guest gets when the venue's licence is blocked, in the page's own language.
const PAGES: Array<{ name: string; path: string; setup: () => void }> = [
  { name: 'landing', path: '/', setup: () => {} },
  {
    name: 'scan refused (neutral page)',
    path: '/t/qr-token',
    setup: () => vi.mocked(axios.post).mockRejectedValue(BLOCKED),
  },
  {
    name: 'menu refused (neutral page)',
    path: '/meni',
    setup: () => {
      useSessionStore.setState({ session: SESSION });
      api.get.mockRejectedValue(BLOCKED);
    },
  },
  {
    name: 'order sent',
    path: '/poslato',
    setup: () => {
      useSessionStore.setState({ session: SESSION });
      useCartStore.setState({ lastOrderId: 'o1' });
      api.get.mockRejectedValue(BLOCKED);
    },
  },
];

describe.each(LANGS)('Back to top on every page (%s)', (lang) => {
  beforeEach(() => setLang(lang));

  it.each(PAGES)('$name', async ({ path, setup }) => {
    setup();
    await open(path);
    expect(document.querySelector('.back-to-top')).toBeNull();
    scrollPastFirstScreen();
    const btn = document.querySelector<HTMLButtonElement>('.back-to-top');
    expect(btn).not.toBeNull();
    expect(btn?.getAttribute('aria-label')).toBe(MESSAGES[lang].backToTop);
  });
});
