/**
 * Popis robe: start -> brojanje (set-line) -> završetak (complete) -> knjiženje (post), and the
 * variance on screen. Real admin-web bundle in Chromium; the cloud answers come from the
 * state-aware stand-in in e2e/fixtures/backend.ts, which refuses set-line before start.
 */
import { expect, test, useTheme, PRODUCTS, type Theme } from '../fixtures/backend';

for (const theme of ['light', 'dark'] as Theme[]) {
  test(`popis robe: od starta do knjiženja, razlika u zalihi (${theme} tema)`, async ({
    page,
    backend,
  }, testInfo) => {
    await useTheme(page, theme);
    const shot = async (name: string) => {
      const path = testInfo.outputPath(`${name}-${theme}.png`);
      await page.screenshot({ path, fullPage: true });
      await testInfo.attach(`${name}-${theme}`, { path, contentType: 'image/png' });
    };

    await page.goto('/procurement');
    await expect(page.locator('html')).toHaveClass(
      theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/
    );
    await page.getByRole('button', { name: 'Popisi' }).click();
    await page.getByLabel('Skladište za popis').selectOption({ label: 'Glavni magacin' });
    await page.getByRole('button', { name: 'Pokreni popis' }).click();

    await expect(page.getByRole('heading', { name: 'Popis: Glavni magacin' })).toBeVisible();
    const status = page.getByRole('status').filter({ hasText: 'Status:' });
    await expect(status).toContainText('Status: Nacrt');

    // Brojanje: 7 izbrojano, 10 u sistemu -> razlika -3. Blur šalje start pa set-line.
    const coffee = page.getByRole('row', { name: new RegExp(PRODUCTS.coffee.name) });
    const milk = page.getByRole('row', { name: new RegExp(PRODUCTS.milk.name) });
    await page.getByLabel(`Izbrojano: ${PRODUCTS.coffee.name}`).fill('7');
    await page.getByLabel(`Izbrojano: ${PRODUCTS.coffee.name}`).blur();
    await expect(status).toContainText('Status: U toku');
    await expect(status).toContainText('uneto 1 · razlika na 1 artikala');
    await expect(coffee.getByRole('cell').last()).toHaveText('-3');
    await expect(coffee.getByRole('cell').nth(1)).toHaveText('10');
    await expect(milk.getByRole('cell').last()).toHaveText('neprebrojano');

    await page.getByRole('button', { name: 'Završi popis' }).click();
    await expect(status).toContainText('Status: Završen');
    await expect(coffee.getByRole('cell').last()).toHaveText('-3');
    await shot('popis-razlika');

    await page.getByRole('button', { name: 'Proknjiži razliku' }).click();
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: 'Proknjiži', exact: true })
      .click();
    await expect(status).toContainText('Status: Proknjižen');
    // The stock level now carries the counted quantity: the "Sistem" column was re-read.
    await expect(coffee.getByRole('cell').nth(1)).toHaveText('7');
    await expect(milk.getByRole('cell').nth(1)).toHaveText('5');
    // Posting moved on-hand to the counted figure; that is not a system-quantity mismatch.
    await expect(page.getByText(/ne poklapa se/)).toHaveCount(0);
    await shot('popis-proknjizen');

    expect(backend.callsTo('stock-counts').filter((c) => c.startsWith('P'))).toEqual([
      'POST /inventory/stock-counts',
      'PATCH /inventory/stock-counts/count-1/start',
      'PATCH /inventory/stock-counts/count-1/set-line',
      'PATCH /inventory/stock-counts/count-1/complete',
      'PATCH /inventory/stock-counts/count-1/post',
    ]);
    expect(backend.onHand.get(PRODUCTS.coffee.id)).toBe('7.000000');
    expect(backend.counts[0].status).toBe('posted');
  });
}
