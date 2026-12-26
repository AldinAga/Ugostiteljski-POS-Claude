/**
 * Pristupačnost trake licence: vidljiv fokus (Tab), aria-label na zatvaranju, samo jedna živa
 * regija sa istom rečenicom (traka, ne i kartica) i prefers-reduced-motion. cloud-api je mock.
 */
import type { Locator, Page } from '@playwright/test';
import { expect, test, useTheme, type Theme } from '../fixtures/backend';

const NOW = '2030-06-15T10:00:00.000Z';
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

for (const theme of ['light', 'dark'] as Theme[]) {
  test.describe(`pristupačnost trake, ${theme}`, () => {
    test.beforeEach(async ({ page, backend }) => {
      await useTheme(page, theme);
      await page.clock.setFixedTime(NOW);
      backend.modulesAnswer = () => ({ status: 200, body: { data: MODULES } });
      backend.licenceAnswer = () => ({
        status: 200,
        body: {
          state: 'VALID',
          currentPeriodEnd: new Date(Date.parse(NOW) + 7 * 86_400_000).toISOString(),
          graceUntil: null,
          modules: ['kds'],
          limits: { locations: 5 },
          usage: { locations: 1, devices: 1, users: 1 },
        },
      });
    });

    test('Tab: veza i dugme za zatvaranje imaju vidljiv fokus, zatvaranje ima aria-label', async ({
      page,
    }) => {
      await page.goto('/pretplata');
      const banner = headerBanner(page);
      await expect(banner).toBeVisible({ timeout: 60_000 });
      const close = banner.getByRole('button', { name: 'Zatvori obaveštenje' });
      await expect(close).toHaveAttribute('aria-label', 'Zatvori obaveštenje');

      for (const target of [banner.getByRole('link', { name: 'Licenca' }), close]) {
        await target.focus();
        // Move away and back with the keyboard so :focus-visible applies.
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('Tab');
        await expect(target).toBeFocused();
        const ring = await target.evaluate((el) => {
          const s = getComputedStyle(el);
          return { shadow: s.boxShadow, outline: s.outlineStyle };
        });
        expect(
          ring.shadow !== 'none' || ring.outline !== 'none',
          `fokus nije vidljiv: ${JSON.stringify(ring)}`
        ).toBe(true);
      }
    });

    test('samo traka je živa regija; kartica ne ponavlja istu rečenicu čitaču ekrana', async ({
      page,
    }) => {
      await page.goto('/pretplata');
      await expect(headerBanner(page)).toBeVisible({ timeout: 60_000 });
      const live = page
        .locator('[role="status"], [role="alert"]')
        .filter({ hasText: /Licenca ističe za 7 dana/ });
      await expect(live).toHaveCount(1);
    });

    // globals.css keeps an opacity-only fade under reduced motion (no translate), by design.
    test('prefers-reduced-motion: stranica koristi samo fade, bez pomeranja', async ({ page }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto('/pretplata');
      await expect(headerBanner(page)).toBeVisible({ timeout: 60_000 });
      const name = await page
        .locator('main > div.page-enter')
        .evaluate((el) => getComputedStyle(el).animationName);
      expect(name).toBe('page-enter-fade');
    });
  });
}
