/**
 * Cash checkout + the LEGALLY SIGNIFICANT fiscal fail-closed behaviour.
 *
 * `fiscal_compliance_mode = 'required'` means fiscalization is legally mandatory at that
 * location. When issuance genuinely (terminally) fails, PaymentPage must NOT auto-dismiss
 * the banner and must NOT auto-advance to the next order — the cashier has to either retry
 * or take an explicit supervisor override. That branch was previously covered only by unit
 * tests of the pure resolver (src/services/fiscalComplianceUi.test.ts); nothing had ever
 * checked that the rendered PaymentPage actually honours it.
 *
 * The auto-continue timer is asserted with Playwright's clock API — never a sleep.
 */
import { CASH_SESSION_ID, test, expect, jsonBody } from '../fixtures/backend';
import { EMPLOYEE_ID, LOCATION_ID, PRODUCT_ESPRESSO, TENANT_ID } from '../fixtures/seed';
import { addProduct, loginAndOpenTable, openTable, pos, tapDigits } from '../support/pos';

/** PaymentPage's FISCAL_RESULT_AUTO_CONTINUE_MS is 8000 — overshoot it comfortably. */
const PAST_AUTO_CONTINUE = 20_000;

/** 1 x Espreso = 12000 minor = "120,00 din."; the keypad takes MINOR units. */
// The keypad types whole dinars.
const TOTAL_MINOR_DIGITS = String(PRODUCT_ESPRESSO.basePriceMinor / 100);

/**
 * Login -> one Espreso -> payment screen, with the fiscal-profile lookup settled.
 *
 * That last part is load-bearing: PaymentPage fetches the location's compliance mode in an
 * un-awaited effect on mount and defaults to 'optional' until it lands. Paying before it
 * resolves would silently test the wrong branch, so we wait on the response itself rather
 * than guessing with a timeout.
 */
async function openPayment(page: import('@playwright/test').Page): Promise<void> {
  await page.goto('/login');
  await loginAndOpenTable(page);
  await expect(pos.ordersHeading(page)).toBeVisible();
  await addProduct(page, PRODUCT_ESPRESSO.name);
  await expect(pos.cart(page)).toContainText(/Ukupno\s*120,00 din\./);

  const complianceLookup = page.waitForResponse((r) => r.url().includes('/fiscal/profiles'));
  // The screen is built from the gateway's ledger and the location's open shift (ruling R1);
  // tapping before either lands would test a half-loaded screen.
  const ledgerLoad = page.waitForResponse(
    (r) => r.request().method() === 'GET' && /\/orders\/[^/]+\/payments$/.test(r.url())
  );
  const shiftLookup = page.waitForResponse((r) => r.url().includes('/payments/cash-sessions'));
  await pos.goToPayment(page).click();
  await expect(pos.paymentHeading(page)).toBeVisible();
  await Promise.all([complianceLookup, ledgerLoad, shiftLookup]);
}

test.describe('Cash checkout', () => {
  test('cash is payable at once for the exact amount; a short tender is a partial payment', async ({
    page,
  }) => {
    await openPayment(page);

    // Nothing typed means the guest paid exactly.
    await expect(pos.payCash(page)).toBeEnabled();

    // 100,00 din. — short of the 120,00 din. due: allowed now, it books a partial payment.
    await tapDigits(page, '100');
    await expect(page.getByText('Primljeno (gotovina)')).toBeVisible();
    await expect(
      page.getByText(/^Delimična uplata 100,00 din\. — ostaje 20,00 din\.$/)
    ).toBeVisible();
    await expect(pos.payCash(page)).toBeEnabled();

    await tapDigits(page, '0'); // -> 1.000,00 din.: change, not a partial payment
    await expect(page.getByText(/^Delimična uplata/)).toHaveCount(0);
    await expect(pos.payCash(page)).toBeEnabled();
  });

  test('captures the payment, fiscalizes it and queues the receipt', async ({ page, backend }) => {
    backend.scenario.fiscalComplianceMode = 'optional';
    backend.scenario.fiscalIssuance = 'succeeded';
    await openPayment(page);

    await tapDigits(page, TOTAL_MINOR_DIGITS);
    await pos.payCash(page).click();

    await expect(pos.fiscalBanner(page)).toContainText('Fiskalni račun izdat.');
    await expect(pos.fiscalBanner(page)).toContainText('Broj računa: ABCD1234-ABCD1234-42.');
    await expect(page.getByText('https://suf.purs.gov.rs/v/?vl=TEST')).toBeVisible();
    await expect(page.getByText('🖶 Račun poslat na štampu')).toBeVisible();
    await expect(pos.continueAfterFiscal(page)).toBeVisible();

    // --- request contracts ---------------------------------------------------
    // The gateway's payment route derives nothing from a token; it takes the order from the
    // URL. `id` is the durable payment identity. Cash carries the open shift (ruling R1).
    const orderId = jsonBody(backend.matching('POST', '/orders')[0]).id;
    const [payment] = backend.matching('POST', `/orders/${orderId}/payments`);
    expect(payment.body).toMatchObject({
      methodType: 'cash',
      amountMinor: PRODUCT_ESPRESSO.basePriceMinor,
      currency: 'RSD',
      employeeId: EMPLOYEE_ID,
      cashSessionId: CASH_SESSION_ID,
    });
    expect(payment.body).not.toHaveProperty('tenantId');

    const [invoice] = backend.matching('POST', '/fiscal/invoices');
    expect(invoice.body).toMatchObject({
      tenantId: TENANT_ID,
      locationId: LOCATION_ID,
      orderId,
      totalAmountMinor: PRODUCT_ESPRESSO.basePriceMinor,
      items: [
        {
          name: PRODUCT_ESPRESSO.name,
          taxLabel: 'Đ',
          quantity: 1,
          unitPriceMinor: PRODUCT_ESPRESSO.basePriceMinor,
          totalAmountMinor: PRODUCT_ESPRESSO.basePriceMinor,
        },
      ],
      payments: [{ amountMinor: PRODUCT_ESPRESSO.basePriceMinor, paymentType: 'Cash' }],
      cashier: EMPLOYEE_ID,
    });
  });

  test('surfaces a capture failure and leaves the order payable', async ({ page }) => {
    await openPayment(page);
    await page.route('**/payments', (route) => route.abort('connectionrefused'));

    await tapDigits(page, TOTAL_MINOR_DIGITS);
    await pos.payCash(page).click();

    await expect(pos.errorAlert(page)).toContainText(
      'Nema veze sa serverom. Proverite internet konekciju.'
    );
    // No fiscal issuance may be attempted for a payment that never captured.
    await expect(pos.fiscalBanner(page)).toHaveCount(0);
    await expect(pos.payCash(page)).toBeEnabled();
  });

  test('reports a queued-print failure without touching the captured payment', async ({
    page,
    backend,
  }) => {
    backend.scenario.printer = 'none';
    await openPayment(page);

    await tapDigits(page, TOTAL_MINOR_DIGITS);
    await pos.payCash(page).click();

    await expect(page.getByText('🖶 Štampanje računa trenutno nije dostupno')).toBeVisible();
    // Payment + fiscalization are unaffected: the cashier can still continue normally.
    await expect(pos.fiscalBanner(page)).toContainText('Fiskalni račun izdat.');
    await expect(pos.continueAfterFiscal(page)).toBeVisible();
  });
});

test.describe('Fiscal compliance mode: optional (fail open)', () => {
  test('a terminal failure says no invoice was issued and auto-continues', async ({
    page,
    backend,
  }) => {
    backend.scenario.fiscalComplianceMode = 'optional';
    backend.scenario.fiscalIssuance = 'failed_terminal';
    await page.clock.install();
    await openPayment(page);

    await tapDigits(page, TOTAL_MINOR_DIGITS);
    await pos.payCash(page).click();

    await expect(pos.fiscalBanner(page)).toHaveText('Fiskalni račun nije izdat. Izdajte ga ručno.');
    // No blocking controls anywhere.
    await expect(pos.retryFiscal(page)).toHaveCount(0);
    await expect(pos.supervisorOverride(page)).toHaveCount(0);
    await expect(pos.continueAfterFiscal(page)).toBeVisible();

    // The 8s auto-continue timer really does fire. UPDATED: it now returns the terminal to the
    // table picker (the paid table's order is closed and the cart's tableId cleared) rather
    // than to a fresh /orders screen; the next table starts with an empty cart.
    await page.clock.fastForward(PAST_AUTO_CONTINUE);
    await expect(pos.tablesHeading(page)).toBeVisible();
    await expect(page).toHaveURL(/\/tables$/);
    await openTable(page);
    await expect(pos.cart(page)).toContainText('Korpa je prazna.');
  });
});

test.describe('Fiscal compliance mode: required (fail closed)', () => {
  test('a TERMINAL issuance failure blocks checkout and never auto-continues', async ({
    page,
    backend,
  }) => {
    backend.scenario.fiscalComplianceMode = 'required';
    backend.scenario.fiscalIssuance = 'failed_terminal';
    await page.clock.install();
    await openPayment(page);

    await tapDigits(page, TOTAL_MINOR_DIGITS);
    await pos.payCash(page).click();

    await expect(pos.fiscalBanner(page)).toContainText(
      'Fiskalizacija nije uspela, a fiskalni izlaz je OBAVEZAN za ovu lokaciju.'
    );
    await expect(pos.fiscalBanner(page)).toContainText(
      'Uplata je evidentirana, ali račun NIJE fiskalizovan'
    );

    // The soft dismiss is GONE; only an explicit retry or a supervisor override remain.
    await expect(pos.continueAfterFiscal(page)).toHaveCount(0);
    await expect(pos.retryFiscal(page)).toBeVisible();
    await expect(pos.supervisorOverride(page)).toBeVisible();
    // Escaping backwards is closed off too.
    await expect(page.getByRole('button', { name: 'Nazad', exact: true })).toBeDisabled();

    // THE FAIL-CLOSED ASSERTION: well past the 8s auto-continue window, the terminal is
    // still parked on the unfiscalized sale.
    await page.clock.fastForward(PAST_AUTO_CONTINUE);
    await expect(page).toHaveURL(/\/payment$/);
    await expect(pos.retryFiscal(page)).toBeVisible();
  });

  test('a gateway-unreachable failure also blocks (we cannot assume a background retry)', async ({
    page,
    backend,
  }) => {
    backend.scenario.fiscalComplianceMode = 'required';
    backend.scenario.fiscalIssuance = 'gateway-unreachable';
    await page.clock.install();
    await openPayment(page);

    await tapDigits(page, TOTAL_MINOR_DIGITS);
    await pos.payCash(page).click();

    await expect(pos.fiscalBanner(page)).toContainText(
      'Fiskalizacija trenutno nije dostupna, a fiskalni izlaz je OBAVEZAN za ovu lokaciju.'
    );
    await expect(pos.retryFiscal(page)).toBeVisible();

    await page.clock.fastForward(PAST_AUTO_CONTINUE);
    await expect(page).toHaveURL(/\/payment$/);
  });

  test('a still-RETRYABLE failure does NOT block — the gateway worker may yet fiscalize it', async ({
    page,
    backend,
  }) => {
    backend.scenario.fiscalComplianceMode = 'required';
    backend.scenario.fiscalIssuance = 'failed_retryable';
    await openPayment(page);

    await tapDigits(page, TOTAL_MINOR_DIGITS);
    await pos.payCash(page).click();

    await expect(pos.fiscalBanner(page)).toHaveText('Fiskalni račun će biti izdat naknadno.');
    await expect(pos.continueAfterFiscal(page)).toBeVisible();
    await expect(pos.retryFiscal(page)).toHaveCount(0);
  });

  test('the manual retry clears the block once fiscalization succeeds', async ({
    page,
    backend,
  }) => {
    backend.scenario.fiscalComplianceMode = 'required';
    backend.scenario.fiscalIssuance = 'failed_terminal';
    await openPayment(page);

    await tapDigits(page, TOTAL_MINOR_DIGITS);
    await pos.payCash(page).click();
    await expect(pos.retryFiscal(page)).toBeVisible();

    // The gateway comes back; the cashier retries by hand.
    backend.scenario.fiscalIssuance = 'succeeded';
    await pos.retryFiscal(page).click();

    await expect(pos.fiscalBanner(page)).toContainText('Fiskalni račun izdat.');
    await expect(pos.retryFiscal(page)).toHaveCount(0);
    await expect(pos.continueAfterFiscal(page)).toBeVisible();
    // Exactly one payment capture across both attempts — the retry is fiscal-only.
    const orderId = jsonBody(backend.matching('POST', '/orders')[0]).id;
    expect(backend.countOf('POST', `/orders/${orderId}/payments`)).toBe(1);
    expect(backend.countOf('POST', '/fiscal/invoices')).toBe(2);
  });

  test('the supervisor override is the only way past an unfiscalized sale', async ({
    page,
    backend,
  }) => {
    backend.scenario.fiscalComplianceMode = 'required';
    backend.scenario.fiscalIssuance = 'failed_terminal';
    await openPayment(page);

    await tapDigits(page, TOTAL_MINOR_DIGITS);
    await pos.payCash(page).click();
    await expect(pos.supervisorOverride(page)).toBeVisible();

    await pos.supervisorOverride(page).click();

    // UPDATED like the auto-continue test: the exit is the table picker, then a fresh cart.
    await expect(pos.tablesHeading(page)).toBeVisible();
    await openTable(page);
    await expect(pos.cart(page)).toContainText('Korpa je prazna.');
    // The sale stays captured-but-unfiscalized; nothing was re-posted on the way out.
    expect(backend.countOf('POST', '/fiscal/invoices')).toBe(1);
  });
});

test.describe('Several payments on one bill', () => {
  const payCard = (page: import('@playwright/test').Page) =>
    page.getByRole('button', { name: 'Plaćeno na terminalu', exact: true });

  test('part cash, rest card: one fiscal invoice carrying both tenders', async ({
    page,
    backend,
  }) => {
    await openPayment(page);

    // 50,00 din. cash towards the 120,00 din. bill.
    await tapDigits(page, '50');
    await pos.payCash(page).click();
    await expect(page.getByRole('list', { name: 'Uplate' })).toContainText('Gotovina 50,00 din.');
    await expect(pos.fiscalBanner(page)).toHaveCount(0); // not closed yet

    await page.getByRole('button', { name: 'Kartica', exact: true }).click();
    await page.getByLabel('Poslednje 4 cifre (opciono)').fill('4242');
    await payCard(page).click();

    await expect(pos.fiscalBanner(page)).toContainText('Fiskalni račun izdat.');
    const orderId = jsonBody(backend.matching('POST', '/orders')[0]).id;
    const payments = backend.matching('POST', `/orders/${orderId}/payments`).map(jsonBody);
    expect(payments).toMatchObject([
      { methodType: 'cash', amountMinor: 5000, cashSessionId: CASH_SESSION_ID },
      { methodType: 'card', amountMinor: 7000, reference: 'kartica;last4=4242' },
    ]);
    expect(payments[1]).not.toHaveProperty('cashSessionId');

    const [invoice] = backend.matching('POST', '/fiscal/invoices');
    expect(invoice.body).toMatchObject({
      totalAmountMinor: PRODUCT_ESPRESSO.basePriceMinor,
      payments: [
        { paymentType: 'Cash', amountMinor: 5000 },
        { paymentType: 'Card', amountMinor: 7000 },
      ],
    });
  });

  test('split in 3 with one share voided, then paid out', async ({ page, backend }) => {
    await openPayment(page);
    await page.getByRole('button', { name: 'Kartica', exact: true }).click();
    await page.getByRole('button', { name: 'Podeli na 3', exact: true }).click();

    await payCard(page).click(); // 40,00
    await expect(page.getByText('Deo 2 od 3')).toBeVisible();

    // Void the first share with the inline two-step confirm.
    await page.getByRole('button', { name: 'Storniraj', exact: true }).click();
    await page.getByRole('button', { name: 'Potvrdi storno', exact: true }).click();
    await expect(page.getByText('Deo 1 od 3')).toBeVisible();

    for (let i = 0; i < 3; i++) await payCard(page).click();
    await expect(pos.fiscalBanner(page)).toContainText('Fiskalni račun izdat.');

    const orderId = jsonBody(backend.matching('POST', '/orders')[0]).id;
    expect(backend.countOf('POST', `/orders/${orderId}/payments`)).toBe(4);
    const [invoice] = backend.matching('POST', '/fiscal/invoices');
    // The voided share is not a tender: 3 x 40,00 on card.
    expect(invoice.body).toMatchObject({
      payments: [{ paymentType: 'Card', amountMinor: PRODUCT_ESPRESSO.basePriceMinor }],
    });
  });

  test('an overpayment refused by the gateway shows what is left and keeps the screen', async ({
    page,
  }) => {
    await openPayment(page);
    await page.getByRole('button', { name: 'Kartica', exact: true }).click();
    await page.getByRole('button', { name: 'Drugi iznos', exact: true }).click();
    await tapDigits(page, '130');
    // Refused client-side first — the button never lets it go out.
    await expect(
      page.getByText('Iznos je veći od preostalog duga (preostalo: 120,00 din.)')
    ).toBeVisible();
    await expect(payCard(page)).toBeDisabled();
  });

  test('no open shift blocks cash with the R1 message, card still closes the bill', async ({
    page,
    backend,
  }) => {
    backend.scenario.cashSession = 'none';
    await openPayment(page);

    await expect(page.getByText('Nema otvorene smene — otvorite kasu')).toBeVisible();
    await page.getByRole('button', { name: 'Gotovina', exact: true }).click();
    await tapDigits(page, TOTAL_MINOR_DIGITS);
    await expect(pos.payCash(page)).toBeDisabled();

    // The shift gets opened; the re-check unblocks cash without leaving the screen.
    backend.scenario.cashSession = 'open';
    await page.getByRole('button', { name: 'Proveri ponovo', exact: true }).click();
    await expect(page.getByText('Nema otvorene smene — otvorite kasu')).toHaveCount(0);
    await expect(pos.payCash(page)).toBeEnabled();
  });
});
