// MOCK-layer screenshots of the KDS Expo screen (no staging login, no real credentials).
// Run: start kds-web with  VITE_SERVED_BY_GATEWAY=1 pnpm exec vite --port 5199
// then:  PLAYWRIGHT_PATH=<path to playwright package> node shots.mjs
// The device credential below is invented; every /api/backend call is answered by page.route.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH);
const out = dirname(fileURLToPath(import.meta.url));
const BASE = process.env.KDS_URL ?? 'http://localhost:5199/kuhinja/expo';

const iso = (minAgo) => new Date(Date.now() - minAgo * 60000).toISOString();
const st = (id, name, status, ago) => ({
  stationId: id,
  stationCode: id,
  stationName: name,
  status,
  ticketCount: 1,
  oldestQueuedAt: iso(ago),
  readyAt: status === 'ready' ? iso(1) : null,
});
const order = (n, table, stations, ago, allReady = false) => ({
  orderId: `o${n}`,
  orderNumber: n,
  status: 'sent',
  tableId: `t${n}`,
  tableName: table,
  areaName: 'Bašta',
  stations,
  overallState: allReady ? 'READY' : 'IN_PROGRESS',
  allReady,
  oldestQueuedAt: iso(ago),
  allReadyAt: allReady ? iso(1) : null,
});

const before = [
  order(1, 'Sto 4', [st('k', 'Kuhinja', 'ready', 9), st('r', 'Roštilj', 'ready', 9)], 9, true),
  order(2, 'Sto 7', [st('k', 'Kuhinja', 'preparing', 6), st('d', 'Poslastice', 'queued', 6)], 6),
  order(3, 'Sto 9', [st('k', 'Kuhinja', 'queued', 2)], 2),
];
// Storno: Sto 9 is voided (gone from the feed); on Sto 7 the dessert line is cancelled.
const after = [
  before[0],
  order(2, 'Sto 7', [st('k', 'Kuhinja', 'preparing', 6), st('d', 'Poslastice', 'cancelled', 6)], 6),
];

let feed = before;
const browser = await chromium.launch();
for (const [name, viewport] of [
  ['1280x800', { width: 1280, height: 800 }],
  ['tablet-768x1024', { width: 768, height: 1024 }],
]) {
  const ctx = await browser.newContext({ viewport });
  await ctx.addInitScript(() => {
    localStorage.setItem('kds_gateway_device_id', 'mock-device');
    localStorage.setItem('kds_gateway_device_credential', 'mock-credential-not-real');
    localStorage.setItem('kds_gateway_device_tenant_id', 'mock-tenant');
    localStorage.setItem(
      'kds_settings',
      JSON.stringify({ state: { locationId: 'loc-mock' }, version: 0 })
    );
  });
  const page = await ctx.newPage();
  await page.route('**/api/backend/**', (route) => {
    const url = route.request().url();
    const body = url.includes('/kds/expo') ? { orders: feed } : {};
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
  });
  feed = before;
  await page.goto(BASE);
  await page.getByRole('heading', { name: 'Sto 9' }).waitFor();
  await page.screenshot({ path: join(out, `expo-before-storno-${name}.png`) });
  feed = after;
  await page.getByRole('heading', { name: 'Sto 9' }).waitFor({ state: 'detached', timeout: 10000 });
  await page.getByText('Otkazano').waitFor();
  await page.screenshot({ path: join(out, `expo-after-storno-${name}.png`) });
  await ctx.close();
}
await browser.close();
console.log('done');
