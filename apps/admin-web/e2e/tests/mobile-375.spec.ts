/**
 * 375 px (telefon): popis robe i prag storna u obe teme. Proverava da nema vodoravnog preliva
 * stranice, da dugmad i polja u prikazanom odeljku nisu niža od 40 px i pravi snimke.
 * Snimci idu u prilog testa; sa E2E_SNAPSHOT_DIR (npr. docs/e2e-snapshots) i na disk, kao u #123.
 */
import type { Page } from '@playwright/test';
import { expect, test, useTheme, PRODUCTS, type Theme } from '../fixtures/backend';

test.use({ viewport: { width: 375, height: 812 } });

const MIN_TARGET_PX = 40;

async function expectNoHorizontalOverflow(page: Page) {
  const { scroll, client } = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(scroll, `scrollWidth ${scroll} > clientWidth ${client}`).toBeLessThanOrEqual(client);
}

/** Visible buttons, inputs and selects inside `scope` that are shorter than MIN_TARGET_PX. */
async function shortTargets(page: Page, selector: string) {
  return page.evaluate(
    ([sel, min]) =>
      Array.from(document.querySelectorAll(sel as string))
        .flatMap((root) =>
          Array.from(root.querySelectorAll<HTMLElement>('button, input, select, a[href]'))
        )
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.height < (min as number);
        })
        .map(
          (el) =>
            `${el.tagName} "${el.getAttribute('aria-label') ?? el.textContent?.trim()}" ${Math.round(el.getBoundingClientRect().height)}px`
        ),
    [selector, MIN_TARGET_PX] as const
  );
}

for (const theme of ['light', 'dark'] as Theme[]) {
  test.describe(`375 px, ${theme} tema`, () => {
    test.beforeEach(async ({ page }) => {
      await useTheme(page, theme);
    });

    const shot = async (
      page: Page,
      testInfo: import('@playwright/test').TestInfo,
      name: string
    ) => {
      const file = `${name}-375-${theme}.png`;
      const path = testInfo.outputPath(file);
      await page.screenshot({ path, fullPage: true });
      await testInfo.attach(file, { path, contentType: 'image/png' });
      const dir = process.env.E2E_SNAPSHOT_DIR;
      if (dir) await page.screenshot({ path: `${dir}/${file}`, fullPage: true });
    };

    test('popis robe se vidi bez vodoravnog preliva', async ({ page, backend }, testInfo) => {
      await page.goto('/procurement');
      await page.getByRole('button', { name: 'Popisi' }).click();
      await page.getByLabel('Skladište za popis').selectOption({ label: 'Glavni magacin' });
      await page.getByRole('button', { name: 'Pokreni popis' }).click();
      await expect(page.getByRole('heading', { name: 'Popis: Glavni magacin' })).toBeVisible();
      await page.getByLabel(`Izbrojano: ${PRODUCTS.coffee.name}`).fill('7');
      await page.getByLabel(`Izbrojano: ${PRODUCTS.coffee.name}`).blur();
      await expect(page.getByRole('status').filter({ hasText: 'Status:' })).toContainText('U toku');
      void backend;

      // Tabela se pomera unutar svog okvira; kolona Artikal ne sme da se svede na par slova.
      const nameCol = await page.getByRole('columnheader', { name: 'Artikal' }).boundingBox();
      expect(nameCol?.width ?? 0).toBeGreaterThanOrEqual(100);
      // Polje za unos brojanja mora da bude celo na ekranu, bez pomeranja tabele.
      const input = await page.getByLabel(`Izbrojano: ${PRODUCTS.coffee.name}`).boundingBox();
      expect((input?.x ?? 0) + (input?.width ?? 0)).toBeLessThanOrEqual(375);
      await expectNoHorizontalOverflow(page);
      expect(await shortTargets(page, 'main')).toEqual([]);
      await shot(page, testInfo, 'popis');
    });

    test('prag storna se vidi bez vodoravnog preliva', async ({ page, backend }, testInfo) => {
      await page.goto('/settings');
      const section = page.getByRole('region', { name: 'Prag storna' });
      await section.getByLabel('Prag u dinarima (din.)').fill('1.500,00');
      await section.getByRole('button', { name: 'Sačuvaj prag' }).click();
      await expect(section.getByText('Na kasi trenutno: nije podešeno')).toBeVisible();
      void backend;
      await section.scrollIntoViewIfNeeded();

      await expectNoHorizontalOverflow(page);
      expect(
        await shortTargets(page, '[aria-label="Prag storna"], section[aria-labelledby]')
      ).toEqual([]);
      await shot(page, testInfo, 'prag');
    });
  });
}
