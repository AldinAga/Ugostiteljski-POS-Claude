/**
 * Voids need a permission the till hides when it is missing, and the gateway enforces regardless.
 *
 * The gateway refuses item and payment voids without a cloud-signed X-Employee-Assertion naming
 * the logged-in employee, and checks the permission inside it: orders.add_item for a line not yet
 * sent, orders.cancel_sent_item for a sent one. The till only hides what the gateway would refuse
 * (src/utils/itemVoidPermission.ts); the fixture's gateway applies the same rule, so the hidden
 * control and the enforced 403 are both observable here.
 */
import { test, expect } from '../fixtures/backend';
import { PRODUCT_ESPRESSO } from '../fixtures/seed';
import { addProduct, loginAndOpenTable, pos } from '../support/pos';

test('a cashier without orders.add_item gets no "Ukloni" on a pending line', async ({
  page,
  backend,
}) => {
  backend.scenario.permissions = ['orders.create', 'orders.read'];
  await page.goto('/login');
  await loginAndOpenTable(page);
  await addProduct(page, PRODUCT_ESPRESSO.name);
  await expect(pos.cart(page)).toContainText(`1× ${PRODUCT_ESPRESSO.name}`);

  await expect(pos.cart(page).getByRole('button', { name: 'Ukloni' })).toHaveCount(0);
});

test('a sent line can be removed only with orders.cancel_sent_item', async ({ page, backend }) => {
  backend.scenario.permissions = ['orders.create', 'orders.read', 'orders.add_item'];
  await page.goto('/login');
  await loginAndOpenTable(page);
  await addProduct(page, PRODUCT_ESPRESSO.name);
  await pos.sendToKitchen(page).click();
  await expect(pos.cart(page)).toContainText('Poslato');

  await expect(pos.cart(page).getByRole('button', { name: 'Ukloni' })).toHaveCount(0);
});

test('the gateway refuses a void that carries no employee assertion', async ({ page, backend }) => {
  await page.goto('/login');
  await loginAndOpenTable(page);
  await addProduct(page, PRODUCT_ESPRESSO.name);
  await expect(pos.cart(page)).toContainText(`1× ${PRODUCT_ESPRESSO.name}`);

  // Simulates the assertion fetch having failed: the till then sends no header and the gateway
  // answers 403, which the cart must surface instead of dropping the line.
  await page.route('**/orders/*/items/*/void', async (route) => {
    const headers = { ...route.request().headers() };
    delete headers['x-employee-assertion'];
    await route.fallback({ headers });
  });
  await pos.cart(page).getByRole('button', { name: 'Ukloni' }).click();

  await expect(pos.cart(page)).toContainText(`1× ${PRODUCT_ESPRESSO.name}`);
  await expect(pos.errorAlert(page).first()).toBeVisible();
  expect(backend.countOf('POST', '/auth/gateway-assertion')).toBeGreaterThan(0);
});
