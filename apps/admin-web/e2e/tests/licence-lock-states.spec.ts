/**
 * Licence states as the owner sees them, per docs/licence-402-contract-for-clients.md: a genuine
 * expiry (strip + changes locked, reading still offered), a block (suspended / revoked / cancelled:
 * the whole dashboard is replaced by one notice that points only to /pretplata), the grace period
 * and a warning at 14 days. /pretplata and the dashboard, 1440 and 375 px, light and dark.
 * cloud-api is mocked by the backend fixture; snapshots also go to E2E_SNAPSHOT_DIR when set.
 */
import type { Locator, Page, TestInfo } from '@playwright/test';
import { expect, test, useTheme, type Theme } from '../fixtures/backend';

const NOW = '2030-06-15T10:00:00.000Z';
const DAY = 86_400_000;
const fromNow = (days: number) => new Date(Date.parse(NOW) + days * DAY).toISOString();

const BLOCKED = 'Licenca je blokirana. Obratite se podršci.';
const base = {
  modules: ['kds'],
  limits: { locations: 5 },
  usage: { locations: 1, devices: 1, users: 1 },
  graceUntil: null,
};

type Scenario = {
  name: string;
  status: Record<string, unknown>;
  banner: string;
  role: 'status' | 'alert';
  blocked: boolean;
  card: string; // h2 of the licence card on /pretplata
};

const blockedStatus = (reason: string) => ({
  ...base,
  state: 'EXPIRED',
  reason,
  currentPeriodEnd: null,
});

const SCENARIOS: Scenario[] = [
  {
    name: 'pravi istek',
    status: { ...base, state: 'EXPIRED', reason: 'expired', currentPeriodEnd: fromNow(-20) },
    banner: 'Licenca je istekla. Izmene su zaključane, a deo pregleda može biti nedostupan.',
    role: 'alert',
    blocked: false,
    card: 'Licenca je istekla',
  },
  ...(
    [
      [
        'suspended',
        'Licenca je suspendovana',
        'Licenca je suspendovana. Rad je blokiran. Obratite se podršci.',
      ],
      [
        'revoked',
        'Licenca je opozvana',
        'Licenca je opozvana. Rad je blokiran. Obratite se podršci.',
      ],
      [
        'cancelled',
        'Pretplata je otkazana',
        'Pretplata je otkazana. Za ponovno aktiviranje se obratite podršci.',
      ],
      ['unknown', 'Licenca je blokirana', BLOCKED],
    ] as const
  ).map(([reason, card, banner]) => ({
    name: `blokada ${reason}`,
    status: blockedStatus(reason),
    banner,
    role: 'alert' as const,
    blocked: true,
    card,
  })),
  {
    // Parent 'none' (also how a cancelled subscription arrives): no reason, 402 no_entitlement.
    name: 'NONE',
    status: { ...base, state: 'NONE', currentPeriodEnd: null },
    banner: 'Nema aktivne licence. Za aktivaciju ili ponovno aktiviranje se obratite podršci.',
    role: 'alert',
    blocked: true,
    card: 'Nema licence',
  },
  {
    name: 'GRACE',
    status: { ...base, state: 'GRACE', currentPeriodEnd: fromNow(-2), graceUntil: fromNow(5) },
    banner: 'Licenca je istekla, radite u prelaznom roku do 20.06.2030.',
    role: 'status',
    blocked: false,
    card: 'Prelazni rok',
  },
  {
    name: 'VALID 14 dana',
    status: { ...base, state: 'VALID', currentPeriodEnd: fromNow(14) },
    banner: 'Licenca ističe za 14 dana, 29.06.2030. Obnovite je na vreme.',
    role: 'status',
    blocked: false,
    card: 'Licenca je aktivna',
  },
];

const MODULES = [
  {
    key: 'kds',
    name: 'Kuhinjski ekran',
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
  },
];

const headerBanner = (page: Page): Locator =>
  page.locator('div[role="status"], div[role="alert"]').filter({ hasText: 'Licenca' }).first();

async function shot(page: Page, testInfo: TestInfo, name: string) {
  const file = `${name.replace(/[^\p{L}\p{N}]+/gu, '-')}.png`;
  const path = testInfo.outputPath(file);
  await page.screenshot({ path, fullPage: true });
  await testInfo.attach(file, { path, contentType: 'image/png' });
  const dir = process.env.E2E_SNAPSHOT_DIR;
  if (dir) await page.screenshot({ path: `${dir}/${file}`, fullPage: true });
}

/** Every visible link/button inside `root` must be at least 44 px tall. */
async function expectTouchTargets(root: Locator) {
  const heights = await root.locator('a, button').evaluateAll((els) =>
    els
      .filter((el) => (el as HTMLElement).offsetParent !== null)
      .map((el) => ({
        text: (el.textContent ?? '').trim().slice(0, 30),
        h: el.getBoundingClientRect().height,
      }))
  );
  for (const { text, h } of heights) {
    expect(h, `"${text}" je nizak (${h}px)`).toBeGreaterThanOrEqual(43.9);
  }
}

/** WCAG contrast of the strip's text on its own background (colors as the browser computed them). */
async function expectReadable(el: Locator) {
  const ratio = await el.evaluate((node) => {
    const lum = (css: string) => {
      const m = css
        .match(/[\d.]+/g)!
        .slice(0, 3)
        .map(Number);
      const [r, g, b] = m.map((v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const s = getComputedStyle(node);
    // Plain list items have no background of their own: use the nearest painted ancestor.
    let bg = s.backgroundColor;
    for (let p = node.parentElement; p && /rgba\(.*,\s*0\)$/.test(bg); p = p.parentElement) {
      bg = getComputedStyle(p).backgroundColor;
    }
    const [a, b] = [lum(s.color), lum(bg)].sort((x, y) => y - x);
    return (a + 0.05) / (b + 0.05);
  });
  expect(ratio, 'kontrast teksta i pozadine trake').toBeGreaterThanOrEqual(4.5);
}

const noHorizontalScroll = (page: Page) =>
  page.evaluate(
    () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1
  );

for (const width of [1440, 375]) {
  for (const theme of ['light', 'dark'] as Theme[]) {
    test.describe(`stanja licence, ${theme}, ${width} px`, () => {
      test.use({ viewport: { width, height: width === 375 ? 812 : 900 } });

      test.beforeEach(async ({ page, backend }) => {
        await useTheme(page, theme);
        await page.clock.setFixedTime(NOW);
        backend.modulesAnswer = () => ({ status: 200, body: { data: MODULES } });
      });

      // The dashboard fires reads this mock does not model: tolerate reads only, then clear them so
      // the fixture teardown does not fail the test (also when an assertion above failed).
      test.afterEach(({ backend }) => {
        const writes = backend.unhandled.filter((u) => !u.startsWith('GET '));
        backend.unhandled.length = 0;
        expect(writes).toEqual([]);
      });

      for (const s of SCENARIOS) {
        test(`${s.name}: /pretplata`, async ({ page, backend }, testInfo) => {
          backend.licenceAnswer = () => ({ status: 200, body: s.status });
          await page.goto('/pretplata');
          await expect(page.getByRole('heading', { name: s.card })).toBeVisible({
            timeout: 60_000,
          });
          const banner = headerBanner(page);
          await expect(banner.getByText(s.banner, { exact: true })).toBeVisible();
          await expect(banner).toHaveAttribute('role', s.role);
          // The /pretplata page itself stays reachable and readable under a block.
          await expect(page.getByTestId('licence-refreshed-at')).toContainText('Podaci osveženi:');
          const caps = page.getByTestId('licence-capabilities');
          await expect(caps.getByRole('heading', { name: 'Šta radi, a šta ne' })).toBeVisible();
          expect(await caps.getByRole('listitem').count()).toBeGreaterThan(0);
          await expectReadable(caps.getByRole('listitem').first());
          if (s.blocked) {
            await expect(page.getByText(/važi do|Licenca je istekla:/)).toHaveCount(0);
          }
          // No spinner may stay forever (a full block clears the query cache).
          await expect(page.getByText('Učitavanje modula…')).toHaveCount(0, { timeout: 15_000 });
          expect(await noHorizontalScroll(page), 'vodoravni skrol').toBe(true);
          await expectTouchTargets(banner);
          await expectReadable(banner);
          await shot(page, testInfo, `pretplata ${s.name} ${theme} ${width}`);
        });

        test(`${s.name}: dashboard`, async ({ page, backend }, testInfo) => {
          backend.licenceAnswer = () => ({ status: 200, body: s.status });
          await page.goto('/');
          const banner = headerBanner(page);
          await expect(banner.getByText(s.banner, { exact: true })).toBeVisible({
            timeout: 60_000,
          });
          await expect(banner).toHaveAttribute('role', s.role);
          const main = page.locator('main');
          const notice = main.locator('div.admin-card[role="alert"]');
          if (s.blocked) {
            // Reading is hidden: one notice, one way out (/pretplata).
            await expect(notice).toHaveCount(1);
            await expect(notice.getByRole('heading', { name: s.card, exact: true })).toBeVisible();
            await expect(notice.getByText(s.banner, { exact: true })).toBeVisible();
            await expect(notice.getByRole('link')).toHaveCount(1);
            await expect(notice.getByRole('link', { name: 'Licenca' })).toHaveAttribute(
              'href',
              '/pretplata'
            );
            await expect(main.getByRole('heading')).toHaveCount(1);
            await expectTouchTargets(notice);
          } else {
            await expect(notice).toHaveCount(0);
          }
          await expectTouchTargets(banner);
          await expectReadable(banner);
          expect(await noHorizontalScroll(page), 'vodoravni skrol').toBe(true);
          await shot(page, testInfo, `dashboard ${s.name} ${theme} ${width}`);
        });
      }
    });
  }
}
