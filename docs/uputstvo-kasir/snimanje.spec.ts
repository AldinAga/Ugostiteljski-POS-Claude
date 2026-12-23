/**
 * Snimanje ekrana kase za uputstvo za kasira.
 *
 * Isti pristup kao apps/pos-web/e2e: prava kasa (Vite + Chromium), a svaki poziv ka cloud-api i
 * gateway-u odgovara Playwright route mock. Osnovu daje fixture iz apps/pos-web/e2e/fixtures/backend.ts;
 * ovde se preko njega dodaju probni podaci (stolovi, jelovnik, modifikatori) i stanja licence.
 * Svi podaci su izmisljeni. Test kod i PIN dolaze iz e2e/fixtures/seed.ts; nijedan se ne snima.
 *
 * Izlaz: PNG u $KASIR_SHOTS (podrazumevano D:/ClaudeData/scratch-sec/kasir-shots/slike).
 */
import fs from 'node:fs';
import path from 'node:path';
import { test as plain, expect as plainExpect } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { test, expect } from '../../apps/pos-web/e2e/fixtures/backend';
import { loginAsCashier, tapDigits } from '../../apps/pos-web/e2e/support/pos';
import {
  EMPLOYEE_PIN,
  AREA_HALL,
  TENANT_ID,
  DEVICE_ID,
  DEVICE_CREDENTIAL,
} from '../../apps/pos-web/e2e/fixtures/seed';

const SHOTS = process.env.KASIR_SHOTS ?? 'D:/ClaudeData/scratch-sec/kasir-shots/slike';
fs.mkdirSync(SHOTS, { recursive: true });
const THEMES = ['light', 'dark'] as const;
const ONLY = process.env.KASIR_THEMES?.split(',');
const GATEWAY_ORIGIN = 'http://127.0.0.1:4020';
const GW_BUILD = `http://127.0.0.1:${Number(process.env.KASIR_PORT ?? 3300) + 1}`;

// ---------------------------------------------------------------------------
// Probni podaci
// ---------------------------------------------------------------------------
const AREA_GARDEN = {
  ...AREA_HALL,
  id: '44444444-4444-4444-8444-444444444302',
  name: 'Bašta',
  code: 'BASTA',
  displayOrder: 2,
};
const tid = (n: number) => `44444444-4444-4444-8444-4444444443${String(n).padStart(2, '0')}`;
type Status = 'available' | 'occupied' | 'reserved';
const TABLE_DEFS: Array<
  [number, string, number, Status, number, number, 'round' | 'square' | 'rectangle']
> = [
  // broj, prostorija, mesta, status, x, y, oblik
  [1, 'hall', 4, 'available', 1, 1, 'round'],
  [2, 'hall', 2, 'available', 3, 1, 'round'],
  [3, 'hall', 4, 'occupied', 5, 1, 'round'],
  [4, 'hall', 6, 'reserved', 1, 3, 'rectangle'],
  [5, 'hall', 4, 'occupied', 3.5, 3, 'round'],
  [6, 'hall', 2, 'available', 5.5, 3, 'round'],
  [7, 'garden', 4, 'available', 1, 1, 'round'],
  [8, 'garden', 4, 'occupied', 3, 1, 'round'],
  [9, 'garden', 6, 'available', 5, 1, 'rectangle'],
  [10, 'garden', 2, 'available', 2, 3, 'round'],
];

const CAT = {
  drinks: {
    id: '44444444-4444-4444-8444-444444444401',
    name: 'Pića',
    displayOrder: 1,
    color: null,
    icon: null,
    isActive: true,
  },
  food: {
    id: '44444444-4444-4444-8444-444444444402',
    name: 'Hrana',
    displayOrder: 2,
    color: null,
    icon: null,
    isActive: true,
  },
  dessert: {
    id: '44444444-4444-4444-8444-444444444403',
    name: 'Deserti',
    displayOrder: 3,
    color: null,
    icon: null,
    isActive: true,
  },
};
const pid = (n: number) => `55555555-5555-4555-8555-5555555555${String(n).padStart(2, '0')}`;
const product = (
  n: number,
  categoryId: string,
  name: string,
  basePriceMinor: number,
  kitchenStation: string,
  extra = {}
) => ({
  id: pid(n),
  categoryId,
  name,
  basePriceMinor,
  currency: 'RSD',
  isActive: true,
  displayOrder: n,
  kitchenStation,
  ...extra,
});
const MODIFIER_GROUPS = [
  {
    id: '66666666-6666-4666-8666-666666666601',
    name: 'Prilog',
    minSelect: 1,
    maxSelect: 1,
    isRequired: true,
    displayOrder: 1,
    modifiers: [
      {
        id: '66666666-6666-4666-8666-666666666611',
        name: 'Pomfrit',
        priceDeltaMinor: 0,
        isDefault: false,
        displayOrder: 1,
      },
      {
        id: '66666666-6666-4666-8666-666666666612',
        name: 'Riža',
        priceDeltaMinor: 0,
        isDefault: false,
        displayOrder: 2,
      },
      {
        id: '66666666-6666-4666-8666-666666666613',
        name: 'Pečeni krompir',
        priceDeltaMinor: 6000,
        isDefault: false,
        displayOrder: 3,
      },
    ],
  },
  {
    id: '66666666-6666-4666-8666-666666666602',
    name: 'Dodaci',
    minSelect: 0,
    maxSelect: 3,
    isRequired: false,
    displayOrder: 2,
    modifiers: [
      {
        id: '66666666-6666-4666-8666-666666666621',
        name: 'Kajmak',
        priceDeltaMinor: 12000,
        isDefault: false,
        displayOrder: 1,
      },
      {
        id: '66666666-6666-4666-8666-666666666622',
        name: 'Ajvar',
        priceDeltaMinor: 5000,
        isDefault: false,
        displayOrder: 2,
      },
      {
        id: '66666666-6666-4666-8666-666666666623',
        name: 'Bez luka',
        priceDeltaMinor: 0,
        isDefault: false,
        displayOrder: 3,
      },
    ],
  },
];
const PRODUCTS = [
  product(1, CAT.drinks.id, 'Espreso', 12000, 'bar'),
  product(2, CAT.drinks.id, 'Domaća kafa', 14000, 'bar'),
  product(3, CAT.drinks.id, 'Sok od narandže', 22000, 'bar'),
  product(4, CAT.drinks.id, 'Pivo točeno 0,5 l', 24000, 'bar'),
  product(5, CAT.drinks.id, 'Voda 0,5 l', 12000, 'bar'),
  product(6, CAT.food.id, 'Pljeskavica', 48000, 'kitchen', { modifierGroups: MODIFIER_GROUPS }),
  product(7, CAT.food.id, 'Ćevapi (10 kom)', 78000, 'kitchen'),
  product(8, CAT.food.id, 'Cezar salata', 69000, 'kitchen'),
  product(9, CAT.food.id, 'Pomfrit', 28000, 'kitchen'),
  product(10, CAT.dessert.id, 'Palačinke', 36000, 'kitchen'),
  product(11, CAT.dessert.id, 'Baklava', 32000, 'kitchen'),
];

type Lock = null | 'expired' | 'suspended';
interface World {
  lock: Lock;
  occupied: Set<number>;
  csrf: string;
  loggedIn: boolean;
}

function json(route: Route, status: number, body: unknown) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' },
    body: JSON.stringify(body),
  });
}

// ---------------------------------------------------------------------------
// Racuni na gateway-u (u memoriji). Oblik odgovora kao u order-routes.ts; fixture nosi stavke bez
// modifikatora i napomene, pa ovde vodimo svoj model da racun pokaze i njih.
// ---------------------------------------------------------------------------
interface Item {
  id: string;
  productId: string | null;
  productName: string;
  quantity: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
  status: 'pending' | 'sent' | 'voided';
  modifiers: Array<{ name: string; priceDeltaMinor: number }>;
  note: string | null;
}
interface Payment {
  id: string;
  methodType: 'cash' | 'card';
  status: 'captured' | 'voided';
  amountMinor: number;
  reference: string | null;
  employeeId: string;
  cashSessionId: string | null;
}
interface Order {
  id: string;
  seq: number;
  items: Item[];
  payments: Payment[];
}

const live = (o: Order) => o.items.filter((i) => i.status !== 'voided');
const totalOf = (o: Order) => live(o).reduce((s, i) => s + i.lineTotalMinor, 0);
const orderJson = (o: Order) => ({
  id: o.id,
  revision: 1 + live(o).length,
  status: live(o).some((i) => i.status === 'sent') ? 'sent' : 'open',
  currency: 'RSD',
  totalMinor: totalOf(o),
  items: o.items,
  localSequence: o.seq,
  synced: false,
});
const paymentJson = (o: Order, p: Payment) => ({
  ...p,
  orderId: o.id,
  tipMinor: 0,
  currency: 'RSD',
  createdAt: '2026-12-23T12:40:00.000Z',
  synced: false,
});
const summaryJson = (o: Order) => {
  const captured = o.payments.filter((p) => p.status === 'captured');
  const paid = captured.reduce((s, p) => s + p.amountMinor, 0);
  const total = totalOf(o);
  return {
    totalMinor: total,
    paidMinor: paid,
    remainingMinor: total - paid,
    closed: total > 0 && paid >= total,
    payments: captured.map((p) => paymentJson(o, p)),
  };
};

async function gatewayOrders(route: Route, world: World, orders: Order[]) {
  const req = route.request();
  const method = req.method();
  const p = new URL(req.url()).pathname;
  const body = (req.postData() ? JSON.parse(req.postData()!) : {}) as Record<string, any>;
  const cur = () => orders[orders.length - 1];

  if (method === 'OPTIONS') return route.fallback();

  if (method === 'POST' && (p === '/orders' || /^\/orders\/[^/]+\/items$/.test(p)) && world.lock) {
    // Tvrda brava gateway-a (apps/site-gateway/src/components/hard-lock.ts): 423 sa kodom razloga.
    return json(route, 423, {
      error: 'Locked',
      reasonCode: world.lock === 'expired' ? 'ENTITLEMENT_EXPIRED' : 'ENTITLEMENT_SUSPENDED',
      ...(world.lock === 'expired' ? { plainExpiry: true } : {}),
      requestedAction: 'create_order',
    });
  }
  if (method === 'POST' && p === '/orders') {
    orders.push({
      id: body.id ?? `order-${orders.length + 1}`,
      seq: orders.length + 1,
      items: [],
      payments: [],
    });
    return json(route, 201, orderJson(cur()));
  }
  if (method === 'GET' && p === '/orders/open') {
    const open = orders.filter((o) => live(o).length > 0 && !summaryJson(o).closed);
    return json(route, 200, {
      order: open[0] ? orderJson(open[0]) : null,
      orders: open.map(orderJson),
    });
  }
  const m = /^\/orders\/([^/]+)(\/.*)?$/.exec(p);
  const order = m && orders.find((o) => o.id === m[1]);
  if (!order)
    return json(route, 404, { error: 'Porudžbina nije pronađena', code: 'ORDER_NOT_FOUND' });
  const sub = m![2] ?? '';

  if (method === 'POST' && sub === '/items') {
    const mods = (body.modifiers ?? []) as Array<{ name: string; priceDeltaMinor: number }>;
    const unit = (body.unitPriceMinor ?? 0) + mods.reduce((s, x) => s + x.priceDeltaMinor, 0);
    order.items.push({
      id: body.id,
      productId: body.productId ?? null,
      productName: body.productName,
      quantity: body.quantity ?? 1,
      unitPriceMinor: body.unitPriceMinor ?? 0,
      lineTotalMinor: unit * (body.quantity ?? 1),
      status: 'pending',
      modifiers: mods.map((x) => ({ name: x.name, priceDeltaMinor: x.priceDeltaMinor })),
      note: body.note ?? null,
    });
    return json(route, 201, orderJson(order));
  }
  if (method === 'POST' && sub === '/send-to-kitchen') {
    for (const i of order.items) if (i.status === 'pending') i.status = 'sent';
    return json(route, 200, orderJson(order));
  }
  if (method === 'GET' && sub === '/payments') return json(route, 200, summaryJson(order));
  if (method === 'POST' && sub === '/payments') {
    const before = summaryJson(order);
    if (before.closed) return json(route, 409, { error: 'Račun je plaćen', code: 'ORDER_CLOSED' });
    if ((body.amountMinor ?? 0) > before.remainingMinor) {
      return json(route, 409, {
        error: 'Iznos premašuje preostali dug',
        code: 'OVERPAYMENT',
        remainingMinor: before.remainingMinor,
      });
    }
    const pay: Payment = {
      id: body.id,
      methodType: body.methodType ?? 'cash',
      status: 'captured',
      amountMinor: body.amountMinor ?? 0,
      reference: body.reference ?? null,
      employeeId: body.employeeId ?? '',
      cashSessionId: body.cashSessionId ?? null,
    };
    order.payments.push(pay);
    return json(route, 201, { ...paymentJson(order, pay), summary: summaryJson(order) });
  }
  return json(route, 501, { error: `snimanje: nema odgovora za ${method} ${p}` });
}

/** Sloj preko fixture-a: bogatiji podaci i stanja licence. Sve sto ne modeluje ide dalje na fixture. */
async function demoLayer(page: Page, world: World) {
  const orders: Order[] = [];
  page.on('response', async (res) => {
    const u = new URL(res.url());
    if (
      res.request().method() === 'POST' &&
      u.pathname.endsWith('/employees/verify-pin') &&
      res.status() === 200
    ) {
      const b = await res.json().catch(() => null);
      if (b?.verified && b.csrfToken) {
        world.csrf = b.csrfToken;
        world.loggedIn = true;
      }
    }
    if (res.request().method() === 'POST' && u.pathname.endsWith('/auth/logout'))
      world.loggedIn = false;
  });
  await page.route(
    (url) =>
      /^\/api\/backend\/(auth\/me|areas|tables|catalog\/(categories|products))$/.test(
        url.pathname
      ) ||
      (url.origin === GATEWAY_ORIGIN && url.pathname.startsWith('/orders')),
    async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const p = url.pathname.replace('/api/backend', '');
      if (url.origin === GATEWAY_ORIGIN) return gatewayOrders(route, world, orders);
      if (p === '/auth/me') {
        if (!world.loggedIn) return json(route, 401, { statusCode: 401, message: 'Unauthorized' });
        // Isti oblik kao fixture, uz oznaku probnog restorana koju kasa prikazuje kao DEMO.
        return json(route, 200, {
          id: '33333333-3333-4333-8333-333333333333',
          firstName: 'Marko',
          lastName: 'Marković',
          email: 'marko@e2e.test',
          tenantId: TENANT_ID,
          tenant: { isDemo: true },
          csrfToken: world.csrf,
          permissions: [
            'orders.create',
            'orders.read',
            'orders.add_item',
            'orders.cancel_sent_item',
            'payments.view',
            'payments.void',
          ],
        });
      }
      if (p === '/areas') return json(route, 200, [AREA_HALL, AREA_GARDEN]);
      if (p === '/tables') {
        const area = url.searchParams.get('areaId') === AREA_GARDEN.id ? 'garden' : 'hall';
        return json(
          route,
          200,
          TABLE_DEFS.filter((t) => t[1] === area).map(([n, a, capacity, status, x, y, shape]) => ({
            id: tid(n),
            areaId: a === 'hall' ? AREA_HALL.id : AREA_GARDEN.id,
            number: n,
            name: null,
            capacity,
            status: world.occupied.has(n)
              ? 'occupied'
              : status === 'occupied'
                ? 'occupied'
                : status,
            position: { x, y },
            settings: { shape },
            isActive: true,
          }))
        );
      }
      if (p === '/catalog/categories') return json(route, 200, Object.values(CAT));
      if (p === '/catalog/products')
        return json(route, 200, {
          data: PRODUCTS,
          meta: { page: 1, limit: 500, total: PRODUCTS.length },
        });
      return route.fallback();
    }
  );
}

async function setup(page: Page, theme: (typeof THEMES)[number], world: World) {
  await page.addInitScript((t) => {
    try {
      localStorage.setItem('theme', t);
    } catch {
      /* ignore */
    }
  }, theme);
  await page.clock.setFixedTime(new Date('2026-12-23T12:40:00'));
  await demoLayer(page, world);
}

const newWorld = (): World => ({ lock: null, occupied: new Set(), csrf: '', loggedIn: false });

async function snap(page: Page, theme: string, name: string, wait = 500) {
  await page.waitForTimeout(wait);
  await page.screenshot({ path: path.join(SHOTS, `${name}-${theme}.png`) });
  console.log('slika', `${name}-${theme}`);
}

async function dump(page: Page, label: string) {
  if (!process.env.KASIR_DUMP) return;
  const text = await page.evaluate(() =>
    document.body.innerText.replace(/[ \t]+/g, ' ').slice(0, 900)
  );
  const buttons = await page.$$eval('button', (bs) =>
    bs
      .map((b) => b.getAttribute('aria-label') || (b.innerText || '').trim().replace(/\s+/g, ' '))
      .filter(Boolean)
      .slice(0, 50)
  );
  console.log(`--- ${label} @ ${page.url()}\n${text}\n--- dugmad: ${JSON.stringify(buttons)}`);
}

const freeTable = (page: Page, n: number) =>
  page.locator(`button.floor-table[aria-label^="Sto ${n},"]`);
const tile = (page: Page, name: string) => page.locator('button.product-tile', { hasText: name });

async function toTables(page: Page) {
  await page.goto('/');
  await page.waitForLoadState('networkidle').catch(() => {});
  await loginAsCashier(page);
  await expect(page.getByRole('heading', { name: 'Izbor stola' })).toBeVisible();
  await page.waitForTimeout(600);
}

const IS_GW = process.env.KASIR_SERVER === 'gateway';

/** Dodaje Espreso na sto 1 pa podesi stanje (licenca, bez oblaka) i pokusa novi artikal. */
async function openTableWithOneItem(page: Page) {
  await toTables(page);
  await freeTable(page, 1).click();
  await expect(page.getByRole('heading', { name: /^Narudžba/ })).toBeVisible();
  await tile(page, 'Espreso').click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /^Dodaj/ })
    .click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

for (const theme of THEMES) {
  if (ONLY && !ONLY.includes(theme)) continue;

  // Pravi ekran prijave: kasa koju servira gateway (samo PIN, bez sifre zaposlenog).
  plain.describe(`${theme} prijava (gateway)`, () => {
    plain.skip(!IS_GW, 'trazi gateway build (KASIR_SERVER=gateway)');
    plain.use({ viewport: { width: 1280, height: 1100 } }); // kartica prijave je visoka
    async function pairedTill(page: Page, verify: (route: Route) => Promise<void>) {
      await page.addInitScript(
        ([t, id, cred, tenant]) => {
          localStorage.setItem('theme', t);
          localStorage.setItem('pos_gateway_device_id', id);
          localStorage.setItem('pos_gateway_device_credential', cred);
          localStorage.setItem('pos_gateway_device_tenant_id', tenant);
        },
        [theme, DEVICE_ID, DEVICE_CREDENTIAL, TENANT_ID]
      );
      await page.route('**/api/backend/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith('/employees/verify-pin')) return verify(route);
        return json(route, 401, { message: 'Unauthorized' });
      });
      await page.goto(`${GW_BUILD}/kasa/login`);
      await plainExpect(page.getByText('Unesite PIN')).toBeVisible({ timeout: 45_000 }); // prvo ucitavanje: Vite hladan start
    }
    plain('prazan keypad', async ({ page }) => {
      await pairedTill(page, (r) => json(r, 200, { verified: false }));
      await snap(page, theme, 'prijava');
    });
    plain('nema veze sa oblakom', async ({ page }) => {
      await pairedTill(page, (r) => json(r, 502, { message: 'Bad Gateway' }));
      await tapDigits(page, EMPLOYEE_PIN);
      await page.getByRole('button', { name: 'Prijava', exact: true }).click();
      await plainExpect(page.getByRole('alert')).toContainText('Nema veze sa oblakom');
      await snap(page, theme, 'prijava-nema-veze'); // PIN se posle odbijanja brise sa ekrana
    });
  });

  test.describe(`${theme} licenca i veza`, () => {
    test.skip(IS_GW, 'trazi build koji servira oblak');
    for (const kind of ['expired', 'suspended'] as const) {
      test(`licenca ${kind}`, async ({ page }) => {
        const world = newWorld();
        await setup(page, theme, world);
        await openTableWithOneItem(page);
        world.lock = kind;
        await tile(page, 'Domaća kafa').click();
        await page
          .getByRole('dialog')
          .getByRole('button', { name: /^Dodaj/ })
          .click();
        await dump(page, `licenca-${kind}`);
        await expect(page.getByTestId('licence-lock-banner')).toBeVisible();
        await page
          .getByRole('dialog')
          .getByRole('button', { name: 'Otkaži' })
          .click()
          .catch(() => {});
        await snap(page, theme, kind === 'expired' ? 'licenca-istekla' : 'licenca-blokirana');
      });
    }

    test('nema interneta', async ({ page }) => {
      const world = newWorld();
      await setup(page, theme, world);
      await openTableWithOneItem(page);
      // Internet pao: sve sto ide ka oblaku ne uspeva, gateway u lokalu radi.
      await page.route('**/api/backend/**', (route) => route.abort('connectionrefused'));
      await tile(page, 'Domaća kafa').click();
      await page
        .getByRole('dialog')
        .getByRole('button', { name: /^Dodaj/ })
        .click();
      await expect(page.getByText('Domaća kafa').first()).toBeVisible();
      await page.getByRole('button', { name: /^Pošalji u kuhinju/ }).click();
      await page.waitForTimeout(800);
      await dump(page, 'offline-racun');
      await snap(page, theme, 'nema-interneta-racun');
      await page.getByRole('button', { name: 'Naplati', exact: true }).click();
      await page.waitForTimeout(1500);
      await dump(page, 'offline-naplata');
      await snap(page, theme, 'nema-interneta-naplata');
    });
  });

  test.describe(theme, () => {
    test.skip(IS_GW, 'trazi build koji servira oblak');
    test('osnovni tok: sto, artikli, kuhinja, naplata', async ({ page, backend }) => {
      const world = newWorld();
      await setup(page, theme, world);
      backend.scenario.fiscalComplianceMode = 'required';

      // Prazan keypad sa prijave (verzija koju servira oblak ima i polje za sifru; pravi ekran
      // kase na gateway-u je snimljen u posebnom testu ispod).
      await toTables(page);
      await dump(page, 'stolovi');
      await snap(page, theme, 'stolovi');

      await freeTable(page, 1).click();
      await expect(page.getByRole('heading', { name: /^Narudžba/ })).toBeVisible();
      await page.waitForTimeout(600);
      await dump(page, 'racun-prazan');
      await snap(page, theme, 'racun-prazan');

      // Artikal bez opcija: dijalog za kolicinu.
      await tile(page, 'Espreso').click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await page
        .getByRole('dialog')
        .getByRole('button', { name: '2', exact: true })
        .click()
        .catch(() => {});
      await dump(page, 'kolicina');
      await snap(page, theme, 'artikal-kolicina');
      await page
        .getByRole('dialog')
        .getByRole('button', { name: /^Dodaj/ })
        .click();
      await expect(page.getByRole('dialog')).toHaveCount(0);

      // Artikal sa opcijama.
      await page.getByRole('button', { name: 'Hrana' }).click();
      await tile(page, 'Pljeskavica').click();
      const dlg = page.getByRole('dialog');
      await expect(dlg).toBeVisible();
      await dump(page, 'opcije');
      await dlg.locator('button.item-chip', { hasText: 'Pečeni krompir' }).click();
      await dlg.locator('button.item-chip', { hasText: 'Kajmak' }).click();
      await dlg.locator('button.item-chip', { hasText: 'Bez luka' }).first().click();
      await snap(page, theme, 'artikal-opcije');
      await dlg.getByRole('button', { name: /^Dodaj/ }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);

      await dump(page, 'racun-stavke');
      await snap(page, theme, 'racun-stavke');

      await page.getByRole('button', { name: /^Pošalji u kuhinju/ }).click();
      await expect(page.getByText('Poslato').first()).toBeVisible();
      world.occupied.add(1);
      await dump(page, 'racun-poslato');
      await snap(page, theme, 'racun-poslato');

      await page.getByRole('button', { name: 'Naplati', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Naplata', exact: true })).toBeVisible();
      await page.waitForTimeout(800);
      await dump(page, 'naplata');
      await snap(page, theme, 'naplata');

      // Deljenje racuna na dva dela: prvi deo gotovinom, drugi karticom.
      await page.getByRole('button', { name: /^Podeli na \d+$/ }).click();
      await dump(page, 'podeli');
      await snap(page, theme, 'naplata-podeli');
      await page.getByRole('button', { name: 'C', exact: true }).click();
      await tapDigits(page, '500'); // gost daje 500,00 za deo od 300,00
      await dump(page, 'kusur');
      await snap(page, theme, 'naplata-gotovina');
      await page.getByRole('button', { name: 'Naplati gotovinom', exact: true }).click();
      await expect(page.getByText('Vratite kusur')).toBeVisible();
      await dump(page, 'posle-prvog-dela');
      await snap(page, theme, 'naplata-kusur');

      await page.getByRole('button', { name: 'Kartica', exact: true }).click();
      await dump(page, 'kartica');
      await snap(page, theme, 'naplata-kartica');
      await page.getByRole('button', { name: 'Plaćeno na terminalu' }).click();
      await expect(page.getByText('Preostalo')).toBeVisible();
      await page.getByRole('button', { name: 'Gotovina', exact: true }).click();
      await page.getByRole('button', { name: 'Naplati gotovinom', exact: true }).click();
      await page.getByRole('button', { name: 'Nastavi', exact: true }).waitFor({ timeout: 12000 });
      await dump(page, 'fiskalni');
      await snap(page, theme, 'naplata-fiskalni');

      world.occupied.delete(1);
      await page.getByRole('button', { name: 'Nastavi', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Izbor stola' })).toBeVisible();
      await dump(page, 'stolovi-posle');
      await snap(page, theme, 'stolovi-posle-naplate');
    });
  });
}
