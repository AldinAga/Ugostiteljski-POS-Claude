/**
 * Traka licence (LicenceBanner) u zaglavlju: tačan tekst za svaki prag, role, položaj u toku
 * stranice (nikad position:fixed, ne prekriva sadržaj), dugme zatvaranja samo za 14 i 7 dana, i
 * mrežna greška koja ne sme da izgleda kao istekla licenca. Pravi Next dev server i pravi
 * apiClient; /licence/status i /modules odgovara fixture. Sat je fiksiran (page.clock), pa se
 * "za N dana" ne menja sa danom pokretanja. Snimci: svetla i tamna tema, 1440 px i 375 px.
 *
 * "Hard-lock": cloud-api vraća 402 posle isteka prelaznog roka, a admin-web to vidi kao state
 * EXPIRED. Poseban scenario je EXPIRED sa prelaznim rokom koji je davno prošao.
 */
import type { Locator, Page, TestInfo } from '@playwright/test';
import { expect, test, useTheme, type Theme } from '../fixtures/backend';

const NOW = '2030-06-15T10:00:00.000Z';
const DAY = 86_400_000;
const fromNow = (days: number) => new Date(Date.parse(NOW) + days * DAY).toISOString();

type Scenario = {
  name: string;
  status: Record<string, unknown>;
  text: string | null; // null = no banner at all
  role?: 'status' | 'alert';
  tone?: RegExp;
  dismissible?: boolean;
};

const base = {
  modules: ['kds'],
  limits: { locations: 5 },
  usage: { locations: 1, devices: 1, users: 1 },
  graceUntil: null,
};
const valid = (days: number) => ({ ...base, state: 'VALID', currentPeriodEnd: fromNow(days) });

const SCENARIOS: Scenario[] = [
  { name: '15 dana: bez trake', status: valid(15), text: null },
  {
    name: '14 dana',
    status: valid(14),
    text: 'Licenca ističe za 14 dana, 29.06.2030. Obnovite je na vreme.',
    role: 'status',
    tone: /bg-blue-100/,
    dismissible: true,
  },
  {
    name: '8 dana (još plava)',
    status: valid(8),
    text: 'Licenca ističe za 8 dana, 23.06.2030. Obnovite je na vreme.',
    role: 'status',
    tone: /bg-blue-100/,
    dismissible: true,
  },
  {
    name: '7 dana (žuta)',
    status: valid(7),
    text: 'Licenca ističe za 7 dana, 22.06.2030. Obnovite je na vreme.',
    role: 'status',
    tone: /bg-amber-100/,
    dismissible: true,
  },
  {
    name: '2 dana',
    status: valid(2),
    text: 'Licenca ističe za 2 dana, 17.06.2030. Obnovite je na vreme.',
    role: 'status',
    tone: /bg-amber-100/,
    dismissible: true,
  },
  {
    name: '1 dan',
    status: valid(1),
    text: 'Licenca ističe u roku od 24 sata, 16.06.2030. Obnovite je danas.',
    role: 'status',
    tone: /bg-red-100/,
    dismissible: false,
  },
  {
    name: 'GRACE',
    status: { ...base, state: 'GRACE', currentPeriodEnd: fromNow(-2), graceUntil: fromNow(5) },
    text: 'Licenca je istekla, radite u prelaznom roku do 20.06.2030.',
    role: 'status',
    tone: /bg-amber-100/,
    dismissible: false,
  },
  {
    name: 'EXPIRED',
    status: { ...base, state: 'EXPIRED', reason: 'expired', currentPeriodEnd: fromNow(-20) },
    text: 'Licenca je istekla. Izmene su zaključane, a deo pregleda može biti nedostupan.',
    role: 'alert',
    tone: /bg-red-100/,
    dismissible: false,
  },
  {
    name: 'hard-lock (prelazni rok davno prošao)',
    status: {
      ...base,
      state: 'EXPIRED',
      reason: 'expired',
      currentPeriodEnd: fromNow(-90),
      graceUntil: fromNow(-60),
    },
    text: 'Licenca je istekla. Izmene su zaključane, a deo pregleda može biti nedostupan.',
    role: 'alert',
    tone: /bg-red-100/,
    dismissible: false,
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

/** The strip under the fixed header (a div; the card on the page uses a p). */
const headerBanner = (page: Page): Locator =>
  page.locator('div[role="status"], div[role="alert"]').filter({ hasText: 'Licenca' });

async function shot(page: Page, testInfo: TestInfo, name: string, theme: Theme, width: number) {
  const file = `${name.replace(/[^\p{L}\p{N}]+/gu, '-')}-${theme}-${width}.png`;
  const path = testInfo.outputPath(file);
  await page.screenshot({ path, fullPage: true });
  await testInfo.attach(file, { path, contentType: 'image/png' });
  const dir = process.env.E2E_SNAPSHOT_DIR;
  if (dir) await page.screenshot({ path: `${dir}/${file}`, fullPage: true });
}

for (const width of [1440, 375]) {
  for (const theme of ['light', 'dark'] as Theme[]) {
    test.describe(`traka licence, ${theme} tema, ${width} px`, () => {
      test.use({ viewport: { width, height: width === 375 ? 812 : 900 } });

      test.beforeEach(async ({ page, backend }) => {
        await useTheme(page, theme);
        await page.clock.setFixedTime(NOW);
        backend.modulesAnswer = () => ({ status: 200, body: { data: MODULES } });
      });

      for (const s of SCENARIOS) {
        test(s.name, async ({ page, backend }, testInfo) => {
          backend.licenceAnswer = () => ({ status: 200, body: s.status });
          await page.goto('/pretplata');
          // Generous: the first test of a cold run waits for next dev to compile /pretplata.
          await expect(page.getByText('Kuhinjski ekran')).toBeVisible({ timeout: 60_000 });
          const banner = headerBanner(page);

          if (s.text === null) {
            await expect(banner).toHaveCount(0);
            await shot(page, testInfo, s.name, theme, width);
            return;
          }

          await expect(banner).toHaveCount(1);
          await expect(banner.getByText(s.text, { exact: true })).toBeVisible();
          await expect(banner).toHaveAttribute('role', s.role!);
          await expect(banner).toHaveClass(s.tone!);
          await expect(banner.getByRole('link', { name: 'Licenca' })).toHaveAttribute(
            'href',
            '/pretplata'
          );

          // In normal flow: not fixed/sticky/absolute, and it does not sit on top of the page.
          const position = await banner.evaluate((el) => getComputedStyle(el).position);
          expect(position).toBe('static');
          const content = page.locator('main > div.page-enter');
          const b = (await banner.boundingBox())!;
          const c = (await content.boundingBox())!;
          expect(b.y + b.height, 'traka prekriva sadržaj stranice').toBeLessThanOrEqual(c.y + 1);
          const topmost = await page.evaluate(
            ([x, y]) =>
              document.elementFromPoint(x, y)?.closest('[role="status"],[role="alert"]') !== null,
            [b.x + b.width / 2, b.y + b.height / 2]
          );
          expect(topmost, 'nešto drugo leži preko trake').toBe(true);
          const header = await page.locator('header').first().boundingBox();
          if (header) expect(b.y).toBeGreaterThanOrEqual(header.y + header.height - 1);

          // Close button: only for the 14 and 7 day warnings.
          const close = banner.getByRole('button', { name: 'Zatvori obaveštenje' });
          if (s.dismissible) {
            await expect(close).toHaveCount(1);
            await shot(page, testInfo, s.name, theme, width);
            await close.click();
            await expect(banner).toHaveCount(0);
          } else {
            await expect(close).toHaveCount(0);
            await expect(banner.getByRole('button')).toHaveCount(0);
            await shot(page, testInfo, s.name, theme, width);
          }
        });
      }

      for (const failure of ['500', 'prekid veze'] as const) {
        test(`mrežna greška (${failure}) ne prikazuje "istekla"`, async ({
          page,
          backend,
        }, testInfo) => {
          if (failure === 'prekid veze') {
            await page.route('**/api/backend/licence/status', (r) => r.abort('connectionreset'));
          } else {
            backend.licenceAnswer = () => ({ status: 500, body: { message: 'boom' } });
          }
          await page.goto('/pretplata');
          // react-query retries twice before the note appears.
          const note = page.getByText('Stanje licence nije proverljivo.');
          await expect(note).toBeVisible({ timeout: 30_000 });
          await expect(note).toHaveCount(1);
          await expect(page.getByText(/istekl/i)).toHaveCount(0);
          // The page's own 'Ne možemo da proverimo licencu' panel is an alert; the red header strip must not be.
          await expect(headerBanner(page)).toHaveCount(0);
          await shot(page, testInfo, `mrežna greška ${failure}`, theme, width);
        });
      }
    });
  }
}
