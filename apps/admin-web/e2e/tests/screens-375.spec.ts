/**
 * Svi ekrani admin-web na telefonu (375 px) u obe teme. Za svaki ekran: snimak celog ekrana u
 * prilogu testa (HTML izveštaj na CI), provera da nema vodoravnog preliva i da dugmad i polja
 * u glavnom delu nisu niža od 40 px. Provere su meke: jedan ekran koji pada ne sakriva ostale.
 * Podaci su prazne liste (backend.lenientReads); ovde se gleda raspored, ne sadržaj.
 */
import type { Page } from '@playwright/test';
import { expect, test, useTheme, type Theme } from '../fixtures/backend';

test.use({ viewport: { width: 375, height: 812 } });

const MIN_TARGET_PX = 40;

const DASHBOARD_ROUTES = [
  '/',
  '/catalog',
  '/inventory',
  '/items',
  '/locations',
  '/locations/compare',
  '/locations/connect',
  '/magacin',
  '/mcp-kljucevi',
  '/pretplata',
  '/procurement',
  '/prvo-pokretanje',
  '/reports',
  '/settings',
  '/staff',
  '/tables',
  '/units-of-measure',
];
const AUTH_ROUTES = ['/login', '/aktivacija', '/uredjaj'];

const slug = (route: string) => (route === '/' ? 'pocetna' : route.slice(1).replace(/\//g, '-'));

async function shortTargets(page: Page) {
  return page.evaluate((min) => {
    const root = document.querySelector('main') ?? document.body;
    return Array.from(root.querySelectorAll<HTMLElement>('button, input, select, a[href]'))
      .filter((el) => {
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        // Checkboxes, radios and file pickers are operated through their label; sr-only inputs are
        // clipped to 1px on purpose; a link inside running text is exempt (WCAG 2.5.8).
        const type = el instanceof HTMLInputElement ? el.type : '';
        if (['checkbox', 'radio', 'file'].includes(type)) return false;
        if (r.width <= 2 || r.height <= 2) return false;
        if (el.closest('footer')) return false;
        return (
          r.width > 0 &&
          r.height > 0 &&
          r.height < min &&
          style.visibility !== 'hidden' &&
          !el.closest('[aria-hidden="true"]')
        );
      })
      .map(
        (el) =>
          `${el.tagName} "${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 40)}" ${Math.round(el.getBoundingClientRect().height)}px`
      );
  }, MIN_TARGET_PX);
}

async function overflowingElements(page: Page) {
  return page.evaluate(() => {
    const client = document.documentElement.clientWidth;
    return Array.from(document.body.querySelectorAll<HTMLElement>('*'))
      .filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.right <= client + 1) return false;
        // Inside a scroller (table wrapper) the overflow is by design.
        for (let p = el.parentElement; p; p = p.parentElement) {
          const o = getComputedStyle(p).overflowX;
          if (o === 'auto' || o === 'scroll' || o === 'hidden') return false;
        }
        return true;
      })
      .slice(0, 5)
      .map(
        (el) =>
          `${el.tagName}.${String(el.className).slice(0, 60)} right=${Math.round(el.getBoundingClientRect().right)}`
      );
  });
}

for (const theme of ['light', 'dark'] as Theme[]) {
  test.describe(`375 px, ${theme} tema`, () => {
    test.beforeEach(async ({ page, backend }) => {
      await useTheme(page, theme);
      backend.lenientReads = true;
      backend.licenceAnswer = () => ({
        status: 200,
        body: {
          modules: ['kds'],
          limits: { locations: 5 },
          usage: { locations: 1, devices: 1, users: 1 },
          graceUntil: null,
          state: 'VALID',
          currentPeriodEnd: new Date(Date.now() + 90 * 86_400_000).toISOString(),
        },
      });
    });

    const sweep = (routes: string[], auth: boolean) => {
      for (const route of routes) {
        test(`${route}`, async ({ page, backend }, testInfo) => {
          if (auth) backend.authMeFailure = 401;
          await page.goto(route);
          await page.waitForLoadState('networkidle');
          await page.waitForTimeout(400);

          const file = `${slug(route)}-375-${theme}.png`;
          const path = testInfo.outputPath(file);
          await page.screenshot({ path, fullPage: true });
          await testInfo.attach(file, { path, contentType: 'image/png' });
          const dir = process.env.E2E_SNAPSHOT_DIR;
          if (dir) await page.screenshot({ path: `${dir}/${file}`, fullPage: true });

          const { scroll, client } = await page.evaluate(() => ({
            scroll: document.documentElement.scrollWidth,
            client: document.documentElement.clientWidth,
          }));
          expect
            .soft(scroll, `scrollWidth ${scroll} > clientWidth ${client}`)
            .toBeLessThanOrEqual(client);
          if (scroll > client) {
            expect
              .soft(await overflowingElements(page), 'elements past the right edge')
              .toEqual([]);
          }
          if (!auth)
            expect.soft(await shortTargets(page), `targets under ${MIN_TARGET_PX}px`).toEqual([]);
        });
      }
    };

    sweep(DASHBOARD_ROUTES, false);
    sweep(AUTH_ROUTES, true);
  });
}
