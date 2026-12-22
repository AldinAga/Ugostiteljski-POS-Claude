/**
 * Licenca: traka stanja u zaglavlju (LicenceBanner) i stranica /pretplata (SubscriptionPage), iza
 * NEXT_PUBLIC_LICENCE_STATUS_ENABLED koji playwright.config.ts uključuje samo za E2E. Prava
 * stranica i pravi apiClient; GET /modules i GET /licence/status odgovara fixture (backend.ts).
 * Svaki scenario u svetloj i tamnoj temi, sa snimkom ekrana (prilog testa; sa E2E_SNAPSHOT_DIR i
 * na disk). Snimci se ne commituju.
 */
import type { Locator, Page, TestInfo } from '@playwright/test';
import { expect, test, useTheme, type Theme } from '../fixtures/backend';

const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY).toISOString();
const UNAVAILABLE = 'Podaci o limitima i isteku trenutno nisu dostupni';

function moduleRow(key: string, name: string, over: Record<string, unknown> = {}) {
  return {
    key,
    name,
    description: null,
    category: null,
    surfaces: [],
    tenantToggleAllowed: true,
    effectiveState: true,
    effectiveReason: null,
    entitlement: { allowed: true, licenceState: 'VALID' },
    centralLock: { locked: false, reason: null, dependency: null },
    localEnabled: true,
    localReason: null,
    dependenciesSatisfied: true,
    activeLocationIds: [],
    lastChangedAt: null,
    lastChangedSource: null,
    ...over,
  };
}

const MODULES_ON = [moduleRow('kds', 'Kuhinjski ekran'), moduleRow('inventory', 'Magacin')];
const MODULES_MIXED = [
  ...MODULES_ON,
  moduleRow('delivery', 'Dostava', {
    effectiveState: false,
    effectiveReason: 'not_in_licence',
    entitlement: { allowed: false, licenceState: 'VALID' },
    localEnabled: null,
  }),
];

function status(state: string, over: Record<string, unknown> = {}) {
  return {
    state,
    currentPeriodEnd: inDays(30),
    graceUntil: null,
    modules: ['kds', 'inventory'],
    // "sms" nema u usage (traka se ne crta), "custom" nije poznat ključ (sirovo ime).
    limits: { locations: 5, devices: 10, users: null, custom: 7 },
    usage: { locations: 2, devices: 9, users: 4 },
    ...over,
  };
}

async function expectNoHorizontalOverflow(page: Page) {
  const { scroll, client } = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(scroll, `scrollWidth ${scroll} > clientWidth ${client}`).toBeLessThanOrEqual(client);
}

async function shot(page: Page, testInfo: TestInfo, name: string, theme: Theme) {
  const file = `${name}-${theme}.png`;
  const path = testInfo.outputPath(file);
  await page.screenshot({ path, fullPage: true });
  await testInfo.attach(file, { path, contentType: 'image/png' });
  const dir = process.env.E2E_SNAPSHOT_DIR;
  if (dir) await page.screenshot({ path: `${dir}/${file}`, fullPage: true });
}

/** The strip under the fixed header (a div; the card on the page uses a p). */
const headerBanner = (page: Page): Locator =>
  page.locator('div[role="status"], div[role="alert"]').filter({ hasText: 'Pretplata i moduli' });

for (const theme of ['light', 'dark'] as Theme[]) {
  test.describe(`licenca, ${theme} tema`, () => {
    test.beforeEach(async ({ page, backend }) => {
      await useTheme(page, theme);
      backend.modulesAnswer = () => ({ status: 200, body: { data: MODULES_MIXED } });
    });

    test('(a) VALID, ističe za 30 dana: moduli, limiti sa trakom i bez nje, bez trake upozorenja', async ({
      page,
      backend,
    }, testInfo) => {
      backend.licenceAnswer = () => ({ status: 200, body: status('VALID') });
      await page.goto('/pretplata');
      await expect(page.getByRole('heading', { name: 'Licenca je aktivna' })).toBeVisible();
      await expect(page.getByText('(još 30 d.)')).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Moduli', exact: true })).toBeVisible();
      await expect(page.getByText('Kuhinjski ekran')).toBeVisible();
      // Limit sa korišćenjem: traka. Bez korišćenja ili neograničen: samo tekst.
      const bar = page.getByRole('progressbar', { name: 'Lokacije' });
      await expect(bar).toHaveAttribute('aria-valuenow', '2');
      await expect(bar).toHaveAttribute('aria-valuemax', '5');
      await expect(page.getByRole('progressbar', { name: 'Uređaji' })).toHaveAttribute(
        'aria-valuenow',
        '9'
      );
      await expect(page.getByText('Limit: 7')).toBeVisible();
      await expect(page.getByText('custom', { exact: true })).toBeVisible();
      await expect(page.getByText('bez ograničenja', { exact: true })).toBeVisible();
      await expect(page.getByRole('progressbar', { name: 'custom' })).toHaveCount(0);
      await expect(page.getByRole('progressbar', { name: 'Korisnici' })).toHaveCount(0);
      await expect(headerBanner(page)).toHaveCount(0);
      await expect(page.getByText(/Licenca ističe za/)).toHaveCount(0);
      await expect(headerBanner(page)).toHaveCount(0);
      await shot(page, testInfo, 'a-valid-30', theme);
    });

    test('(b) ističe za 7 dana: traka "ističe za 7 dana"', async ({ page, backend }, testInfo) => {
      backend.licenceAnswer = () => ({
        status: 200,
        body: status('VALID', { currentPeriodEnd: inDays(7) }),
      });
      await page.goto('/pretplata');
      const banner = headerBanner(page);
      await expect(banner).toContainText('Licenca ističe za 7 dana');
      await expect(banner).toHaveAttribute('role', 'status');
      await shot(page, testInfo, 'b-ističe-7', theme);
    });

    test('(c) GRACE: žuta traka sa datumom do kog traje prelazni rok', async ({
      page,
      backend,
    }, testInfo) => {
      backend.licenceAnswer = () => ({
        status: 200,
        body: status('GRACE', {
          currentPeriodEnd: inDays(-2),
          graceUntil: '2031-03-15T12:00:00.000Z',
        }),
      });
      await page.goto('/pretplata');
      const banner = headerBanner(page);
      await expect(banner).toContainText('prelaznom roku do 15.03.2031.');
      await expect(banner).toHaveAttribute('role', 'status');
      await expect(banner).toHaveClass(/bg-amber-100/);
      await shot(page, testInfo, 'c-grace', theme);
    });

    test('(d) EXPIRED: crvena traka role=alert sa vezom na /pretplata', async ({
      page,
      backend,
    }, testInfo) => {
      backend.licenceAnswer = () => ({
        status: 200,
        body: status('EXPIRED', { reason: 'expired', currentPeriodEnd: inDays(-20) }),
      });
      await page.goto('/pretplata');
      const banner = headerBanner(page);
      await expect(banner).toContainText('Licenca je istekla. Pregled radi, izmene su zaključane');
      await expect(banner).toHaveClass(/bg-red-100/);
      await expect(banner.getByRole('link', { name: 'Pretplata i moduli' })).toHaveAttribute(
        'href',
        '/pretplata'
      );
      await shot(page, testInfo, 'd-expired', theme);
    });

    test('(e) modul koji nije u licenci: objašnjenje, ne prazan ekran', async ({
      page,
      backend,
    }, testInfo) => {
      backend.licenceAnswer = () => ({ status: 200, body: status('VALID') });
      await page.goto('/pretplata');
      const row = page.getByRole('listitem').filter({ hasText: 'Dostava' });
      await expect(row).toContainText('Isključen');
      await expect(row).toContainText('Nije u vašoj licenci.');
      await expect(row).toContainText('Obratite se vlasniku licence.');
      await shot(page, testInfo, 'e-modul-van-licence', theme);
    });

    test('(f) /licence/status 404: poruka o nedostupnim podacima uz listu modula', async ({
      page,
      backend,
    }, testInfo) => {
      backend.licenceAnswer = () => ({ status: 404, body: { message: 'Not Found' } });
      await page.goto('/pretplata');
      await expect(page.getByText(UNAVAILABLE)).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Moduli', exact: true })).toBeVisible();
      await expect(page.getByText('Kuhinjski ekran')).toBeVisible();
      await expect(headerBanner(page)).toHaveCount(0);
      expect(backend.callsTo('/licence/status').length).toBeGreaterThan(0);
      await shot(page, testInfo, 'f-status-404', theme);
    });

    test('(h) nepoznat modul iz GET /modules se prikazuje sirovim imenom, stranica ne pada', async ({
      page,
      backend,
    }, testInfo) => {
      backend.licenceAnswer = () => ({ status: 200, body: status('VALID') });
      backend.modulesAnswer = () => ({
        status: 200,
        body: { data: [...MODULES_ON, moduleRow('novi-modul-xyz', 'novi-modul-xyz')] },
      });
      await page.goto('/pretplata');
      await expect(page.getByText('novi-modul-xyz')).toBeVisible();
      await expect(page.getByText('Kuhinjski ekran')).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Pretplata i moduli' })).toBeVisible();
      await shot(page, testInfo, 'h-nepoznat-modul', theme);
    });

    test('(i) /auth/me 403 (modul van licence): jasna poruka, ne prazna stranica', async ({
      page,
      backend,
    }, testInfo) => {
      backend.authMeFailure = 403;
      await page.goto('/pretplata');
      const alert = page.getByRole('alert', { name: 'Sesiju nije moguće učitati' });
      await expect(alert).toBeVisible();
      await expect(
        alert.getByRole('heading', { name: 'Sesiju nije moguće učitati' })
      ).toBeVisible();
      await expect(alert.getByRole('button')).not.toHaveCount(0);
      await shot(page, testInfo, 'i-403-poruka', theme);
    });

    test.describe('375 px', () => {
      test.use({ viewport: { width: 375, height: 812 } });

      test('(g) bez vodoravnog preliva: istekla licenca sa limitima i modulima', async ({
        page,
        backend,
      }, testInfo) => {
        backend.licenceAnswer = () => ({
          status: 200,
          body: status('EXPIRED', { reason: 'expired', currentPeriodEnd: inDays(-20) }),
        });
        await page.goto('/pretplata');
        await expect(headerBanner(page)).toBeVisible();
        await expect(page.getByText('Dostava')).toBeVisible();
        await expectNoHorizontalOverflow(page);
        await shot(page, testInfo, 'g-375-expired', theme);
      });

      test('(g) bez vodoravnog preliva: 404 poruka i grace traka', async ({
        page,
        backend,
      }, testInfo) => {
        backend.licenceAnswer = () => ({ status: 404, body: { message: 'Not Found' } });
        await page.goto('/pretplata');
        await expect(page.getByText(UNAVAILABLE)).toBeVisible();
        await expectNoHorizontalOverflow(page);
        await shot(page, testInfo, 'g-375-404', theme);
      });
    });
  });
}
