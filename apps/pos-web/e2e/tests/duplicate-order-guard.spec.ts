/**
 * cart.ts's duplicate-order guard (`inFlightOrderCreation`).
 *
 * WHY THIS MATTERS: without the guard, two concurrent `ensureOrder()` callers both observe
 * `orderId === null` before the first POST /orders resolves, each mints its own
 * client-generated `id`, and the gateway's id-based idempotency therefore does NOT dedupe
 * them — one table ends up with TWO open orders and a split bill.
 *
 * HOW IT IS DRIVEN — two angles, because they prove different things:
 *   1. `double-tapping "Dodaj" ...` — the cashier-facing path. QuantityModal's
 *      `disabled={isSubmitting}` does NOT win the race against a fast double-tap (it needs a
 *      React state round-trip), so the modal also holds a synchronous `confirming` ref latch
 *      that swallows the second tap: one order AND one line. cart.ts's guard remains the
 *      backstop for any other concurrent `ensureOrder()` caller — see angle 2.
 *   2. `two concurrent ensureOrder callers ...` — reaches into the REAL cart store module
 *      already loaded in the page (Vite serves `/src/stores/cart.ts` as an ES module, so a
 *      dynamic import of the same URL returns the same live instance the app is using) and
 *      races two genuine callers against a deliberately slow POST /orders. This is the real
 *      cart.ts, the real axios gateway client and the real browser event loop — only the
 *      HTTP response is synthesized.
 */
import { test, expect, jsonBody } from '../fixtures/backend';
import { EMPLOYEE_ID, PRODUCT_ESPRESSO } from '../fixtures/seed';
import { addProduct, loginAndOpenTable, pos } from '../support/pos';

/**
 * Vite dev-server URL of the cart store module. Kept as a constant so that if the store
 * ever moves, this test fails on a clear "module not found" instead of quietly falling back
 * to some other behaviour.
 */
const CART_MODULE_URL = '/src/stores/cart.ts';

/** The slice of the real cart store this test drives. */
interface CartModule {
  useCartStore: {
    getState: () => {
      addProduct: (product: unknown, quantity: number, employeeId: string) => Promise<void>;
      orderId: string | null;
      items: unknown[];
      error: string | null;
    };
  };
}

test.beforeEach(async ({ page }) => {
  await page.goto('/login');
  await loginAndOpenTable(page);
  await expect(pos.ordersHeading(page)).toBeVisible();
});

test('double-tapping "Dodaj" still opens exactly ONE order', async ({ page, backend }) => {
  // Hold the order-creation request open so the second tap lands mid-flight.
  backend.scenario.createOrderDelayMs = 750;

  await page.getByRole('button', { name: new RegExp(PRODUCT_ESPRESSO.name) }).click();
  const modal = page.getByRole('dialog');
  const confirm = modal.getByRole('button', { name: /^Dodaj \(/ });

  // Two clicks in a single JavaScript task — closer to a real double-tap than two awaited
  // Playwright clicks, which would wait for actionability in between.
  await confirm.evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });

  // THE GUARD'S CONTRACT: one order, no split bill. This is the assertion that matters.
  await expect(pos.cart(page)).toContainText(`1× ${PRODUCT_ESPRESSO.name}`);
  expect(backend.countOf('POST', '/orders')).toBe(1);

  // ...and exactly ONE line, too: QuantityModal's synchronous `confirming` ref latch swallows
  // the second tap. `disabled={isSubmitting}` alone would not — the React re-render that
  // applies it has not committed by the time the second click is dispatched.
  expect(backend.requests.filter((r) => r.path.endsWith('/items'))).toHaveLength(1);
  await expect(pos.cart(page)).toContainText(/Ukupno\s*120,00 din\./);
});

test('two concurrent ensureOrder callers create exactly ONE order', async ({ page, backend }) => {
  backend.scenario.createOrderDelayMs = 750;

  // Fire both callers in the same task, before either can see the other's orderId.
  const outcome = await page.evaluate(
    async ({ moduleUrl, employeeId, product }) => {
      // Non-literal specifier on purpose: this path is resolved by the Vite DEV SERVER at
      // runtime, not by tsc at build time. Browser ESM caches by URL, so this resolves to
      // the very module instance the running app is already using — the same
      // `inFlightOrderCreation` binding, not a fresh copy.
      const mod = (await import(moduleUrl)) as CartModule;
      const store = mod.useCartStore.getState();
      await Promise.all([
        store.addProduct(product, 1, employeeId),
        store.addProduct(product, 1, employeeId),
      ]);
      const after = mod.useCartStore.getState();
      return { orderId: after.orderId, itemCount: after.items.length, error: after.error };
    },
    { moduleUrl: CART_MODULE_URL, employeeId: EMPLOYEE_ID, product: PRODUCT_ESPRESSO }
  );

  expect(outcome.error).toBeNull();

  // The whole point: two real concurrent callers, ONE order.
  expect(backend.countOf('POST', '/orders')).toBe(1);
  // ...and both callers' items really were added, i.e. the race genuinely happened and the
  // second caller was served by the first's in-flight creation rather than being dropped.
  const orderId = jsonBody(backend.matching('POST', '/orders')[0]).id;
  expect(backend.countOf('POST', `/orders/${orderId}/items`)).toBe(2);
  expect(outcome.orderId).toBe(orderId);
  expect(outcome.itemCount).toBe(2);

  // The rendered cart agrees — both lines, one bill.
  await expect(pos.cart(page)).toContainText(/Ukupno\s*240,00 din\./);
});

test('a failed order creation is retryable — the guard does not latch', async ({
  page,
  backend,
}) => {
  await page.route('**/orders', (route) => route.abort('connectionrefused'), { times: 1 });

  await addProduct(page, PRODUCT_ESPRESSO.name);
  await expect(pos.cart(page).getByRole('alert')).toContainText(
    'Nema veze sa serverom. Proverite internet konekciju.'
  );

  // UI CHANGED, test updated: a failed add used to close the quantity modal and leave only the
  // cart banner ("U redu" to dismiss). OrdersPage now keeps the modal OPEN on failure (it closes
  // only when addProduct succeeds) so the cashier can retry in place, and the modal blocks the
  // cart behind it. The retry is therefore the modal's own "Dodaj" button.
  //
  // The in-flight promise must be cleared on failure, otherwise every later attempt would
  // await a promise that already rejected and the terminal would be wedged until reload.
  const modal = page.getByRole('dialog');
  await expect(modal).toBeVisible();
  await modal.getByRole('button', { name: /^Dodaj \(/ }).click();

  await expect(modal).toBeHidden();
  await expect(pos.cart(page)).toContainText(`1× ${PRODUCT_ESPRESSO.name}`);
  expect(backend.countOf('POST', '/orders')).toBe(1);
});
