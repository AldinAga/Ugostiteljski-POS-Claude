/**
 * Izveštaji, "Sve lokacije" (zbir, delimičan zbir, sortiranje i filter iz PR-a #195) u pravom
 * Expo web bundle-u na stagingu, 375x812, svetla i tamna tema. cloud-api je mock (page.route).
 * Očekivani tekstovi su prepisani iz renderovanog ekrana, ne računati ručno.
 */
import { expect, test, type Page } from '@playwright/test';
import { bundleText, DASHBOARD, expectTheme, lowContrast, openApp, SHOTS_DIR } from './helpers';

const day = (offset: number) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const row = (businessDate: string, orderCount: number, grossRevenueMinor: number) => ({
  businessDate,
  orderCount,
  grossRevenueMinor,
  taxMinor: Math.round(grossRevenueMinor / 6),
  discountMinor: 0,
  tipMinor: 0,
});

const LOCATIONS = [
  { id: 'loc-centar', name: 'Centar' },
  { id: 'loc-novi', name: 'Novi Grad' },
  { id: 'loc-aero', name: 'Aerodrom' },
];
const SALES: Record<string, ReturnType<typeof row>[]> = {
  'loc-centar': [row(day(0), 10, 120000), row(day(-1), 6, 80000)],
  'loc-novi': [row(day(0), 5, 50000), row(day(-1), 3, 30000)],
  'loc-aero': [row(day(0), 0, 0)],
};

async function openReports(page: Page, scheme: 'light' | 'dark', forbidden: string[] = []) {
  const calls = await openApp(page, scheme, (path, url) => {
    if (path === '/owner/dashboard') return { status: 200, body: DASHBOARD };
    if (path === '/locations') return { status: 200, body: LOCATIONS };
    if (path === '/analytics/sales/daily') {
      const id = url.searchParams.get('locationId') ?? '';
      if (forbidden.includes(id)) return { status: 403, body: { message: 'Forbidden' } };
      return { status: 200, body: { locationId: id, rows: SALES[id] ?? [] } };
    }
    return undefined;
  });
  await page.goto('/');
  await page.getByRole('tab', { name: /Izveštaji o prodaji/ }).click();
  await expect(page.getByText(/^Period: /)).toBeVisible();
  return calls;
}

const order = (page: Page, names: string[]) =>
  page.evaluate((list) => {
    const body = document.body.innerText;
    return list.map((n) => body.indexOf(n));
  }, names);

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`Izveštaji, sve lokacije, ${scheme} tema`, () => {
    test('zbir svih lokacija, poređenje i dani', async ({ page }) => {
      const calls = await openReports(page, scheme);
      await expect(page.getByText('Poređenje lokacija', { exact: true })).toBeVisible();
      await expectTheme(page, scheme);

      await expect(page.getByText('2.800,00 RSD', { exact: true })).toBeVisible();
      await expect(page.getByText('24', { exact: true })).toBeVisible();
      await expect(page.getByText('116,67 RSD', { exact: true })).toBeVisible();
      await expect(page.getByText('16 računa · prosek 125,00 RSD · 71.4% prometa')).toBeVisible();
      await expect(page.getByText('8 računa · prosek 100,00 RSD · 28.6% prometa')).toBeVisible();
      await expect(page.getByText('2.000,00 RSD', { exact: true })).toBeVisible();
      await expect(page.getByText('800,00 RSD', { exact: true })).toBeVisible();
      await expect(page.getByText('1.700,00 RSD', { exact: true })).toBeVisible();
      await expect(page.getByText('1.100,00 RSD', { exact: true })).toBeVisible();
      await expect(page.getByText(/^Delimičan zbir/)).toHaveCount(0);

      // Jedan zahtev po lokaciji, svaki sa svojim locationId.
      for (const l of LOCATIONS) {
        expect(calls.some((c) => c.includes('/analytics/sales/daily') && c.includes(l.id))).toBe(
          true
        );
      }
      await page.screenshot({ path: `${SHOTS_DIR}/reports-all-${scheme}.png` });
    });

    test('lokacija koja ne odgovara daje delimičan zbir, ne tihi nulu', async ({ page }) => {
      await openReports(page, scheme, ['loc-aero']);
      await expect(page.getByText('Delimičan zbir: nisu učitane lokacije Aerodrom.')).toBeVisible();
      // Zbir ostaje zbir učitanih lokacija; Aerodrom nije red sa 0,00 RSD.
      await expect(page.getByText('2.800,00 RSD', { exact: true })).toBeVisible();
      await expect(page.getByText('Aerodrom', { exact: true })).toHaveCount(0);
      await page.screenshot({ path: `${SHOTS_DIR}/reports-partial-${scheme}.png` });
    });

    test('kontrast teksta (AA) i ciljevi dodira najmanje 44pt', async ({ page }) => {
      await openReports(page, scheme);
      await expect(page.getByText('Poređenje lokacija', { exact: true })).toBeVisible();
      expect(await lowContrast(page)).toEqual([]);
      const small = await page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLElement>('[role=tab],[role=button],a[href]'))
          .filter((e) => e.getClientRects().length)
          .map((e) => ({
            n: e.getAttribute('aria-label') ?? e.textContent ?? '',
            r: e.getBoundingClientRect(),
          }))
          .filter(({ r }) => r.width < 44 || r.height < 44)
          .map(({ n, r }) => `${n.slice(0, 40)} ${Math.round(r.width)}x${Math.round(r.height)}`)
      );
      expect(small).toEqual([]);
    });

    test.describe('sortiranje i filter (PR #195)', () => {
      let present = false;
      test.beforeAll(async ({ request }) => {
        present = (await bundleText(request)).includes('Sortiranje po');
      });
      test.beforeEach(() => {
        test.skip(
          !present,
          'Staging bundle nema sortiranje i filter iz #195 (nema "Sortiranje po"); deploy-ovati master pa ponoviti.'
        );
      });

      test('filter "Sa prometom" i "Ispod proseka" skrivaju lokacije, a zbir ostaje ukupan', async ({
        page,
      }) => {
        await openReports(page, scheme);
        await page.getByRole('tab', { name: 'Filter lokacija: Sa prometom' }).click();
        await expect(page.getByText('Aerodrom', { exact: true })).toHaveCount(0);
        await expect(page.getByText(/^Filtrirano: prikazano 2 od 3 lokacija/)).toBeVisible();
        await expect(page.getByText('2.800,00 RSD', { exact: true })).toBeVisible();

        await page.getByRole('tab', { name: 'Filter lokacija: Ispod proseka' }).click();
        await expect(page.getByText('Centar', { exact: true })).toHaveCount(0);
        await expect(page.getByText('Novi Grad', { exact: true })).toBeVisible();
        await page.screenshot({ path: `${SHOTS_DIR}/reports-filter-${scheme}.png` });
      });

      test('sortiranje po nazivu i promena smera menjaju redosled', async ({ page }) => {
        await openReports(page, scheme);
        await page.getByRole('tab', { name: 'Sortiranje po: Naziv' }).click();
        await page.getByRole('button', { name: /^Redosled: opadajuće/ }).click();
        const [a, c, n] = await order(page, ['Aerodrom', 'Centar', 'Novi Grad']);
        expect(a).toBeLessThan(c);
        expect(c).toBeLessThan(n);
        await page.screenshot({ path: `${SHOTS_DIR}/reports-sort-${scheme}.png` });
      });
    });
  });
}
