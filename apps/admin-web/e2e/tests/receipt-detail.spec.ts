/**
 * Izveštaji -> Po načinu plaćanja -> "Detalj računa" (iza NEXT_PUBLIC_ITEM_BALANCES_ENABLED, koji
 * playwright.config.ts uključuje samo za E2E). Prava stranica i pravi apiClient; odgovori kao
 * GET /orders/:id i GET /orders/:id/item-balances (order.controller.ts), novac u celim para.
 * 375 px, obe teme: bez vodoravnog preliva, mete najmanje 40 px, bez praznih tabela preko greške.
 */
import type { Page } from '@playwright/test';
import { expect, test, useTheme, type Theme } from '../fixtures/backend';

test.use({ viewport: { width: 375, height: 812 } });

const ID = '123e4567-e89b-12d3-a456-426614174000';
const order = {
  id: ID,
  items: [
    { id: 'i1', productName: 'Pivo', variantName: '0,5 l', quantity: 2 },
    { id: 'i2', productName: 'Kafa', variantName: null, quantity: 1 },
    { id: 'i3', productName: 'Sok', variantName: null, quantity: 1 },
  ],
};
const balances = [
  { orderItemId: 'i1', lineTotalMinor: 60000, allocatedMinor: 20000, remainingMinor: 40000 },
  { orderItemId: 'i2', lineTotalMinor: 30000, allocatedMinor: 30000, remainingMinor: 0 },
];

async function noOverflowAndTargets(page: Page) {
  const o = await page.evaluate(() => ({
    s: document.documentElement.scrollWidth,
    c: document.documentElement.clientWidth,
  }));
  expect(o.s).toBeLessThanOrEqual(o.c);
  const short = await page.evaluate(() =>
    Array.from(
      document.querySelectorAll<HTMLElement>(
        '[role="dialog"] button, form[aria-label="Detalj računa"] :is(button,input)'
      )
    )
      .filter((el) => el.getBoundingClientRect().height < 40)
      .map((el) => el.textContent)
  );
  expect(short).toEqual([]);
}

async function openDetail(page: Page) {
  await page.goto('/reports');
  await page.getByRole('tab', { name: 'Po načinu plaćanja' }).click();
  await page.getByLabel('ID računa').fill(ID);
  await page.getByRole('button', { name: 'Prikaži detalj' }).click();
}

for (const theme of ['light', 'dark'] as Theme[]) {
  test(`detalj računa: plaćeno/preostalo, nepoznato "—", 375 px (${theme} tema)`, async ({
    page,
    backend,
  }, testInfo) => {
    await useTheme(page, theme);
    backend.orderAnswer = () => ({ status: 200, body: order });
    backend.balancesAnswer = () => ({ status: 200, body: balances });
    await openDetail(page);
    const dialog = page.getByRole('dialog', { name: 'Detalj računa' });
    await expect(dialog.getByText('Pivo (0,5 l)')).toBeVisible();
    const lines = dialog.getByRole('listitem');
    await expect(lines.nth(0)).toContainText('200,00 din.');
    await expect(lines.nth(0)).toContainText('400,00 din.');
    await expect(lines.nth(0)).toContainText('Delimično');
    await expect(lines.nth(1)).toContainText('Plaćeno');
    await expect(lines.nth(2)).toContainText('—');
    await expect(lines.nth(2)).not.toContainText('0,00');
    await expect(lines.nth(2).getByTestId('line-status')).toHaveCount(0);
    await noOverflowAndTargets(page);
    const shot = testInfo.outputPath(`detalj-racuna-375-${theme}.png`);
    await page.screenshot({ path: shot, fullPage: true });
    await testInfo.attach(`detalj-racuna-375-${theme}`, { path: shot, contentType: 'image/png' });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  });
}

test('detalj računa: 404 daje poruku bez stavki i bez ponovnog pokušaja', async ({
  page,
  backend,
}) => {
  backend.orderAnswer = () => ({ status: 404, body: { message: 'nema' } });
  backend.balancesAnswer = () => ({ status: 404, body: { message: 'nema' } });
  await openDetail(page);
  await expect(page.getByRole('alert').filter({ hasText: 'Račun nije pronađen.' })).toBeVisible();
  await expect(page.getByRole('listitem')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Pokušaj ponovo' })).toHaveCount(0);
});

test('detalj računa: greška servera nudi "Pokušaj ponovo" i oporavak', async ({
  page,
  backend,
}) => {
  let healthy = false;
  backend.orderAnswer = () => (healthy ? { status: 200, body: order } : { status: 500, body: {} });
  backend.balancesAnswer = () => ({ status: 200, body: balances });
  await openDetail(page);
  const dialog = page.getByRole('dialog', { name: 'Detalj računa' });
  await expect(dialog.getByRole('alert')).toContainText('Nije moguće učitati račun');
  await expect(page.getByRole('listitem')).toHaveCount(0);
  healthy = true;
  await page.getByRole('button', { name: 'Pokušaj ponovo' }).click();
  await expect(page.getByRole('listitem')).toHaveCount(3);
});
