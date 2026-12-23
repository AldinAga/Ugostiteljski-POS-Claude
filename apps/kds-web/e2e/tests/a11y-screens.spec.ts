import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '../pw';
import type { Page } from '@playwright/test';

// Screenshots of the three main screens in both colour schemes. Mock layer only, no real data.
const SHOTS = join(dirname(fileURLToPath(import.meta.url)), '../screenshots');
mkdirSync(SHOTS, { recursive: true });

const iso = (minAgo: number) => new Date(Date.now() - minAgo * 60000).toISOString();
const json = (body: unknown) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

const item = (id: string, name: string, min: number, sla: string, extra = {}) => ({
  id,
  productName: name,
  variantName: null,
  quantity: 2,
  kitchenStation: 'KUH',
  note: null,
  seatNumber: null,
  course: null,
  displayOrder: 1,
  sentAt: iso(min),
  elapsedSeconds: min * 60,
  slaState: sla,
  status: 'sent',
  modifiers: [],
  ...extra,
});

const order = (id: string, table: string, min: number, sla: string, items: unknown[]) => ({
  orderId: id,
  orderNumber: id,
  status: 'sent',
  type: 'dine_in',
  guestCount: 2,
  tableId: id,
  tableName: table,
  areaName: 'Bašta',
  note: null,
  openedAt: iso(min),
  elapsedSeconds: min * 60,
  slaState: sla,
  items,
  readyItems: [],
});

const expo = (id: string, table: string, min: number, ready: boolean) => ({
  orderId: id,
  orderNumber: id,
  status: 'sent',
  tableId: id,
  tableName: table,
  areaName: 'Bašta',
  stations: [
    {
      stationId: 'st-1',
      stationCode: 'KUH',
      stationName: 'Kuhinja',
      status: ready ? 'ready' : 'preparing',
      ticketCount: 1,
      oldestQueuedAt: iso(min),
      readyAt: ready ? iso(0) : null,
    },
  ],
  overallState: ready ? 'READY' : 'IN_PROGRESS',
  allReady: ready,
  oldestQueuedAt: iso(min),
  allReadyAt: ready ? iso(0) : null,
});

async function mock(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('kds_gateway_device_id', 'mock-device');
    localStorage.setItem('kds_gateway_device_credential', 'mock-credential-not-real');
    localStorage.setItem('kds_gateway_device_tenant_id', 'mock-tenant');
    localStorage.setItem(
      'kds_settings',
      JSON.stringify({ state: { locationId: 'loc-mock' }, version: 0 })
    );
  });
  // A dead socket keeps the board on its polling path.
  await page.routeWebSocket(/.*/, (ws) => ws.close());
  await page.route('**/api/backend/**', (route) => {
    const url = route.request().url();
    if (url.includes('/tenants/me/branding'))
      return route.fulfill(json({ name: 'Restoran Test', logoUrl: null, primaryColor: null }));
    if (url.includes('/kds/stations'))
      return route.fulfill(
        json(
          ['KUH', 'ROS'].map((code, i) => ({
            id: `st-${i}`,
            tenantId: 't',
            locationId: 'loc-mock',
            code,
            name: code === 'KUH' ? 'Kuhinja' : 'Roštilj',
            displayOrder: i,
            settings: {},
            isActive: i === 0,
            createdAt: iso(0),
            updatedAt: iso(0),
          }))
        )
      );
    if (url.includes('/kds/board'))
      return route.fulfill(
        json({
          station: { id: 'st-0', code: 'KUH', name: 'Kuhinja' },
          orders: [
            order('12', 'Sto 4', 3, 'ok', [item('a', 'Gulaš', 3, 'ok')]),
            order('13', 'Sto 7', 9, 'warning', [
              item('b', 'Pljeskavica', 9, 'warning', {
                note: 'bez luka',
                modifiers: [{ id: 'm', name: 'Extra sir', quantity: 1, priceDeltaMinor: 100 }],
              }),
              item('c', 'Pomfrit', 9, 'warning'),
            ]),
            order('14', 'Sto 2', 18, 'critical', [item('d', 'Ćevapi u lepinji', 18, 'critical')]),
          ],
        })
      );
    if (url.includes('/kds/expo'))
      return route.fulfill(
        json({
          orders: [
            expo('12', 'Sto 4', 3, true),
            expo('13', 'Sto 7', 9, false),
            expo('14', 'Sto 2', 18, false),
          ],
        })
      );
    return route.fulfill(json({}));
  });
}

for (const scheme of ['light', 'dark'] as const) {
  test(`ekrani, ${scheme} tema`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await mock(page);
    const shot = (n: string) => page.screenshot({ path: join(SHOTS, `${n}-${scheme}.png`) });

    await page.goto('/kuhinja/');
    await expect(page.getByRole('heading', { name: 'Izaberite stanicu' })).toBeVisible();
    await shot('dashboard');

    await page.goto('/kuhinja/station/st-0');
    await expect(page.getByText('Pljeskavica')).toBeVisible();
    await shot('station');

    await page.goto('/kuhinja/expo');
    await expect(page.getByRole('heading', { name: 'Sto 4' })).toBeVisible();
    await shot('expo');
  });
}

// A reloaded kiosk nobody touched: the browser holds sound, and the cook must see it at tablet size.
test('zakljucan zvuk, tablet 1024x768 sa velikim fontom', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await mock(page);
  await page.addInitScript(() => {
    // largeFonts stays at its default (on); sound on, as a kitchen would run it.
    localStorage.setItem(
      'kds_settings',
      JSON.stringify({ state: { locationId: 'loc-mock', soundEnabled: true }, version: 0 })
    );
    // A context the autoplay policy holds until a tap, whatever headless Chromium would allow.
    class LockedCtx {
      state = 'suspended';
      resume() {
        // As the real policy: resume() outside a user activation leaves it suspended.
        if (navigator.userActivation.isActive) this.state = 'running';
        return Promise.resolve();
      }
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = LockedCtx;
  });
  await page.goto('/kuhinja/station/st-0');
  await expect(page.getByText('Pljeskavica')).toBeVisible();
  await expect(page.locator('html')).toHaveClass(/kds-large-fonts/);

  const hint = page.getByText('Zvuk je zaključan: dodirnite ekran za zvuk');
  await expect(hint).toBeVisible();
  const fit = await hint.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const bar = el.parentElement!;
    return {
      right: r.right,
      bar: bar.scrollWidth - bar.clientWidth,
      page: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  expect(fit.right).toBeLessThanOrEqual(1024);
  expect(fit.bar, 'summary bar overflows').toBeLessThanOrEqual(0);
  expect(fit.page, 'page scrolls sideways').toBeLessThanOrEqual(0);

  // The first tap unlocks it and the hint goes (the clock re-renders every second).
  await page.mouse.click(5, 740);
  await expect(hint).toBeHidden({ timeout: 3000 });
});

// Station and Expo at wall-screen and tablet sizes; tablet buttons must be at least 44px.
const SIZES = [
  { name: '1920x1080', width: 1920, height: 1080 },
  { name: 'tablet-1024x768', width: 1024, height: 768 },
  { name: 'tablet-768x1024', width: 768, height: 1024 },
];
for (const size of SIZES) {
  test(`velicine, ${size.name}`, async ({ page }) => {
    await page.setViewportSize({ width: size.width, height: size.height });
    await mock(page);
    for (const [route, ready, file] of [
      ['/kuhinja/station/st-0', 'Pljeskavica', 'station'],
      ['/kuhinja/expo', 'Sto 4', 'expo'],
    ] as const) {
      await page.goto(route);
      await expect(page.getByText(ready).first()).toBeVisible();
      await page.screenshot({ path: join(SHOTS, `${file}-${size.name}.png`) });
      const small = await page.$$eval('button, a[href]', (els) =>
        els
          .map((e) => ({
            t: (e.textContent || e.getAttribute('aria-label') || '').trim(),
            r: e.getBoundingClientRect(),
          }))
          .filter((x) => x.r.width > 0 && (x.r.width < 44 || x.r.height < 44))
          .map((x) => `${x.t}:${Math.round(x.r.width)}x${Math.round(x.r.height)}`)
      );
      expect(small, `${file} targets < 44px`).toEqual([]);
    }
  });
}
