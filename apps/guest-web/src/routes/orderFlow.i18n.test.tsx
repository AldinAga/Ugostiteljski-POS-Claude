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
import { useOrderStatusStore, ORDER_STATUS_POLL_MS } from '@/orderStatus/orderStatus';
import { LANGS, MESSAGES, setLang, translate, type Lang, type MessageKey } from '@/i18n';
import { formatMinor } from '@/utils/money';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The whole guest order, App-level, in every language: QR scan -> menu -> dish with options and a
// note -> cart -> create / add-items / send-to-kitchen -> /poslato -> status steps -> end, plus the
// staff-cancel paths. Only the HTTP edge is mocked (axios.post for the scan, apiClient for the rest).

const SESSION = {
  accessToken: 'jwt',
  tenantId: 'ten',
  locationId: 'loc',
  currency: 'RSD',
  tableId: 'tab',
  tableLabel: 'Sto 1',
  employeeId: 'emp',
};
const PIZZA = 'Pizza Margherita';
const CAPPUCCINO = 'Cappuccino';
const PIZZA_MINOR = 120000;
const CAPPUCCINO_MINOR = 30000;
const LARGE_DELTA = 20000;
const SYRUP_DELTA = 5000;
const CAPPUCCINO_LINE_MINOR = CAPPUCCINO_MINOR + LARGE_DELTA + SYRUP_DELTA;
const TOTAL_MINOR = PIZZA_MINOR + CAPPUCCINO_LINE_MINOR;

const PRODUCTS = [
  {
    id: 'p1',
    categoryId: 'c1',
    name: PIZZA,
    basePriceMinor: PIZZA_MINOR,
    currency: 'RSD',
    isActive: true,
    displayOrder: 0,
  },
  {
    id: 'p2',
    categoryId: 'c1',
    name: CAPPUCCINO,
    basePriceMinor: CAPPUCCINO_MINOR,
    currency: 'RSD',
    isActive: true,
    displayOrder: 1,
    modifierGroups: [
      {
        id: 'g-size',
        name: 'Velicina',
        minSelect: 1,
        maxSelect: 1,
        isRequired: true,
        displayOrder: 0,
        modifiers: [
          { id: 'm-small', name: 'Mala', priceDeltaMinor: 0, isDefault: true, displayOrder: 0 },
          {
            id: 'm-large',
            name: 'Velika',
            priceDeltaMinor: LARGE_DELTA,
            isDefault: false,
            displayOrder: 1,
          },
        ],
      },
      {
        id: 'g-extra',
        name: 'Dodaci',
        minSelect: 0,
        maxSelect: 2,
        isRequired: false,
        displayOrder: 1,
        modifiers: [
          {
            id: 'm-syrup',
            name: 'Sirup',
            priceDeltaMinor: SYRUP_DELTA,
            isDefault: false,
            displayOrder: 0,
          },
        ],
      },
    ],
  },
];

const CANCELLED_LITERAL: Record<Lang, string> = {
  sr: 'Narudžbina je otkazana. Pozovite konobara za pomoć.',
  en: 'The order was cancelled. Please call the waiter for help.',
  de: 'Die Bestellung wurde storniert. Bitte rufen Sie den Kellner zu Hilfe.',
};

type StatusBody = { orderId: string; orderStatus: string; itemCounts: Record<string, number> };
const networkError = () => new AxiosError('Network Error', 'ERR_NETWORK');

// What the status endpoint says right now, per order id; set by each test. An Error is thrown.
let statusOf: (orderId: string) => StatusBody | Error;
const statusCalls: string[] = [];
let createdIds: string[];
// Gates let a test hold the server's answer to create / send-to-kitchen.
let gates: { create: Promise<unknown>; send: Promise<unknown> };

const status = (orderId: string, orderStatus: string, itemCounts: Record<string, number>) => ({
  orderId,
  orderStatus,
  itemCounts,
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const roots: Array<{ unmount: () => void }> = [];

const settle = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
};
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const click = async (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => (el as HTMLElement).click());
};
const typeInto = (el: Element | null, value: string) =>
  act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    set.call(el, value);
    el!.dispatchEvent(new Event('input', { bubbles: true }));
  });

async function scanQr(host: HTMLElement) {
  window.history.pushState({}, '', '/t/qr-token');
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<App />);
  });
  await settle();
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  api.get.mockReset();
  api.post.mockReset();
  statusCalls.length = 0;
  createdIds = [];
  gates = { create: Promise.resolve(), send: Promise.resolve() };
  statusOf = (id) => status(id, 'sent', { sent: 2 });
  vi.spyOn(axios, 'post').mockResolvedValue({ data: SESSION } as never);
  document.body.innerHTML = '';
  sessionStorage.clear();
  localStorage.clear();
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
  useOrderStatusStore.getState().reset();
  api.get.mockImplementation(async (url: string) => {
    if (url.startsWith('/catalog/categories'))
      return [{ id: 'c1', name: 'Pica', displayOrder: 0, isActive: true }];
    if (url.startsWith('/catalog/products')) return { data: PRODUCTS };
    const m = /^\/guest\/orders\/([^/]+)\/status$/.exec(url);
    if (m) {
      statusCalls.push(m[1]);
      const s = statusOf(m[1]);
      if (s instanceof Error) throw s;
      return s;
    }
    return [];
  });
  api.post.mockImplementation(async (url: string) => {
    if (url === '/orders') {
      await gates.create;
      const id = `ord-${createdIds.length + 1}`;
      createdIds.push(id);
      return { id };
    }
    if (url.endsWith('/send-to-kitchen')) {
      await gates.send;
      return {};
    }
    return {};
  });
});
afterEach(() => {
  act(() => roots.splice(0).forEach((r) => r.unmount()));
  vi.useRealTimers();
  vi.restoreAllMocks();
  setLang('sr');
});

// ---- language purity (same idea as i18n/screens.i18n.test.tsx) -----------------------------

const table = (l: Lang) => MESSAGES[l] as Record<string, string>;
const KEYS = Object.keys(MESSAGES.sr) as MessageKey[];
const fragmentCache = new Map<Lang, string[]>();
/** Fragments of the OTHER languages' texts that must never show on a page in `lang`. */
function foreignFragments(lang: Lang): string[] {
  const cached = fragmentCache.get(lang);
  if (cached) return cached;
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
  const list = [...out];
  fragmentCache.set(lang, list);
  return list;
}
function surface(): string {
  const parts: string[] = [document.body.textContent ?? ''];
  document.body.querySelectorAll('*').forEach((el) => {
    for (const a of ['aria-label', 'title', 'alt', 'placeholder']) {
      const v = el.getAttribute(a);
      if (v) parts.push(v);
    }
  });
  return parts.join(' | ');
}
function pure(lang: Lang, where: string) {
  const text = surface();
  const hits = foreignFragments(lang).filter((f) => text.includes(f));
  expect(hits, `${where} (${lang}) shows text from another language`).toEqual([]);
}

// ---- the journey ----------------------------------------------------------------------------

const dialog = () => document.querySelector('[role="dialog"]') as HTMLElement;
const submitInCart = () => dialog().querySelector('.guest-submit-button') as HTMLButtonElement;
const labels = () =>
  Array.from(document.querySelectorAll('.order-status-label')).map((e) => e.textContent);
const current = () =>
  document.querySelector('li[aria-current="step"] .order-status-label')?.textContent;
const announce = () => document.querySelector('.order-status-announce')?.textContent;
const header = (call: unknown[]) =>
  (call[2] as { headers?: Record<string, string> } | undefined)?.headers;

/** Menu -> pizza (plain, with a line note) + cappuccino (options + note) -> open the cart. */
async function fillCart(lang: Lang) {
  const t = (k: MessageKey, p?: Record<string, string | number>) => translate(lang, k, p);
  await click(document.querySelector(`[aria-label="${t('menu.add', { name: PIZZA })}"]`));
  await click(document.querySelector(`[aria-label="${t('menu.add', { name: CAPPUCCINO })}"]`));
  const sheet = dialog();
  expect(sheet.getAttribute('aria-label')).toBe(CAPPUCCINO);
  pure(lang, 'options sheet');
  const chip = (name: string) =>
    Array.from(sheet.querySelectorAll('.option-chip')).find((c) => c.textContent?.startsWith(name));
  await click(chip('Velika'));
  await click(chip('Sirup'));
  await typeInto(sheet.querySelector('#guest-item-note'), 'manje mleka');
  const addButton = sheet.querySelector('.guest-submit-button') as HTMLButtonElement;
  expect(addButton.textContent).toBe(
    t('options.add', { price: formatMinor(CAPPUCCINO_LINE_MINOR, 'RSD') })
  );
  await click(addButton);
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  await click(document.querySelector('.cart-pill'));
  await typeInto(
    dialog().querySelector(`[aria-label="${t('cart.noteFor', { name: PIZZA })}"]`),
    'bez luka'
  );
  expect(dialog().textContent).toContain('Velika, Sirup');
  expect(submitInCart().textContent).toBe(
    t('cart.submit', { count: 2, total: formatMinor(TOTAL_MINOR, 'RSD') })
  );
  pure(lang, 'cart');
}

/** Scan, order the two dishes and send; leaves the guest on /poslato. */
async function placeOrder(lang: Lang) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  await scanQr(host);
  expect(window.location.pathname).toBe('/meni');
  await fillCart(lang);
  await click(submitInCart());
  await settle();
  return host;
}

describe.each(LANGS)('guest order flow in %s', (lang) => {
  const t = (k: MessageKey, p?: Record<string, string | number>) => translate(lang, k, p);
  beforeEach(() => setLang(lang));

  it('QR -> menu -> options + note -> cart -> send -> /poslato -> received, preparing, ready, done', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    await scanQr(host);

    // The scan went through axios (not apiClient) and landed on the menu in this language.
    expect(axios.post).toHaveBeenCalledWith('/api/backend/guest/session', { token: 'qr-token' });
    expect(window.location.pathname).toBe('/meni');
    expect(host.textContent).toContain(PIZZA);
    expect(host.textContent).toContain(CAPPUCCINO);
    expect(document.documentElement.lang).toBe(lang);
    pure(lang, 'menu');

    await fillCart(lang);

    // Nothing is "sent" before the server answers: hold create, then hold send-to-kitchen.
    const create = deferred();
    const send = deferred();
    gates = { create: create.promise, send: send.promise };
    await click(submitInCart());
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(submitInCart().textContent).toBe(t('cart.sending'));
    expect(submitInCart().disabled).toBe(true);
    expect(window.location.pathname).toBe('/meni');
    expect(document.querySelector('.confirmation-title')).toBeNull();
    pure(lang, 'sending (create pending)');

    await act(async () => create.resolve());
    await settle();
    expect(window.location.pathname).toBe('/meni'); // items added, send-to-kitchen still pending
    expect(api.post.mock.calls.map((c) => c[0])).toEqual([
      '/orders',
      '/orders/ord-1/items',
      '/orders/ord-1/items',
      '/orders/ord-1/send-to-kitchen',
    ]);
    expect(submitInCart().textContent).toBe(t('cart.sending'));
    expect(document.querySelector('.confirmation-title')).toBeNull();
    expect(useCartStore.getState().lastOrderId).toBeNull();
    expect(statusCalls).toEqual([]);

    await act(async () => send.resolve());
    await settle();

    // The contract: keys on create and send only (and different), item ids, modifiers, notes.
    const [createCall, line1, line2, sendCall] = api.post.mock.calls;
    expect(createCall[1]).toMatchObject({ locationId: 'loc', tableId: 'tab', type: 'dine_in' });
    expect(header(createCall)?.['Idempotency-Key']).toBeTruthy();
    expect(header(sendCall)?.['Idempotency-Key']).toBeTruthy();
    expect(header(sendCall)?.['Idempotency-Key']).not.toBe(header(createCall)?.['Idempotency-Key']);
    expect(header(line1)).toBeUndefined();
    expect(line1[1]).toMatchObject({
      productId: 'p1',
      quantity: 1,
      unitPriceMinor: PIZZA_MINOR,
      modifiers: [],
      note: 'bez luka',
    });
    expect(line2[1]).toMatchObject({
      productId: 'p2',
      quantity: 1,
      unitPriceMinor: CAPPUCCINO_LINE_MINOR,
      note: 'manje mleka',
      modifiers: [
        {
          modifierId: 'm-large',
          groupId: 'g-size',
          name: 'Velika',
          priceDeltaMinor: LARGE_DELTA,
          quantity: 1,
        },
        {
          modifierId: 'm-syrup',
          groupId: 'g-extra',
          name: 'Sirup',
          priceDeltaMinor: SYRUP_DELTA,
          quantity: 1,
        },
      ],
    });
    expect(line1[1].id).toBeTruthy();
    expect(line2[1].id).toBeTruthy();
    expect(line1[1].id).not.toBe(line2[1].id);

    // Now, and only now, it is /poslato.
    expect(window.location.pathname).toBe('/poslato');
    expect(document.querySelector('.confirmation-title')?.textContent).toBe(t('confirm.title'));
    expect(host.textContent).toContain(t('confirm.body', { table: 'Sto 1' }));
    expect(labels()).toEqual([
      t('orderStatus.step.received'),
      t('orderStatus.step.preparing'),
      t('orderStatus.step.ready'),
    ]);
    expect(current()).toBe(t('orderStatus.step.received'));
    expect(announce()).toBe(t('orderStatus.announce.received'));
    pure(lang, 'received');

    statusOf = (id) => status(id, 'sent', { preparing: 2 });
    await advance(ORDER_STATUS_POLL_MS);
    expect(current()).toBe(t('orderStatus.step.preparing'));
    expect(announce()).toBe(t('orderStatus.announce.preparing'));
    pure(lang, 'preparing');

    statusOf = (id) => status(id, 'sent', { ready: 2 });
    await advance(ORDER_STATUS_POLL_MS);
    expect(current()).toBe(t('orderStatus.step.ready'));
    expect(announce()).toBe(t('orderStatus.announce.ready'));
    pure(lang, 'ready');

    // End: bill closed, lines served. Stays on /poslato as "ready", polling stops.
    statusOf = (id) => status(id, 'closed', { served: 2 });
    await advance(ORDER_STATUS_POLL_MS);
    expect(window.location.pathname).toBe('/poslato');
    expect(current()).toBe(t('orderStatus.step.ready'));
    const polls = statusCalls.length;
    await advance(ORDER_STATUS_POLL_MS * 5);
    expect(statusCalls.length).toBe(polls);
    expect(host.querySelector('.confirmation-title')).not.toBeNull();
  });

  it('(a) staff cancels while the guest watches: message in this language, no "ready", can order again', async () => {
    const host = await placeOrder(lang);
    expect(current()).toBe(t('orderStatus.step.received'));

    statusOf = (id) => status(id, 'cancelled', { cancelled: 2 });
    await advance(ORDER_STATUS_POLL_MS);

    expect(window.location.pathname).toBe('/poslato');
    expect(announce()).toBe(t('orderStatus.announce.cancelled'));
    // Independent of MESSAGES: a wrong-language value cannot fool both sides of the comparison.
    expect(announce()).toBe(CANCELLED_LITERAL[lang]);
    expect(document.querySelector('.order-status-announce.is-cancelled')).not.toBeNull();
    expect(document.querySelector('.order-status-steps')).toBeNull();
    expect(host.textContent).not.toContain(t('orderStatus.step.ready'));
    expect(host.textContent).not.toContain(t('orderStatus.announce.ready'));
    pure(lang, 'cancelled');
    const polls = statusCalls.length;
    await advance(ORDER_STATUS_POLL_MS * 3);
    expect(statusCalls.length).toBe(polls);

    // The guest orders again: a fresh order with its own keys, tracked from the start.
    const firstCreateKey = header(api.post.mock.calls[0])?.['Idempotency-Key'];
    statusOf = (id) => status(id, 'sent', { sent: 1 });
    await click(host.querySelector('.guest-submit-button'));
    expect(window.location.pathname).toBe('/meni');
    expect(useCartStore.getState().lastOrderId).toBeNull();
    await click(document.querySelector(`[aria-label="${t('menu.add', { name: PIZZA })}"]`));
    await click(document.querySelector('.cart-pill'));
    api.post.mockClear();
    await click(submitInCart());
    await settle();
    const secondCreate = api.post.mock.calls.find((c) => c[0] === '/orders')!;
    expect(header(secondCreate)?.['Idempotency-Key']).not.toBe(firstCreateKey);
    expect(window.location.pathname).toBe('/poslato');
    expect(statusCalls).toContain('ord-2');
    expect(current()).toBe(t('orderStatus.step.received'));
    expect(document.querySelector('.is-cancelled')).toBeNull();
  });

  it('(b) cancelled while the guest was offline: the first answer stays visible, no bounce to the menu', async () => {
    statusOf = () => networkError();
    const host = await placeOrder(lang);
    expect(window.location.pathname).toBe('/poslato');
    expect(document.querySelector('.order-status-steps')).toBeNull();

    await advance(ORDER_STATUS_POLL_MS * 2); // three failed polls in a row
    expect(host.textContent).toContain(t('orderStatus.stale'));
    expect(host.textContent).not.toContain(t('orderStatus.step.ready'));
    pure(lang, 'offline');

    statusOf = (id) => status(id, 'cancelled', { cancelled: 2 });
    await advance(ORDER_STATUS_POLL_MS);

    expect(window.location.pathname).toBe('/poslato');
    expect(document.querySelector('.guest-header-table')).toBeNull(); // not the menu
    expect(announce()).toBe(t('orderStatus.announce.cancelled'));
    expect(host.textContent).not.toContain(t('orderStatus.stale'));
    expect(host.textContent).not.toContain(t('orderStatus.step.ready'));
    pure(lang, 'cancelled after offline');
  });

  it('(c) "Order more" after a finished order opens the menu with an empty cart and orders again', async () => {
    const host = await placeOrder(lang);
    statusOf = (id) => status(id, 'closed', { served: 2 });
    await advance(ORDER_STATUS_POLL_MS);
    expect(current()).toBe(t('orderStatus.step.ready'));

    const more = host.querySelector('.guest-submit-button') as HTMLElement;
    expect(more.textContent).toBe(t('confirm.orderMore'));
    await click(more);
    expect(window.location.pathname).toBe('/meni');
    expect(document.querySelector('.cart-pill')).toBeNull();
    expect(useCartStore.getState().items).toEqual([]);

    statusOf = (id) => status(id, 'sent', { sent: 1 });
    await click(document.querySelector(`[aria-label="${t('menu.add', { name: PIZZA })}"]`));
    await click(document.querySelector('.cart-pill'));
    await click(submitInCart());
    await settle();
    expect(window.location.pathname).toBe('/poslato');
    expect(createdIds).toEqual(['ord-1', 'ord-2']);
    expect(current()).toBe(t('orderStatus.step.received'));
  });

  it('(d) a failed send shows the retry sentence in this language and is never "sent"', async () => {
    api.post.mockImplementation(async (url: string) => {
      if (url === '/orders') throw networkError();
      return {};
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    await scanQr(host);
    await fillCart(lang);
    await click(submitInCart());
    await settle();

    expect(window.location.pathname).toBe('/meni');
    expect(document.querySelector('.confirmation-title')).toBeNull();
    expect(useCartStore.getState().lastOrderId).toBeNull();
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain(
      t('order.retry.network')
    );
    expect(useCartStore.getState().items).toHaveLength(2);
    pure(lang, 'send failed');
  });
});
