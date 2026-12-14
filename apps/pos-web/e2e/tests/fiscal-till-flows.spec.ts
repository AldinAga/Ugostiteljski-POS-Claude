/**
 * Till fiscal flows (spec 2026-12-08 section 3): Storno, Kopija, Avans from the "Nedavni računi"
 * screen, which lists the location's recent fiscal documents (closed bills included). The gateway
 * side is the fixture's mock of the agreed contract; nothing here proves behaviour against a real PFR.
 */
import { CASH_SESSION_ID, test, expect, jsonBody } from '../fixtures/backend';
import { EMPLOYEE_ID } from '../fixtures/seed';
import { loginAsCashier, pos } from '../support/pos';

const BASE = ['orders.create', 'orders.read', 'orders.add_item', 'payments.view'];

async function openPanel(page: import('@playwright/test').Page) {
  await page.goto('/login');
  await loginAsCashier(page);
  await expect(pos.tablesHeading(page)).toBeVisible();
  await page.getByRole('button', { name: 'Nedavni računi', exact: true }).click();
  const screen = page.getByRole('region', { name: 'Nedavni računi' });
  await expect(screen).toContainText('Račun — ABCD1234-ABCD1234-42');
  return screen;
}

test('without the fiscal permissions there is no entry point at all', async ({ page, backend }) => {
  backend.scenario.permissions = BASE;
  await page.goto('/login');
  await loginAsCashier(page);
  await expect(pos.tablesHeading(page)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Nedavni računi', exact: true })).toHaveCount(0);
});

test('an unreachable gateway shows the unknown state, never an empty list', async ({
  page,
  backend,
}) => {
  backend.scenario.permissions = [...BASE, 'pos.fiscal.copy'];
  await page.route('**/fiscal/invoices?limit=*', (route) => route.abort('connectionrefused'));
  await page.goto('/login');
  await loginAsCashier(page);
  await page.getByRole('button', { name: 'Nedavni računi', exact: true }).click();
  const screen = page.getByRole('region', { name: 'Nedavni računi' });
  await expect(screen).toContainText('Ne znamo stanje računa');
  await expect(screen).not.toContainText('Nema nedavnih fiskalnih računa.');
});

test('Storno: confirm, fiscal storno, then the cash-out as its own explicit step', async ({
  page,
  backend,
}) => {
  backend.scenario.permissions = [...BASE, 'pos.payments.refund'];
  const panel = await openPanel(page);
  await expect(panel.getByRole('button', { name: 'Kopija', exact: true })).toHaveCount(0);

  await panel.getByRole('button', { name: 'Storno', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Storno računa' });
  await expect(dialog).toContainText('Storniraćete fiskalni račun br. ABCD1234-ABCD1234-42');
  await dialog.getByRole('button', { name: 'Storniraj', exact: true }).click();

  await expect(dialog.getByRole('status').first()).toContainText('Storno račun izdat.');
  // The fiscal storno moved no money by itself.
  expect(
    backend.matching('POST', `/payments/cash-sessions/${CASH_SESSION_ID}/movements`)
  ).toHaveLength(0);
  const [refund] = backend.matching(
    'POST',
    '/fiscal/invoices/ffffffff-ffff-4fff-8fff-ffffffffff01/refund'
  );
  expect(refund.body).toEqual({ employeeId: EMPLOYEE_ID });
  // The gateway refuses a storno without the cloud-signed assertion, as for voids.
  expect(refund.headers['x-employee-assertion']).toBeTruthy();

  await dialog.getByRole('button', { name: 'Isplati gotovinu iz kase' }).click();
  await expect(dialog).toContainText('Povraćaj novca evidentiran.');
  const [movement] = backend.matching(
    'POST',
    `/payments/cash-sessions/${CASH_SESSION_ID}/movements`
  );
  expect(jsonBody(movement)).toMatchObject({
    type: 'refund',
    amountMinor: 12000,
    idempotencyKey: 'fiscal-refund-cashout:ffffffff-ffff-4fff-8fff-ffffffffff02',
  });

  // After closing, the list re-reads the gateway: the stornoed receipt offers no second storno.
  await dialog.getByRole('button', { name: 'Zatvori', exact: true }).click();
  await expect(panel).toContainText('Račun je već storniran.');
  await expect(panel).toContainText('storniran');
  await expect(panel.getByRole('button', { name: 'Storno', exact: true })).toHaveCount(0);
});

for (const tender of ['card', 'mixed'] as const) {
  test(`Storno of a ${tender} sale offers no cash payout and says the refund is done outside the till`, async ({
    page,
    backend,
  }) => {
    backend.scenario.permissions = [...BASE, 'pos.payments.refund'];
    backend.scenario.tender = tender;
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: 'Storno', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Storno računa' });
    await dialog.getByRole('button', { name: 'Storniraj', exact: true }).click();

    await expect(dialog.getByRole('status').first()).toContainText('Storno račun izdat.');
    await expect(dialog).toContainText('van kase');
    await expect(dialog).toContainText('U kasi ništa nije evidentirano.');
    await expect(dialog.getByRole('button', { name: 'Isplati gotovinu iz kase' })).toHaveCount(0);
    expect(
      backend.matching('POST', `/payments/cash-sessions/${CASH_SESSION_ID}/movements`)
    ).toHaveLength(0);
  });
}

test('Storno of a sale with an unknown tender pays out of the drawer only after an explicit confirmation', async ({
  page,
  backend,
}) => {
  backend.scenario.permissions = [...BASE, 'pos.payments.refund'];
  backend.scenario.tender = 'unknown';
  const panel = await openPanel(page);
  await panel.getByRole('button', { name: 'Storno', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Storno računa' });
  await dialog.getByRole('button', { name: 'Storniraj', exact: true }).click();

  await expect(dialog).toContainText('Ne znamo kako je račun plaćen');
  await expect(dialog.getByRole('button', { name: 'Isplati gotovinu iz kase' })).toHaveCount(0);
  await dialog.getByRole('button', { name: /Plaćeno gotovinom/ }).click();
  expect(
    backend.matching('POST', `/payments/cash-sessions/${CASH_SESSION_ID}/movements`)
  ).toHaveLength(0);
  await dialog.getByRole('button', { name: 'Potvrdi isplatu', exact: true }).click();
  await expect(dialog).toContainText('Povraćaj novca evidentiran.');
});

test('Storno with the gateway unreachable says unknown, never done', async ({ page, backend }) => {
  backend.scenario.permissions = [...BASE, 'pos.payments.refund'];
  backend.scenario.tillFlow = 'gateway-unreachable';
  const panel = await openPanel(page);
  await panel.getByRole('button', { name: 'Storno', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Storno računa' });
  await dialog.getByRole('button', { name: 'Storniraj', exact: true }).click();

  await expect(dialog.getByRole('alert')).toContainText('Ne znamo da li je storno izdat');
  await expect(dialog).not.toContainText('Storno račun izdat.');
  await expect(dialog.getByRole('button', { name: 'Isplati gotovinu iz kase' })).toHaveCount(0);
});

test('Storno that the gateway only registered is pending, with no cash-out and no second storno', async ({
  page,
  backend,
}) => {
  backend.scenario.permissions = [...BASE, 'pos.payments.refund'];
  backend.scenario.tillFlow = 'failed_retryable';
  const panel = await openPanel(page);
  await panel.getByRole('button', { name: 'Storno', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Storno računa' });
  await dialog.getByRole('button', { name: 'Storniraj', exact: true }).click();

  await expect(dialog.getByRole('alert')).toContainText('Ne storniraj ponovo.');
  await expect(dialog.getByRole('button', { name: 'Storniraj', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Isplati gotovinu iz kase' })).toHaveCount(0);
});

test('Kopija: confirm, issue once, success', async ({ page, backend }) => {
  backend.scenario.permissions = [...BASE, 'pos.fiscal.copy'];
  const panel = await openPanel(page);
  await expect(panel.getByRole('button', { name: 'Storno', exact: true })).toHaveCount(0);

  await panel.getByRole('button', { name: 'Kopija', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Kopija računa' });
  await expect(dialog).toContainText('Izdaćete KOPIJU računa br. ABCD1234-ABCD1234-42');
  await dialog.getByRole('button', { name: 'Izdaj kopiju', exact: true }).dblclick();

  await expect(dialog.getByRole('status').first()).toContainText('Kopija izdata.');
  expect(
    backend.matching('POST', '/fiscal/invoices/ffffffff-ffff-4fff-8fff-ffffffffff01/copy')
  ).toHaveLength(1);
});

test('Avans: issue under its own advance key, listed afterwards, never a real order id', async ({
  page,
  backend,
}) => {
  backend.scenario.permissions = [...BASE, 'pos.fiscal.advance'];
  const panel = await openPanel(page);

  await panel.getByRole('button', { name: 'Novi avans', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Novi avans' });
  await dialog.getByRole('textbox').fill('5000');
  await dialog.getByRole('button', { name: 'Dalje', exact: true }).click();
  await expect(dialog).toContainText('Ovo nije konačan račun.');
  await dialog.getByRole('button', { name: 'Izdaj avans', exact: true }).click();
  await expect(dialog.getByRole('status').first()).toContainText('Avansni račun izdat.');

  const advance = backend
    .matching('POST', '/fiscal/invoices')
    .map((r) => jsonBody(r))
    .find((b) => b.invoiceType === 'Advance');
  expect(advance).toMatchObject({
    transactionType: 'Sale',
    totalAmountMinor: 500000,
    payments: [{ amountMinor: 500000, paymentType: 'Cash' }],
  });
  expect(String(advance?.orderId)).toMatch(/^[0-9a-f-]{36}$/); // fresh uuid, never the bill's order id

  await dialog.getByRole('button', { name: 'Zatvori', exact: true }).click();
  // The advance list is the recent-documents read re-fetched on close, not page-load state.
  await expect(panel.getByRole('heading', { name: 'Avansi' })).toBeVisible();
  await expect(panel).toContainText('Avans — ABCD1234-ABCD1234-42');
});

test.describe('Storno supervisor approval (threshold 0: every storno)', () => {
  async function openDialog(page: import('@playwright/test').Page) {
    const panel = await openPanel(page);
    await panel.getByRole('button', { name: 'Storno', exact: true }).click();
    return page.getByRole('dialog', { name: 'Storno računa' });
  }

  test('a supervisor PIN is checked in the cloud, the approval travels to the gateway, and the PIN does not', async ({
    page,
    backend,
  }) => {
    backend.scenario.permissions = [...BASE, 'pos.payments.refund'];
    backend.scenario.stornoApprovalThresholdMinor = 0;
    const dialog = await openDialog(page);
    await expect(dialog).toContainText('Unesite PIN supervizora');
    await expect(dialog.getByRole('button', { name: 'Storniraj', exact: true })).toBeDisabled();

    await dialog.getByLabel('PIN supervizora').fill('4821');
    await dialog.getByRole('button', { name: 'Storniraj', exact: true }).click();
    await expect(dialog.getByRole('status').first()).toContainText('Storno račun izdat.');

    const [check] = backend.matching('POST', '/auth/approval-assertion');
    expect(jsonBody(check)).toEqual({
      pin: '4821',
      documentId: 'ffffffff-ffff-4fff-8fff-ffffffffff01',
    });
    const [refund] = backend.matching(
      'POST',
      '/fiscal/invoices/ffffffff-ffff-4fff-8fff-ffffffffff01/refund'
    );
    expect(refund.headers['x-approval-assertion']).toBe(
      'e2e-approval.ffffffff-ffff-4fff-8fff-ffffffffff01'
    );
    // The PIN never reaches the gateway.
    expect(JSON.stringify(refund)).not.toContain('4821');
  });

  test('a wrong PIN is refused, nothing reaches the gateway, and the cashier can try again', async ({
    page,
    backend,
  }) => {
    backend.scenario.permissions = [...BASE, 'pos.payments.refund'];
    backend.scenario.stornoApprovalThresholdMinor = 0;
    const dialog = await openDialog(page);
    await dialog.getByLabel('PIN supervizora').fill('1111');
    await dialog.getByRole('button', { name: 'Storniraj', exact: true }).click();
    await expect(dialog).toContainText('PIN nije prihvaćen ili ta osoba ne može da odobri storno.');
    expect(
      backend.matching('POST', '/fiscal/invoices/ffffffff-ffff-4fff-8fff-ffffffffff01/refund')
    ).toHaveLength(0);

    await dialog.getByLabel('PIN supervizora').fill('4821');
    await dialog.getByRole('button', { name: 'Storniraj', exact: true }).click();
    await expect(dialog.getByRole('status').first()).toContainText('Storno račun izdat.');
  });

  test('with the cloud unreachable the storno is refused with an honest message', async ({
    page,
    backend,
  }) => {
    backend.scenario.permissions = [...BASE, 'pos.payments.refund'];
    backend.scenario.stornoApprovalThresholdMinor = 0;
    backend.scenario.approval = 'cloud-unreachable';
    const dialog = await openDialog(page);
    await dialog.getByLabel('PIN supervizora').fill('4821');
    await dialog.getByRole('button', { name: 'Storniraj', exact: true }).click();
    await expect(dialog).toContainText('Odobrenje supervizora nije moguće bez veze sa oblakom.');
    await expect(dialog).not.toContainText('Storno račun izdat.');
    expect(
      backend.matching('POST', '/fiscal/invoices/ffffffff-ffff-4fff-8fff-ffffffffff01/refund')
    ).toHaveLength(0);
  });

  test('a total at or under the threshold needs no supervisor', async ({ page, backend }) => {
    backend.scenario.permissions = [...BASE, 'pos.payments.refund'];
    backend.scenario.stornoApprovalThresholdMinor = 12000;
    const dialog = await openDialog(page);
    await expect(dialog.getByLabel('PIN supervizora')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Storniraj', exact: true }).click();
    await expect(dialog.getByRole('status').first()).toContainText('Storno račun izdat.');
    expect(backend.matching('POST', '/auth/approval-assertion')).toHaveLength(0);
  });
});
