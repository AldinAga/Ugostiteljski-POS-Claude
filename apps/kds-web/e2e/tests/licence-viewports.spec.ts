import { createRequire } from 'node:module';
import { expect, test } from '../pw';
import type { Page } from '@playwright/test';

// The licence states on a 1024x768 tablet and a 375 px phone, the sizes licence-expired.spec.ts and
// axe.spec.ts (config projects 1920x1080 and 1280x800) do not reach. Per state, viewport, screen and
// colour scheme: axe, exactly one live region carrying licence text, the message inside the screen
// without covering a control, and touch targets of 44px. Mock layer only, invented credentials.
// shortcut: pinned store path as in axe.spec.ts, replace with a devDependency once the lockfile may change.
const AXE = createRequire(import.meta.url).resolve(
  '../../../../node_modules/.pnpm/axe-core@4.13.0/node_modules/axe-core/axe.min.js'
);

const iso = (minAgo: number) => new Date(Date.now() - minAgo * 60000).toISOString();
const json = (status: number, body: unknown) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

type State = {
  name: string;
  status: { state: string; reason: string | null };
  /** The 402 every KDS read gets (docs/licence-402-contract-for-clients.md), or none. */
  refusal: { code: string; reason?: string } | null;
  /** licenceLockMessage's text; null: no lock, nothing may be said. */
  text: string | null;
};
const STATES: State[] = [
  { name: 'grace', status: { state: 'GRACE', reason: null }, refusal: null, text: null },
  {
    // A real expiry keeps the expiry routes (board, expo, stations) open: reading is promised.
    name: 'expired',
    status: { state: 'EXPIRED', reason: 'expired' },
    refusal: null,
    text: 'Licenca je istekla. Postojeće narudžbe možete pregledati i završavati; nove narudžbe i izmene su zaključane.',
  },
  {
    name: 'suspended',
    status: { state: 'EXPIRED', reason: 'suspended' },
    refusal: { code: 'licence_blocked', reason: 'suspended' },
    text: 'Licenca je blokirana. Obratite se podršci.',
  },
  {
    name: 'none',
    status: { state: 'NONE', reason: null },
    refusal: { code: 'no_entitlement' },
    text: 'Nema aktivne licence. Obratite se podršci.',
  },
];

// layout: the app has a layout for this width. kds-web has no phone layout (no narrow media query):
// at 375 px the shell header fills the screen and the top bar runs off the right edge in every
// licence state, grace too. Those placement checks are logged there, not asserted, until it gets one.
const SIZES = [
  { name: 'tablet-1024x768', width: 1024, height: 768, layout: true },
  { name: 'phone-375x667', width: 375, height: 667, layout: false },
];

const item = (id: string, name: string) => ({
  id,
  productName: name,
  variantName: null,
  quantity: 2,
  kitchenStation: 'KUH',
  note: null,
  seatNumber: null,
  course: null,
  displayOrder: 1,
  sentAt: iso(4),
  elapsedSeconds: 240,
  slaState: 'ok',
  status: 'sent',
  modifiers: [],
});
const boardOrder = (id: string, table: string) => ({
  orderId: id,
  orderNumber: id,
  status: 'sent',
  type: 'dine_in',
  guestCount: 2,
  tableId: id,
  tableName: table,
  areaName: 'Bašta',
  note: null,
  openedAt: iso(4),
  elapsedSeconds: 240,
  slaState: 'ok',
  items: [item(`i${id}`, 'Ćevapi u lepinji')],
  readyItems: [],
});
const expoOrder = (id: string, table: string, ready: boolean) => ({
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
      oldestQueuedAt: iso(4),
      readyAt: ready ? iso(0) : null,
    },
  ],
  overallState: ready ? 'READY' : 'IN_PROGRESS',
  allReady: ready,
  oldestQueuedAt: iso(4),
  allReadyAt: ready ? iso(0) : null,
});

async function mock(page: Page, s: State) {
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
    if (url.includes('/licence/status')) return route.fulfill(json(200, s.status));
    if (url.includes('/tenants/me/branding'))
      return route.fulfill(json(200, { name: 'Restoran Test', logoUrl: null, primaryColor: null }));
    if (s.refusal && url.includes('/kds/'))
      return route.fulfill(
        json(402, { statusCode: 402, message: 'Licenca.', error: 'Payment Required', ...s.refusal })
      );
    if (url.includes('/kds/stations'))
      return route.fulfill(
        json(200, [
          {
            id: 'st-0',
            tenantId: 't',
            locationId: 'loc-mock',
            code: 'KUH',
            name: 'Kuhinja',
            displayOrder: 0,
            settings: {},
            isActive: true,
            createdAt: iso(0),
            updatedAt: iso(0),
          },
        ])
      );
    if (url.includes('/kds/board'))
      return route.fulfill(
        json(200, {
          station: { id: 'st-0', code: 'KUH', name: 'Kuhinja' },
          orders: [boardOrder('12', 'Sto 4'), boardOrder('13', 'Sto 7')],
        })
      );
    if (url.includes('/kds/expo'))
      return route.fulfill(
        json(200, { orders: [expoOrder('12', 'Sto 4', true), expoOrder('13', 'Sto 7', false)] })
      );
    return route.fulfill(json(200, {}));
  });
}

/** Everything the audit reads off one rendered screen. */
async function measure(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  return page.evaluate(() => {
    const live = [...document.querySelectorAll('[role=status],[role=alert],[aria-live]')];
    const licenceRegions = live.filter((e) => /licenc/i.test(e.textContent ?? ''));
    const msg = licenceRegions[0] as HTMLElement | undefined;
    const r = msg?.getBoundingClientRect();
    const targets = [...document.querySelectorAll('button, a[href]')]
      .map((e) => ({
        t: (e.textContent || e.getAttribute('aria-label') || '').trim(),
        r: e.getBoundingClientRect(),
      }))
      .filter((x) => x.r.width > 0);
    const hit = (a: DOMRect, b: DOMRect) =>
      a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    return {
      licenceRegions: licenceRegions.length,
      text: msg?.textContent ?? null,
      fontPx: msg ? parseFloat(getComputedStyle(msg).fontSize) : null,
      // The message inside the viewport, not cut at any edge.
      msgOut: r ? r.left < 0 || r.right > innerWidth || r.top < 0 || r.bottom > innerHeight : false,
      covered: r ? targets.filter((x) => hit(r, x.r)).map((x) => x.t) : [],
      pageOverflowX: document.documentElement.scrollWidth - innerWidth,
      // Overflow inside a scroll container never widens the page: a control past the right edge.
      controlsOffRight: targets.filter((x) => x.r.right > innerWidth + 1).map((x) => x.t),
      // How much of the board (Station .board, Expo .grid) is on screen.
      boardVisiblePx: (() => {
        const b = document.querySelector('[data-no-select]')?.getBoundingClientRect();
        return b ? Math.round(Math.min(b.bottom, innerHeight) - Math.max(b.top, 0)) : null;
      })(),
      small: targets
        .filter((x) => x.r.width < 44 || x.r.height < 44)
        .map((x) => `${x.t}:${x.r.width.toFixed(2)}x${x.r.height.toFixed(2)}`),
    };
  });
}

async function axeSerious(page: Page) {
  await page.addScriptTag({ path: AXE });
  const violations = await page.evaluate(async () => {
    type V = { id: string; impact: string; nodes: { target: unknown[]; failureSummary: string }[] };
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
  return violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
}

for (const s of STATES) {
  for (const size of SIZES) {
    for (const scheme of ['light', 'dark'] as const) {
      test(`licenca ${s.name}, ${size.name}, ${scheme}`, async ({ page }, info) => {
        // The size is set here, so one config project is enough.
        test.skip(info.project.name !== '1920x1080', 'viewport set in the test');
        await page.setViewportSize({ width: size.width, height: size.height });
        await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
        await mock(page, s);
        const readable = s.refusal === null;
        for (const screen of [
          // Dashboard has no banner: only a refused station list says why, in its own alert.
          { name: 'Dashboard', path: '/kuhinja/', ready: readable ? 'Kuhinja' : s.text },
          { name: 'Station', path: '/kuhinja/station/st-0', ready: 'Ćevapi u lepinji' },
          { name: 'Expo', path: '/kuhinja/expo', ready: 'Sto 4' },
        ]) {
          await page.goto(screen.path);
          if (s.text && screen.name !== 'Dashboard')
            await expect(page.getByTestId('licence-banner')).toHaveText(s.text);
          if (readable) await expect(page.getByText(screen.ready!).first()).toBeVisible();
          else await expect(page.getByText(s.text!).first()).toBeVisible();
          // A blocked or missing licence hides the board: no order may show.
          if (!readable) await expect(page.getByText('Sto 4')).toBeHidden();
          await page.waitForTimeout(300);

          const m = await measure(page);
          const where = `${screen.name} ${s.name} ${size.name} ${scheme}`;
          console.log(`measure ${where} ${JSON.stringify(m)}`);
          const saysLicence = s.text !== null && (screen.name !== 'Dashboard' || !readable);
          // Soft: one run reports every screen, not only the first that fails.
          expect.soft(m.licenceRegions, `${where}: licence live regions`).toBe(saysLicence ? 1 : 0);
          if (saysLicence) {
            expect.soft(m.text, where).toBe(s.text);
            // --font-size-md (24px), the summary bar's size: the lock is not the smallest text on screen.
            expect.soft(m.fontPx!, `${where}: message font px`).toBeGreaterThanOrEqual(24);
            if (size.layout) {
              expect.soft(m.msgOut, `${where}: message off screen`).toBe(false);
              expect.soft(m.covered, `${where}: message covers controls`).toEqual([]);
            }
          }
          expect.soft(m.pageOverflowX, `${where}: horizontal overflow px`).toBeLessThanOrEqual(0);
          if (size.layout) {
            expect.soft(m.controlsOffRight, `${where}: controls past the right edge`).toEqual([]);
            // An expiry promises reading: the board must be on screen next to the banner.
            if (readable && screen.name !== 'Dashboard')
              await expect.soft(page.getByText('Sto 4').first()).toBeInViewport();
          }
          expect.soft(m.small, `${where}: targets < 44px`).toEqual([]);
          const bad = await axeSerious(page);
          expect.soft(bad, `${where}: axe ${JSON.stringify(bad, null, 2)}`).toEqual([]);
        }
      });
    }
  }
}

// OPEN FINDING, not fixed here (needs a wording decision): a PIN check refused with 402 under an
// expiry fills two licence regions at once. The dialog's alert says "Licenca je istekla. Obratite se
// podršci." while the banner behind it promises reading and finishing. Measured with the status
// EXPIRED and with GRACE (both fill in the same moment then). aria-modal does not silence a live
// region outside the dialog in every screen reader. Un-fixme once one region carries the licence.
test.fixme('PIN menadžera odbijen sa 402 pod isteklom licencom: jedan region o licenci', async ({
  page,
}, info) => {
  test.skip(info.project.name !== '1920x1080', 'viewport set in the test');
  await page.setViewportSize({ width: 1024, height: 768 });
  await mock(page, STATES[1]);
  await page.route('**/api/backend/employees/verify-manager-pin', (route) =>
    route.fulfill(
      json(402, {
        statusCode: 402,
        message: 'Licenca.',
        error: 'Payment Required',
        code: 'subscription_expired',
        reason: 'expired',
      })
    )
  );
  await page.goto('/kuhinja/station/st-0');
  await expect(page.getByTestId('licence-banner')).toHaveText(STATES[1].text!);
  await page.getByRole('button', { name: 'Promeni stanicu' }).click();
  await page.getByRole('dialog').locator('input').fill('1234');
  await page.getByRole('dialog').locator('input').press('Enter');
  await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
  await expect(
    page.locator('[role=status],[role=alert],[aria-live]').filter({ hasText: /Licenc/ })
  ).toHaveCount(1);
});
