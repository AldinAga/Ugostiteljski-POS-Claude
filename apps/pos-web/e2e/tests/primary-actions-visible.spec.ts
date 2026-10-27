/**
 * Primary actions never sit below the fold.
 *
 * On a 1440x900 till the payment screen's "Naplati gotovinom" and the quantity dialog's
 * "Dodaj" (plus the kitchen-note field) used to render below the visible area: reachable only
 * by scrolling, which a cashier mid-rush does not know to do. These checks run each screen at
 * the viewports the POS ships on and assert the controls are fully inside the viewport
 * WITHOUT any scrolling. Screenshots are attached to the report as layout evidence.
 */
import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../fixtures/backend';
import { PRODUCT_ESPRESSO } from '../fixtures/seed';
import { addProduct, loginAndOpenTable, pos } from '../support/pos';

const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 1280, height: 800 },
  { width: 1024, height: 768 },
  { width: 390, height: 844 },
];

async function expectFullyInViewport(page: Page, locator: Locator): Promise<void> {
  const box = await locator.boundingBox();
  const viewport = page.viewportSize();
  expect(box, 'element has a layout box').not.toBeNull();
  expect(viewport).not.toBeNull();
  if (!box || !viewport) return;
  expect(box.y, 'top edge inside the viewport').toBeGreaterThanOrEqual(0);
  expect(box.x, 'left edge inside the viewport').toBeGreaterThanOrEqual(0);
  expect(box.y + box.height, 'bottom edge inside the viewport').toBeLessThanOrEqual(
    viewport.height + 0.5
  );
  expect(box.x + box.width, 'right edge inside the viewport').toBeLessThanOrEqual(
    viewport.width + 0.5
  );
  // A box inside the viewport can still be clipped by its own scroll container or covered by
  // a pinned bar or a fixed corner badge: hit-test its edges, centre and corners. The corners
  // matter: the fixed bottom-right "Developed by" badge covered only the right end of the cash
  // button at 1440x900, which a centre-line check never saw.
  const covered = await locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const xs = [r.left + 4, r.left + r.width / 2, r.right - 4];
    const ys = [r.top + 4, r.bottom - 4];
    return xs.flatMap((x) =>
      ys
        .map((y) => ({ x, y, hit: document.elementFromPoint(x, y) }))
        .filter(({ hit }) => !hit || (hit !== el && !el.contains(hit)))
        .map(
          ({ x, y, hit }) => `${Math.round(x)},${Math.round(y)} → ${hit?.className || hit?.tagName}`
        )
    );
  });
  expect(covered, 'not clipped or covered').toEqual([]);
}

for (const viewport of VIEWPORTS) {
  const size = `${viewport.width}x${viewport.height}`;

  test.describe(`at ${size}`, () => {
    test.use({ viewport });

    test('the quantity dialog shows "Dodaj" and the note field without scrolling', async ({
      page,
    }, testInfo) => {
      await page.goto('/login');
      await loginAndOpenTable(page);
      await expect(pos.ordersHeading(page)).toBeVisible();

      await page.getByRole('button', { name: new RegExp(PRODUCT_ESPRESSO.name) }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();

      await expectFullyInViewport(page, dialog.getByRole('button', { name: /^Dodaj \(/ }));
      await expectFullyInViewport(
        page,
        // The note's label follows the product's station ("Napomena za kuhinju" / "za šank" /
        // plain "Napomena"); this test is about layout, not which one.
        dialog.getByRole('textbox', { name: /^Napomena/ })
      );
      await testInfo.attach(`quantity-dialog-${size}`, {
        body: await page.screenshot(),
        contentType: 'image/png',
      });
    });

    test('the payment screen shows "Naplati gotovinom" without scrolling', async ({
      page,
    }, testInfo) => {
      await page.goto('/login');
      await loginAndOpenTable(page);
      await expect(pos.ordersHeading(page)).toBeVisible();
      await addProduct(page, PRODUCT_ESPRESSO.name);
      await expect(pos.cart(page)).toContainText(/Ukupno\s*120,00 din\./);

      const ledgerLoad = page.waitForResponse(
        (r) => r.request().method() === 'GET' && /\/orders\/[^/]+\/payments$/.test(r.url())
      );
      // At 390 wide the cart sits below the catalog; the button is still reachable by role.
      await pos.goToPayment(page).click();
      await expect(pos.paymentHeading(page)).toBeVisible();
      await ledgerLoad;
      await expect(pos.payCash(page)).toBeVisible();

      await expectFullyInViewport(page, pos.payCash(page));
      await testInfo.attach(`payment-${size}`, {
        body: await page.screenshot(),
        contentType: 'image/png',
      });
    });
  });
}
