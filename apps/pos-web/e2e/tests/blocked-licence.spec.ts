/**
 * The till under a BLOCKED licence (suspended, cancelled, revoked), against a REAL site gateway.
 *
 * Nothing here is faked in the browser: the harness (apps/site-gateway/src/test-support/
 * blocked-till-harness.ts) runs the gateway's own device auth, hard lock, order, fiscal and cloud
 * proxy routes and serves this very pos-web build under /kasa/. Only the cloud behind the proxy is
 * a stub, and the licence verdict is flipped through its control endpoint (the real one needs a
 * signed licence from Centralni admin).
 *
 * What the owner decided (memory: licence lock decisions): a suspended or cancelled register may
 * still finish a bill that is already open (view, pay, close), but nothing new may start: no new
 * order, no new item, no menu. The refusal has to say so in words the cashier understands.
 */
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { DEVICE_CREDENTIAL, DEVICE_ID, EMPLOYEE_PIN, TENANT_ID } from '../fixtures/seed';
import { pos, tapDigits } from '../support/pos';

const BLOCKED_PORT = Number(process.env.BLOCKED_E2E_GATEWAY_PORT ?? 3180);
const CONTROL = `http://127.0.0.1:${BLOCKED_PORT + 1}`;
/** The bill the harness opened on table 1 before the lock: one Espreso, 120,00 din. */
const OPEN_ORDER_ID = '99999999-9999-4999-8999-999999990001';
const AUTH_HEADERS = { 'x-device-id': DEVICE_ID, 'x-device-credential': DEVICE_CREDENTIAL };

async function setLicence(request: APIRequestContext, mode: string): Promise<void> {
  const res = await request.post(`${CONTROL}/__ctl/lock?mode=${mode}`);
  expect(res.ok()).toBe(true);
}

/** Pairs the browser with the harness gateway exactly as an installed till would be. */
async function pairTill(page: Page): Promise<void> {
  await page.addInitScript(
    ([id, credential, tenant]) => {
      if (sessionStorage.getItem('e2e_paired')) return;
      sessionStorage.setItem('e2e_paired', '1');
      localStorage.setItem('pos_gateway_device_id', id);
      localStorage.setItem('pos_gateway_device_credential', credential);
      localStorage.setItem('pos_gateway_device_tenant_id', tenant);
    },
    [DEVICE_ID, DEVICE_CREDENTIAL, TENANT_ID]
  );
}

/** The gateway build asks for the PIN only: the terminal itself says which restaurant it is. */
async function loginWithPin(page: Page): Promise<void> {
  await page.goto('/kasa/login');
  await tapDigits(page, EMPLOYEE_PIN);
  await page.getByRole('button', { name: 'Prijava' }).click();
}

test.describe.configure({ mode: 'serial' });

test.describe('Kasa pod blokiranom licencom, pravi gateway', () => {
  test.beforeEach(async ({ page, request }) => {
    await setLicence(request, 'suspended');
    await pairTill(page);
  });

  test.afterAll(async ({ request }) => {
    await setLicence(request, 'open');
  });

  test('otvoren račun se vidi, naplaćuje i zatvara', async ({ page }) => {
    await loginWithPin(page);

    // The floor plan is readable: the table with the open bill shows as occupied.
    await expect(pos.tablesHeading(page)).toBeVisible();
    await page.getByRole('button', { name: /^Sto 1, .*Zauzet$/ }).click();

    // The bill itself is loaded from the gateway (read allowed), and the licence is said out loud.
    await expect(pos.ordersHeading(page)).toBeVisible();
    await expect(pos.cart(page)).toContainText(/Ukupno\s*120,00 din\./);
    await expect(page.getByText(/Licenca je blokirana/).first()).toBeVisible();

    await pos.goToPayment(page).click();
    await expect(pos.paymentHeading(page)).toBeVisible();

    await tapDigits(page, '120');
    await pos.payCash(page).click();

    // The fiscal receipt of a bill opened before the lock is still issued (the gateway checks
    // that the bill was paid and created before the lock began).
    await expect(pos.fiscalBanner(page)).toContainText('Fiskalni račun izdat.');

    // The payment is accepted by the real gateway while it is locked: the bill is closed.
    const summary = await page.request.get(`/orders/${OPEN_ORDER_ID}/payments`, {
      headers: AUTH_HEADERS,
    });
    expect(summary.status()).toBe(200);
    expect(await summary.json()).toMatchObject({ closed: true, paidMinor: 12000 });
  });

  test('nova narudžba se odbija razumljivom porukom', async ({ page }) => {
    await loginWithPin(page);
    await expect(pos.tablesHeading(page)).toBeVisible();

    await page.getByRole('button', { name: /^Sto 2, .*Slobodan$/ }).click();

    // No bill was created: the cashier is told what is going on and what is still possible.
    await expect(
      page.getByText(/Licenca je blokirana: pretplata je suspendovana/).first()
    ).toBeVisible();
    await expect(
      page.getByText(/novi račun i dodavanje artikala nisu dostupni/).first()
    ).toBeVisible();
  });

  // The same refusal names the real cause: the cashier must not read "expired" for a cancellation.
  for (const [mode, reason] of [
    ['cancelled', 'pretplata je otkazana'],
    ['revoked', 'ova kasa je opozvana'],
  ] as const) {
    test(`nova narudžba, licenca ${mode}: poruka kaže pravi razlog`, async ({ page, request }) => {
      await setLicence(request, mode);
      await loginWithPin(page);
      await expect(pos.tablesHeading(page)).toBeVisible();
      await page.getByRole('button', { name: /^Sto 2, .*Slobodan$/ }).click();
      await expect(
        page.getByText(new RegExp(`Licenca je blokirana: ${reason}`)).first()
      ).toBeVisible();
    });
  }

  test('nova stavka i novi račun na gateway-u dobijaju 423 sa razlogom', async ({ request }) => {
    const item = await request.post(`/orders/${OPEN_ORDER_ID}/items`, {
      headers: AUTH_HEADERS,
      data: { productName: 'Šljivovica', quantity: 1, unitPriceMinor: 24000 },
    });
    expect(item.status()).toBe(423);
    expect(await item.json()).toMatchObject({
      error: 'Locked',
      reasonCode: 'ENTITLEMENT_SUSPENDED',
    });

    const created = await request.post('/orders', {
      headers: AUTH_HEADERS,
      data: {
        id: '99999999-9999-4999-8999-999999990077',
        tenantId: TENANT_ID,
        locationId: '22222222-2222-4222-8222-222222222222',
      },
    });
    expect(created.status()).toBe(423);

    // The menu is not readable either (no new items without a menu).
    const menu = await request.get('/api/backend/catalog/products', { headers: AUTH_HEADERS });
    expect(menu.status()).toBe(423);
  });
});
