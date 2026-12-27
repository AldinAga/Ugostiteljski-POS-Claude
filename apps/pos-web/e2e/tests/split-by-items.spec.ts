/**
 * Split by items (kasa), with VITE_ENABLE_SPLIT_BY_ITEMS=true.
 *
 * The flag is a build-time switch and is off in the main bundle, so this spec runs in its own
 * Playwright project against a dev server started with the flag on (see playwright.config.ts).
 * It is the proof the owner needs before switching the flag on in production: a cashier picks
 * lines, pays them with the bill still open, then pays the rest, and each payment reaches the
 * gateway carrying the allocations it covers.
 *
 * The gateway is faked (see the header of e2e/fixtures/backend.ts): this proves the till's
 * screens and the request shapes, not that a real gateway accepts them.
 */
import { test, expect, jsonBody } from '../fixtures/backend';
import { PRODUCT_ESPRESSO, PRODUCT_RAKIJA } from '../fixtures/seed';
import { addProduct, loginAndOpenTable, pos } from '../support/pos';

/** Login -> Espreso (120,00) and Šljivovica (240,00) -> payment screen, everything settled. */
async function openPaymentWithTwoLines(page: import('@playwright/test').Page): Promise<void> {
  await page.goto('/login');
  await loginAndOpenTable(page);
  await expect(pos.ordersHeading(page)).toBeVisible();
  await addProduct(page, PRODUCT_ESPRESSO.name);
  await addProduct(page, PRODUCT_RAKIJA.name);
  await expect(pos.cart(page)).toContainText(/Ukupno\s*360,00 din\./);

  const complianceLookup = page.waitForResponse((r) => r.url().includes('/fiscal/profiles'));
  const ledgerLoad = page.waitForResponse(
    (r) => r.request().method() === 'GET' && /\/orders\/[^/]+\/payments$/.test(r.url())
  );
  const shiftLookup = page.waitForResponse((r) => r.url().includes('/payments/cash-sessions'));
  await pos.goToPayment(page).click();
  await expect(pos.paymentHeading(page)).toBeVisible();
  await Promise.all([complianceLookup, ledgerLoad, shiftLookup]);
}

const wholeBill = (page: import('@playwright/test').Page) =>
  page.getByRole('button', { name: 'Ceo račun', exact: true });
const byItems = (page: import('@playwright/test').Page) =>
  page.getByRole('button', { name: 'Po stavkama', exact: true });
const line = (page: import('@playwright/test').Page, name: string) =>
  page.getByRole('button', { name: new RegExp(`× ${name}`) });
const next = (page: import('@playwright/test').Page) =>
  page.getByRole('button', { name: 'Dalje', exact: true });

test.describe('Split by items (flag on)', () => {
  test('two guests pay their own line each; the bill closes after the second', async ({
    page,
    backend,
  }) => {
    backend.scenario.fiscalComplianceMode = 'optional';
    backend.scenario.fiscalIssuance = 'succeeded';
    await openPaymentWithTwoLines(page);

    // The whole bill stays the default; the split is one tap away.
    await expect(wholeBill(page)).toHaveAttribute('aria-pressed', 'true');
    await byItems(page).click();
    await expect(byItems(page)).toHaveAttribute('aria-pressed', 'true');

    // Guest one: the espresso only.
    await line(page, PRODUCT_ESPRESSO.name).click();
    await expect(page.getByRole('region', { name: 'Podela po stavkama' })).toContainText(
      /Za naplatu\s*120,00 din\./
    );
    await next(page).click();
    await pos.payCash(page).click();

    // The bill is still open and the paid line can no longer be picked.
    await expect(line(page, PRODUCT_ESPRESSO.name)).toBeDisabled();
    await expect(line(page, PRODUCT_ESPRESSO.name)).toContainText('Plaćeno');
    await expect(line(page, PRODUCT_RAKIJA.name)).toBeEnabled();

    // Guest two: the rest.
    await line(page, PRODUCT_RAKIJA.name).click();
    await expect(page.getByRole('region', { name: 'Podela po stavkama' })).toContainText(
      /Za naplatu\s*240,00 din\./
    );
    await next(page).click();
    await pos.payCash(page).click();
    await expect(pos.fiscalBanner(page)).toContainText('Fiskalni račun izdat.');

    // --- request contracts ---------------------------------------------------
    const orderId = jsonBody(backend.matching('POST', '/orders')[0]).id;
    const payments = backend.matching('POST', `/orders/${orderId}/payments`);
    expect(payments).toHaveLength(2);
    const [first, second] = payments.map((p) => p.body as Record<string, unknown>);
    expect(first).toMatchObject({
      methodType: 'cash',
      amountMinor: PRODUCT_ESPRESSO.basePriceMinor,
      allocations: [
        { orderItemId: expect.any(String), amountMinor: PRODUCT_ESPRESSO.basePriceMinor },
      ],
    });
    expect(second).toMatchObject({
      methodType: 'cash',
      amountMinor: PRODUCT_RAKIJA.basePriceMinor,
      allocations: [
        { orderItemId: expect.any(String), amountMinor: PRODUCT_RAKIJA.basePriceMinor },
      ],
    });
    // Two different lines, each paid once.
    const lineOf = (body: Record<string, unknown>) =>
      (body.allocations as Array<{ orderItemId: string }>)[0].orderItemId;
    expect(lineOf(first)).not.toBe(lineOf(second));
  });

  test('the whole-bill path sends no allocations, flag on or not', async ({ page, backend }) => {
    backend.scenario.fiscalComplianceMode = 'optional';
    backend.scenario.fiscalIssuance = 'succeeded';
    await openPaymentWithTwoLines(page);

    await pos.payCash(page).click();
    await expect(pos.fiscalBanner(page)).toContainText('Fiskalni račun izdat.');

    const orderId = jsonBody(backend.matching('POST', '/orders')[0]).id;
    const [payment] = backend.matching('POST', `/orders/${orderId}/payments`);
    expect(payment.body).toMatchObject({ methodType: 'cash', amountMinor: 36000 });
    expect(payment.body).not.toHaveProperty('allocations');
  });
});
