import { createRequire } from 'node:module';
import { expect, test } from '../pw';
import type { Page } from '@playwright/test';

// axe-core WCAG 2.1 A/AA pass over every screen at both viewports (projects in the config).
// Mock layer only. axe is loaded from the pnpm store so no dependency is added to the lockfile.
// shortcut: pinned store path, replace with a devDependency once the lockfile may change.
const AXE = createRequire(import.meta.url).resolve(
  '../../../../node_modules/.pnpm/axe-core@4.13.0/node_modules/axe-core/axe.min.js'
);

const iso = (minAgo: number) => new Date(Date.now() - minAgo * 60000).toISOString();
const json = (body: unknown) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify(body),
});
const item = (id: string, name: string, min: number, sla: string) => ({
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
});
const order = (id: string, table: string, min: number, sla: string) => ({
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
  items: [item(`i${id}`, 'Ćevapi u lepinji', min, sla)],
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
      stationId: 'st-0',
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

async function mock(page: Page, paired: boolean) {
  if (paired)
    await page.addInitScript(() => {
      localStorage.setItem('kds_gateway_device_id', 'mock-device');
      localStorage.setItem('kds_gateway_device_credential', 'mock-credential-not-real');
      localStorage.setItem('kds_gateway_device_tenant_id', 'mock-tenant');
      localStorage.setItem(
        'kds_settings',
        JSON.stringify({ state: { locationId: 'loc-mock' }, version: 0 })
      );
    });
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
            order('12', 'Sto 4', 3, 'ok'),
            order('13', 'Sto 7', 9, 'warning'),
            order('14', 'Sto 2', 18, 'critical'),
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

const SCREENS = [
  { name: 'Dashboard', path: '/kuhinja/', paired: true, ready: 'Izaberite stanicu' },
  { name: 'Station', path: '/kuhinja/station/st-0', paired: true, ready: 'Ćevapi u lepinji' },
  { name: 'Expo', path: '/kuhinja/expo', paired: true, ready: 'Sto 4' },
  { name: 'Settings', path: '/kuhinja/settings', paired: true, ready: null },
  { name: 'Login', path: '/kuhinja/login', paired: false, ready: null },
  { name: 'Pairing', path: '/kuhinja/pairing', paired: false, ready: null },
];

for (const scheme of ['light', 'dark'] as const) {
  for (const s of SCREENS) {
    test(`axe ${s.name}, ${scheme} tema`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      await mock(page, s.paired);
      await page.goto(s.path);
      if (s.ready) await expect(page.getByText(s.ready).first()).toBeVisible();
      else await expect(page.locator('main, h1').first()).toBeVisible();
      await page.waitForTimeout(500);
      await page.addScriptTag({ path: AXE });
      const violations = await page.evaluate(async () => {
        type V = {
          id: string;
          impact: string;
          nodes: { target: unknown[]; failureSummary: string }[];
        };
        const axe = (
          window as unknown as {
            axe: { run: (c: Document, o: object) => Promise<{ violations: V[] }> };
          }
        ).axe;
        const r = await axe.run(document, {
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
        });
        return r.violations.map((v) => ({
          id: v.id,
          impact: v.impact,
          nodes: v.nodes.map((n) => n.target.join(' ') + ' :: ' + n.failureSummary),
        }));
      });
      const bad = violations.filter(
        (v: { impact: string }) => v.impact === 'serious' || v.impact === 'critical'
      );
      expect(bad, JSON.stringify(violations, null, 2)).toEqual([]);
    });
  }
}
