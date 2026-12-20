/**
 * Ekran "Marža (COGS)" (flag EXPO_PUBLIC_FEATURE_COGS_MARGIN=true) u pravom Expo web bundle-u,
 * 375x812, svetla i tamna tema. cloud-api je zamenjen mrežnim mock-om (page.route) sa oblikom iz
 * src/api/cogsMarginApi.ts: novac je decimalni string minor jedinica, null trošak = nepoznat.
 * Očekivane vrednosti su ispisane ručno. Snimci idu u SHOTS_DIR (podrazumevano D:/ClaudeData/...).
 */
import { expect, test, type Page, type Route } from '@playwright/test';

const SHOTS_DIR = process.env.SHOTS_DIR ?? 'D:/ClaudeData/owner-marza-screens';
const LOCATION = { id: 'loc-centar', name: 'Centar' };

type Mode = 'data' | 'empty' | 'error';

const cov = { items: 0, revenueMinor: '0', byStatus: {} };

function productReport() {
  return {
    groupBy: 'product',
    currency: 'RSD',
    from: null,
    to: null,
    rows: [
      {
        groupKey: 'p1',
        groupLabel: 'Pivo 0,5l',
        revenueMinor: '120000',
        revenueWithCostMinor: '120000',
        cogsNetMinor: '40000',
        marginMinor: '80000',
        marginPctBps: 6667,
        costStatus: 'costed',
        estimatedShareBps: 0,
      },
      {
        groupKey: 'p2',
        groupLabel: 'Burger',
        revenueMinor: '90000',
        revenueWithCostMinor: '90000',
        cogsNetMinor: '60000',
        marginMinor: '30000',
        marginPctBps: 3333,
        costStatus: 'estimated',
        estimatedShareBps: 10000,
      },
      {
        groupKey: 'p3',
        groupLabel: 'Specijalitet kuće',
        revenueMinor: '50000',
        revenueWithCostMinor: '0',
        cogsNetMinor: null,
        marginMinor: null,
        marginPctBps: null,
        costStatus: 'no_recipe',
        estimatedShareBps: 0,
      },
    ],
    coverage: {
      items: 9,
      revenueMinor: '260000',
      byStatus: {
        costed: { items: 4, revenueMinor: '120000' },
        no_recipe: { items: 3, revenueMinor: '50000' },
        ingredient_without_cost: { items: 2, revenueMinor: '10000' },
      },
    },
    coverageWarning: { itemsWithoutCost: 5, revenueWithoutCostShareBps: 2308 },
    refunded: { items: 0, revenueMinor: '0' },
  };
}

function periodReport() {
  const row = (
    key: string,
    label: string,
    rev: string,
    margin: string | null,
    bps: number | null
  ) => ({
    groupKey: key,
    groupLabel: label,
    revenueMinor: rev,
    revenueWithCostMinor: margin === null ? '0' : rev,
    cogsNetMinor: null,
    marginMinor: margin,
    marginPctBps: bps,
    costStatus: margin === null ? 'no_recipe' : 'costed',
    estimatedShareBps: 0,
  });
  return {
    ...productReport(),
    groupBy: 'period',
    rows: [
      row('2026-12-19', 'Dan 19.12.', '100000', '60000', 6000),
      row('2026-12-18', 'Dan 18.12.', '160000', '50000', 3125),
      row('2026-12-17', 'Dan 17.12.', '5000', null, null),
    ],
  };
}

async function setup(page: Page, mode: Mode) {
  const marginCalls: string[] = [];
  await page.addInitScript(() => {
    // Synthetic session, never a real credential.
    localStorage.setItem(
      'pos.auth_tokens',
      JSON.stringify({ accessToken: 'e2e-token', expiresAt: 4102444800000 })
    );
    localStorage.setItem(
      'pos.user_data',
      JSON.stringify({
        id: 'user-e2e',
        email: 'owner@e2e.test',
        firstName: 'Test',
        lastName: 'Vlasnik',
        tenantId: 'tenant-e2e',
        role: 'owner',
        restaurants: [],
      })
    );
  });
  await page.route('**/api/v1/**', (route: Route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace(/^\/api\/v1/, '');
    const json = (status: number, data: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (path === '/locations') return json(200, [LOCATION]);
    if (path === '/analytics/cogs-margin') {
      const groupBy = url.searchParams.get('groupBy') ?? '';
      marginCalls.push(`${groupBy} ${url.searchParams.get('locationId')}`);
      if (mode === 'error') return json(500, { message: 'Internal server error' });
      if (mode === 'empty') {
        return json(200, {
          ...productReport(),
          groupBy,
          rows: [],
          coverage: cov,
          coverageWarning: null,
        });
      }
      return json(200, groupBy === 'period' ? periodReport() : productReport());
    }
    // Home tab widgets are not under test.
    return json(404, { message: 'not modelled' });
  });
  return marginCalls;
}

async function openMarza(page: Page) {
  await page.goto('/');
  await page.getByText('Marža (COGS)', { exact: true }).first().click();
  await expect(page.getByText(/^Period: /)).toBeVisible();
}

/** Text elements whose colour on the nearest opaque background is below WCAG AA (4.5:1). */
async function lowContrast(page: Page) {
  return page.evaluate(() => {
    const parse = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number);
    const lum = ([r, g, b]: number[]) => {
      const f = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const bad: string[] = [];
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('body *'))) {
      const own = Array.from(el.childNodes).some(
        (n) => n.nodeType === 3 && (n.textContent ?? '').trim()
      );
      if (!own || !el.getClientRects().length) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
      const fg = parse(cs.color);
      let bg = [255, 255, 255];
      for (let n: HTMLElement | null = el; n; n = n.parentElement) {
        const b = parse(getComputedStyle(n).backgroundColor);
        if (b.length >= 3 && (b[3] ?? 1) >= 0.99) {
          bg = b;
          break;
        }
      }
      const [l1, l2] = [lum(fg), lum(bg)];
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      const px = parseFloat(cs.fontSize);
      const large = px >= 24 || (px >= 18.66 && Number(cs.fontWeight) >= 700);
      if (ratio < (large ? 3 : 4.5)) {
        bad.push(`${(el.textContent ?? '').trim().slice(0, 40)} ${ratio.toFixed(2)}`);
      }
    }
    return bad;
  });
}

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`Marža, ${scheme} tema`, () => {
    test.beforeEach(async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
    });

    test('stavke po artiklu, nepoznat trošak nije nula, upozorenje o normativu', async ({
      page,
    }) => {
      const calls = await setup(page, 'data');
      await openMarza(page);

      await expect(page.getByText('Pivo 0,5l', { exact: true })).toBeVisible();
      await expect(page.getByText('Burger', { exact: true })).toBeVisible();
      await expect(page.getByText('Specijalitet kuće', { exact: true })).toBeVisible();
      await expect(page.getByText('800,00 RSD', { exact: true })).toBeVisible();
      await expect(page.getByText('300,00 RSD (procena)', { exact: true })).toBeVisible();

      // Red bez troška: tačno jedno "Nepoznato", nikad margina 0,00.
      await expect(page.getByText('Nepoznato', { exact: true })).toHaveCount(1);
      const unknown = page.getByLabel(/^Specijalitet kuće: promet 500,00 RSD\. marža nije poznata/);
      await expect(unknown).toBeVisible();
      await expect(page.getByText('0,00 RSD', { exact: true })).toHaveCount(0);

      await expect(page.getByText(/^3 stavki prodato bez normativa \(receptura\)/)).toBeVisible();
      await expect(
        page.getByText('Sastojak bez cene: 2 stavki, promet 100,00 RSD (bez marže)')
      ).toBeVisible();
      expect(calls[0]).toBe('product loc-centar');

      await page.screenshot({ path: `${SHOTS_DIR}/data-product-${scheme}.png`, fullPage: true });
    });

    test('grupisanje po danu traži groupBy=period i prikazuje dane', async ({ page }) => {
      const calls = await setup(page, 'data');
      await openMarza(page);
      await page.getByRole('tab', { name: 'Grupisanje: Po danu' }).click();

      await expect(page.getByText('Dan 19.12.', { exact: true })).toBeVisible();
      await expect(page.getByText('Dan 18.12.', { exact: true })).toBeVisible();
      await expect(page.getByText('Dan 17.12.', { exact: true })).toBeVisible();
      await expect(page.getByText('600,00 RSD', { exact: true })).toBeVisible();
      await expect(page.getByText('Nepoznato', { exact: true })).toHaveCount(1);
      expect(calls).toContain('period loc-centar');

      await page.screenshot({ path: `${SHOTS_DIR}/data-period-${scheme}.png`, fullPage: true });
    });

    test('prazno stanje', async ({ page }) => {
      await setup(page, 'empty');
      await openMarza(page);
      await expect(page.getByText('Nema prodaje u izabranom periodu')).toBeVisible();
      await expect(page.getByText('Nepoznato')).toHaveCount(0);
      await page.screenshot({ path: `${SHOTS_DIR}/empty-${scheme}.png` });
    });

    test('greška API-ja je vidljiva, bez praznog stanja', async ({ page }) => {
      await setup(page, 'error');
      await openMarza(page);
      await expect(page.getByText('Nije moguće učitati maržu.')).toBeVisible();
      await expect(page.getByText('Nema prodaje u izabranom periodu')).toHaveCount(0);
      await page.screenshot({ path: `${SHOTS_DIR}/error-${scheme}.png` });
    });

    test('kontrast teksta (AA) i ciljevi dodira najmanje 44pt', async ({ page }) => {
      await setup(page, 'data');
      await openMarza(page);
      await expect(page.getByText('Pivo 0,5l', { exact: true })).toBeVisible();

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
  });
}
