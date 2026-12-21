/**
 * Izveštaj "Marža" (Izveštaji -> Marža): the real page and apiClient against an answer shaped like
 * GET /analytics/cogs-margin (apps/cloud-api cogs-margin.service.ts): money as decimal strings,
 * revenueWithCostMinor per row, mixed rows carry the status of their largest cost gap.
 */
import { expect, test, useTheme, type Theme } from '../fixtures/backend';

const row = (over: Record<string, unknown>) => ({
  groupKey: 'k',
  groupLabel: 'Artikal',
  revenueMinor: '100000',
  revenueWithCostMinor: '100000',
  cogsNetMinor: '40000',
  marginMinor: '60000',
  marginPctBps: 6000,
  costStatus: 'costed',
  estimatedShareBps: 0,
  ...over,
});

const report = (groupBy: string, over: Record<string, unknown> = {}) => ({
  groupBy,
  currency: 'RSD',
  from: null,
  to: null,
  rows: [
    row({ groupKey: 'p1', groupLabel: 'Kafa' }),
    row({
      groupKey: 'p2',
      groupLabel: 'Pivo',
      costStatus: 'estimated',
      estimatedShareBps: 2500,
    }),
    row({
      groupKey: 'p3',
      groupLabel: 'Bez recepta',
      revenueMinor: '77700',
      revenueWithCostMinor: '0',
      cogsNetMinor: null,
      marginMinor: null,
      marginPctBps: null,
      costStatus: 'no_recipe',
    }),
    row({
      groupKey: 'p4',
      groupLabel: 'Mešano',
      revenueMinor: '100000',
      revenueWithCostMinor: '40000',
      cogsNetMinor: '10000',
      marginMinor: '30000',
      marginPctBps: 7500,
      costStatus: 'no_recipe',
    }),
    row({
      groupKey: 'p5',
      groupLabel: 'Stari artikl',
      revenueMinor: '500000',
      revenueWithCostMinor: '0',
      cogsNetMinor: null,
      marginMinor: null,
      marginPctBps: null,
      costStatus: 'legacy',
    }),
    // PR #151, storno of a whole bill. Written off: cost stays, revenue 0, margin negative, no percent.
    row({
      groupKey: 'p6',
      groupLabel: 'Otpisano',
      revenueMinor: '0',
      revenueWithCostMinor: '0',
      cogsNetMinor: '40000',
      marginMinor: '-40000',
      marginPctBps: null,
    }),
    // Restocked: the cost leaves too, so the group is neutral.
    row({
      groupKey: 'p7',
      groupLabel: 'Vraćeno na stanje',
      revenueMinor: '0',
      revenueWithCostMinor: '0',
      cogsNetMinor: '0',
      marginMinor: '0',
      marginPctBps: null,
    }),
  ],
  refunded: { items: 3, revenueMinor: '120000' },
  coverage: { items: 9, revenueMinor: '877700', byStatus: {} },
  coverageWarning: {
    itemsWithoutCost: 4,
    revenueWithoutCostShareBps: 6000,
    partialRefunds: { documents: 2, amountMinor: '150000' },
  },
  refundWriteOffMinor: '70000',
  ...over,
});

async function openMargin(page: import('@playwright/test').Page) {
  await page.goto('/reports');
  await page.getByRole('tab', { name: 'Marža', exact: true }).click();
}

for (const theme of ['light', 'dark'] as Theme[]) {
  test(`marža: stringovi, procena, nepoznat trošak, legacy, povraćaji, otpis, grupisanja (${theme} tema)`, async ({
    page,
    backend,
  }, testInfo) => {
    await useTheme(page, theme);
    backend.cogsAnswer = (q) => ({ status: 200, body: report(q.get('groupBy') ?? 'product') });
    await openMargin(page);
    await expect(page.locator('html')).toHaveClass(
      theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/
    );

    const table = page.getByRole('table', { name: 'Marža sa snimljenim troškom' });
    await expect(table).toBeVisible();
    expect(backend.cogsQueries[0]?.get('locationId')).toBe('loc-e2e');
    expect(backend.cogsQueries[0]?.get('groupBy')).toBe('product');

    // fully costed: 1.000,00 revenue, 400,00 cost, 600,00 margin, 60,00 %
    const kafa = table.getByRole('row', { name: /Kafa/ });
    await expect(kafa).toContainText('1.000,00');
    await expect(kafa).toContainText('600,00');
    await expect(kafa).toContainText('60,00 %');
    await expect(kafa).not.toContainText('procena');

    await expect(table.getByRole('row', { name: /Pivo/ })).toContainText('procena 25,00 %');

    // unknown cost is text, never 0,00
    const unknown = table.getByRole('row', { name: /Bez recepta/ });
    await expect(unknown).toContainText('nepoznat trošak, unesi recept');
    await expect(unknown).not.toContainText('0,00 ');
    await expect(unknown).toContainText('nema recepta');

    // mixed row: margin over the known part (300,00 / 75,00 %), status of its biggest gap
    const mixed = table.getByRole('row', { name: /Mešano/ });
    await expect(mixed).toContainText('300,00');
    await expect(mixed).toContainText('75,00 %');
    await expect(mixed).toContainText('nema recepta');

    // legacy-only rows live in their own section and not in the totals
    const legacy = page.getByTestId('cogs-legacy');
    await expect(legacy).toContainText('Stari artikl');
    await expect(table).not.toContainText('Stari artikl');
    // known revenue = 1.000,00 + 1.000,00 + 400,00 = 2.400,00 (not 8.777,00)
    await expect(page.getByTestId('cogs-card-revenue')).toContainText('2.400,00');
    await expect(page.getByTestId('cogs-card-revenue')).not.toContainText('8.777,00');

    await expect(page.getByTestId('cogs-partial-refunds')).toContainText('2 dokumenata');
    await expect(page.getByTestId('cogs-partial-refunds')).toContainText('1.500,00');
    await expect(page.getByTestId('cogs-card-writeoff')).toContainText('700,00');
    await expect(page.getByTestId('cogs-card-cogs')).not.toContainText('700,00');
    await expect(page.getByTestId('cogs-card-writeoff')).toContainText('već uračunato');

    // refunded block is its own notice, never part of revenue
    await expect(page.getByTestId('cogs-refunded')).toContainText('Stornirano: 3 stavki, 1.200,00');
    await expect(page.getByTestId('cogs-card-revenue')).not.toContainText('1.200,00');

    // written off: minus sign, "gubitak" for screen readers, no percent
    const wo = table.getByRole('row', { name: /Otpisano/ });
    await expect(wo).toContainText('-400,00');
    await expect(wo).toContainText('gubitak');
    await expect(wo).toContainText('nema prihoda');
    await expect(wo.getByTestId('cogs-negative')).toBeVisible(); // red loss marker

    // restocked: neutral zero margin, nothing red
    const rs = table.getByRole('row', { name: /Vraćeno na stanje/ });
    await expect(rs).toContainText('0,00');
    await expect(rs.getByTestId('cogs-negative')).toHaveCount(0);

    const shot = testInfo.outputPath(`marza-${theme}.png`);
    await page.screenshot({ path: shot, fullPage: true });
    await testInfo.attach(`marza-${theme}`, { path: shot, contentType: 'image/png' });

    for (const [label, groupBy, column] of [
      ['Po smeni kase', 'cash-session', 'Smena kase'],
      ['Po lokaciji', 'location', 'Lokacija'],
      ['Po periodu', 'period', 'Dan'],
    ] as const) {
      await page.getByLabel('Grupisanje').selectOption({ label });
      await expect(page.getByRole('columnheader', { name: column }).first()).toBeVisible();
      await expect.poll(() => backend.cogsQueries.at(-1)?.get('groupBy')).toBe(groupBy);
    }
  });
}

test('marža: više valuta u opsegu (400) daje razumljivu poruku', async ({ page, backend }) => {
  backend.cogsAnswer = () => ({
    status: 400,
    body: { message: 'Izveštaj ne meša valute: u opsegu postoji više od jedne.' },
  });
  await openMargin(page);
  await expect(page.getByRole('alert').filter({ hasText: 'više od jedne valute' })).toBeVisible();
  await expect(page.getByRole('table')).toHaveCount(0);
});

test('marža: bez dozvole (403) daje poruku, bez brojki', async ({ page, backend }) => {
  backend.cogsAnswer = () => ({ status: 403, body: { message: 'Forbidden' } });
  await openMargin(page);
  await expect(page.getByRole('alert').filter({ hasText: 'Nemaš dozvolu' })).toBeVisible();
  await expect(page.getByRole('table')).toHaveCount(0);
});
