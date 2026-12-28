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
import { addProduct, pos, tapDigits } from '../support/pos';

const BLOCKED_PORT = Number(process.env.BLOCKED_E2E_GATEWAY_PORT ?? 3180);
const CONTROL = `http://127.0.0.1:${BLOCKED_PORT + 1}`;
/** The bill the harness opened on table 1 before the lock: one Espreso, 120,00 din. */
const OPEN_ORDER_ID = '99999999-9999-4999-8999-999999990001';
const LOCATION_ID = '22222222-2222-4222-8222-222222222222';
const PRODUCT_ID = '55555555-5555-4555-8555-555555555501';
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
      data: {
        productId: PRODUCT_ID,
        productName: 'Šljivovica',
        quantity: 1,
        unitPriceMinor: 24000,
      },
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

/** A second open bill on table 1, made through the harness (the first is paid by the tests above). */
async function openAnotherBill(request: APIRequestContext): Promise<string> {
  const id = crypto.randomUUID();
  const res = await request.post(`${CONTROL}/__ctl/bill?id=${id}`);
  expect(res.ok()).toBe(true);
  return id;
}

/** View, pay in cash and close the bill on table 1, then ask the real gateway whether it closed. */
async function settleBill(page: Page, orderId: string): Promise<void> {
  await page.getByRole('button', { name: /^Sto 1, .*Zauzet$/ }).click();
  await expect(pos.ordersHeading(page)).toBeVisible();
  await expect(pos.cart(page)).toContainText(/Ukupno\s*120,00 din\./);
  await pos.goToPayment(page).click();
  await expect(pos.paymentHeading(page)).toBeVisible();
  await tapDigits(page, '120');
  await pos.payCash(page).click();
  await expect(pos.fiscalBanner(page)).toContainText('Fiskalni račun izdat.');
  const summary = await page.request.get(`/orders/${orderId}/payments`, { headers: AUTH_HEADERS });
  expect(summary.status()).toBe(200);
  expect(await summary.json()).toMatchObject({ closed: true, paidMinor: 12000 });
}

// Grace and a plain expiry are not a block. Grace: keep working and say so. Plain expiry: settle
// what is already open, start nothing new, and say that the licence has to be renewed.
test.describe('Kasa u grejsu i posle isteka licence, pravi gateway', () => {
  test.beforeEach(async ({ page }) => {
    await pairTill(page);
  });

  test.afterAll(async ({ request }) => {
    await setLicence(request, 'open');
  });

  test('grejs: sve radi, uz vidljivo upozorenje sa datumom', async ({ page, request }) => {
    await setLicence(request, 'grace');
    await loginWithPin(page);
    await expect(pos.tablesHeading(page)).toBeVisible();

    const notice = page.getByTestId('licence-grace-notice');
    await expect(notice).toContainText('Licenca je istekla, ali kasa radi do 5. 1. 2099.');
    await expect(notice).toContainText('Obratite se menadžeru da je obnovi.');
    // Nothing is locked: no lock banner, and the gateway takes a new bill and a new item.
    await expect(page.getByTestId('licence-lock-banner')).toHaveCount(0);
    const orderId = crypto.randomUUID();
    const created = await request.post('/orders', {
      headers: AUTH_HEADERS,
      data: { id: orderId, tenantId: TENANT_ID, locationId: LOCATION_ID },
    });
    expect(created.status()).toBeLessThan(300);
    const item = await request.post(`/orders/${orderId}/items`, {
      headers: AUTH_HEADERS,
      data: { productId: PRODUCT_ID, productName: 'Sok', quantity: 1, unitPriceMinor: 15000 },
    });
    expect(item.status()).toBeLessThan(300);
  });

  test('licenca na snazi: nema upozorenja o isteku', async ({ page, request }) => {
    await setLicence(request, 'open');
    // The notice reads the status once on mount: wait for that very answer before claiming silence
    // (registered before the login so the read cannot slip past).
    const statusRead = page.waitForResponse(
      (r) => r.request().method() === 'GET' && new URL(r.url()).pathname.endsWith('/licence/status')
    );
    await loginWithPin(page);
    await expect(pos.tablesHeading(page)).toBeVisible();
    expect((await statusRead).status()).toBe(200);
    // Two frames after the answer, React has rendered whatever the notice was going to show.
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
    );
    await expect(page.getByTestId('licence-grace-notice')).toHaveCount(0);
  });

  test('istekla licenca: novi račun se odbija jasnom porukom, otvoren se naplaćuje', async ({
    page,
    request,
  }) => {
    // The bill is opened first: only a bill that existed before the lock may still be fiscalised.
    const orderId = await openAnotherBill(request);
    await setLicence(request, 'expired');
    await loginWithPin(page);
    await expect(pos.tablesHeading(page)).toBeVisible();

    // Reads stay open, so the menu loads; the first item is what starts a new bill, and is refused.
    await page.getByRole('button', { name: /^Sto 2, .*Slobodan$/ }).click();
    await addProduct(page, 'Espreso');
    const banner = page.getByTestId('licence-lock-banner');
    await expect(banner).toContainText('Licenca je istekla. Obratite se menadžeru da je obnovi.');
    await expect(banner).toContainText('novi račun i dodavanje artikala nisu dostupni');
    await expect(banner).not.toContainText(/423|402|ENTITLEMENT|Locked/);

    // Said once: the quantity dialog closes and the bill shows no copy of the banner's message.
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(
      page.getByText('Licenca je istekla. Obratite se menadžeru da je obnovi.')
    ).toHaveCount(1);
    await page.getByRole('button', { name: 'Nazad na izbor stola' }).click();
    await settleBill(page, orderId);
  });

  for (const mode of ['cancelled', 'revoked'] as const) {
    test(`licenca ${mode}: otvoren račun se i dalje naplaćuje i zatvara`, async ({
      page,
      request,
    }) => {
      const orderId = await openAnotherBill(request);
      await setLicence(request, mode);
      await loginWithPin(page);
      await expect(pos.tablesHeading(page)).toBeVisible();
      await settleBill(page, orderId);
    });
  }

  test('istekla licenca: gateway odbija novu stavku i novi račun sa 423', async ({ request }) => {
    await setLicence(request, 'expired');
    const orderId = await openAnotherBill(request);
    const item = await request.post(`/orders/${orderId}/items`, {
      headers: AUTH_HEADERS,
      data: {
        productId: PRODUCT_ID,
        productName: 'Šljivovica',
        quantity: 1,
        unitPriceMinor: 24000,
      },
    });
    expect(item.status()).toBe(423);
    expect(await item.json()).toMatchObject({ error: 'Locked', reasonCode: 'ENTITLEMENT_EXPIRED' });
    const created = await request.post('/orders', {
      headers: AUTH_HEADERS,
      data: { id: crypto.randomUUID(), tenantId: TENANT_ID, locationId: LOCATION_ID },
    });
    expect(created.status()).toBe(423);
  });
});

// The pre-bill ("Predračun") is the one print that needs no paid bill, so the lock has its own
// rules for it: allowed for a bill that is still open, in every licence state, but only in the shape
// the till sends, only for an open bill, and only a few times a minute.
test.describe('Predračun pod svakom licencom, pravi gateway', () => {
  test.beforeEach(async ({ page }) => {
    await pairTill(page);
  });

  test.afterAll(async ({ request }) => {
    await setLicence(request, 'open');
  });

  for (const mode of ['open', 'grace', 'expired', 'suspended', 'cancelled', 'revoked'] as const) {
    test(`licenca ${mode}: predračun otvorenog računa se štampa`, async ({ page, request }) => {
      await openAnotherBill(request);
      await setLicence(request, mode);
      const before = ((await (await request.get(`${CONTROL}/__ctl/prebills`)).json()) as string[])
        .length;
      await loginWithPin(page);
      await expect(pos.tablesHeading(page)).toBeVisible();
      await page.getByRole('button', { name: /^Sto 1, .*Zauzet$/ }).click();
      await expect(pos.ordersHeading(page)).toBeVisible();

      await page.getByRole('button', { name: /^Predračun/ }).click();
      await expect(page.getByText('Predračun je poslat na štampač.')).toBeVisible();
      await expect(page.getByText(/Predračun nije odštampan/)).toHaveCount(0);

      // The gateway took it as one more pre-bill job (the id is the bill's, then the suffix).
      const jobs = (await (await request.get(`${CONTROL}/__ctl/prebills`)).json()) as string[];
      expect(jobs).toHaveLength(before + 1);
      expect(jobs.at(-1)).toMatch(/^[0-9a-f-]{36}:pb:[0-9a-z]+$/);
    });
  }

  test('pod blokadom: samo otvoren račun, samo oblik koji kasa šalje, pet u minuti', async ({
    request,
  }) => {
    const open = await openAnotherBill(request);
    await setLicence(request, 'suspended');
    const send = (documentType: string, documentId: string, payload = 'AA==') =>
      request.post('/print/jobs', {
        headers: AUTH_HEADERS,
        data: {
          tenantId: TENANT_ID,
          locationId: LOCATION_ID,
          documentType,
          documentId,
          printerId: '88888888-8888-4888-8888-888888888801',
          payload,
        },
      });

    // Not the till's shape, not an open bill, a receipt label on an open bill, a huge payload.
    expect((await send('prebill', open)).status()).toBe(423);
    expect((await send('prebill', `${open}:pb:`)).status()).toBe(423);
    expect((await send('prebill', `${crypto.randomUUID()}:pb:abc`)).status()).toBe(423);
    expect((await send('receipt', open)).status()).toBe(423);
    expect((await send('prebill', `${open}:pb:abc`, 'A'.repeat(16 * 1024 + 1))).status()).toBe(423);

    // Five in a minute, then its own answer (not the lock's), so the till can say what is going on.
    for (let i = 0; i < 5; i++) {
      expect((await send('prebill', `${open}:pb:t${i}`)).status()).toBeLessThan(300);
    }
    const sixth = await send('prebill', `${open}:pb:t9`);
    expect(sixth.status()).toBe(429);
    expect(await sixth.json()).toMatchObject({ error: 'TooManyPreBills' });
  });
});
