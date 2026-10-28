/**
 * Terminal <-> Site Gateway pairing — the screen in front of the front door, on the legacy
 * cloud-served build. Typed codes are retired and this build cannot ask its gateway to be
 * approved (that is a same-origin call), so unpaired it only points the till at the gateway;
 * pairing itself is covered on the gateway build (pairing-code.spec.ts).
 *
 * Assertions are against the REAL PairingPage (src/routes/PairingPage.tsx), the REAL pairing
 * store, the REAL gatewayClient interceptors and REAL localStorage. Only the gateway's HTTP
 * responses are faked — see the header of e2e/fixtures/backend.ts, and note that the fixture
 * enforces the same default-deny device-auth rule the real gateway does, so a missing header
 * here produces a real 401 rather than a silently accepted request.
 */
import { test, expect } from '../fixtures/backend';
import { DEVICE_CREDENTIAL, DEVICE_ID, TENANT_ID } from '../fixtures/seed';
import { addProduct, loginAndOpenTable, pos, tapDigits } from '../support/pos';

test.describe('Unpaired terminal', () => {
  test.beforeEach(async ({ backend }) => {
    await backend.unpairTerminal();
  });

  test('blocks the whole app: even /login redirects to the pairing screen', async ({ page }) => {
    await page.goto('/login');

    await expect(page).toHaveURL(/\/pairing$/);
    await expect(pos.pairingHeading(page)).toBeVisible();
    await expect(page.getByText('adresu sa nalepnice gateway-a')).toBeVisible();
  });

  test('bounces /orders and /payment to pairing too', async ({ page }) => {
    await page.goto('/orders');
    await expect(page).toHaveURL(/\/pairing$/);

    await page.goto('/payment');
    await expect(page).toHaveURL(/\/pairing$/);
  });

  test('offers no code keypad and calls nothing on the gateway', async ({ page, backend }) => {
    await page.goto('/pairing');

    await expect(pos.pairingHeading(page)).toBeVisible();
    await expect(page.getByRole('button', { name: '1', exact: true })).toHaveCount(0);
    expect(backend.requests.filter((r) => r.path.startsWith('/api/pairing'))).toHaveLength(0);
  });
});

test.describe('Paired terminal', () => {
  test('sends X-Device-ID and X-Device-Credential on every gateway call', async ({
    page,
    backend,
  }) => {
    await page.goto('/login');
    await loginAndOpenTable(page);
    await addProduct(page, 'Espreso');
    await expect(pos.cart(page)).toContainText('Espreso');

    const gatewayCalls = backend.requests.filter(
      (r) => r.url.includes('4020') && r.method !== 'OPTIONS'
    );
    expect(gatewayCalls.length).toBeGreaterThan(0);
    for (const call of gatewayCalls) {
      expect(call.headers['x-device-id'], `${call.method} ${call.path}`).toBe(DEVICE_ID);
      expect(call.headers['x-device-credential'], `${call.method} ${call.path}`).toBe(
        DEVICE_CREDENTIAL
      );
    }
  });

  test('does not leak the device credential to cloud-api', async ({ page, backend }) => {
    await page.goto('/login');
    await loginAndOpenTable(page);
    await expect(pos.ordersHeading(page)).toBeVisible();

    const cloudCalls = backend.requests.filter((r) => r.url.includes('/api/backend'));
    expect(cloudCalls.length).toBeGreaterThan(0);
    for (const call of cloudCalls) {
      expect(call.headers['x-device-credential']).toBeUndefined();
    }
  });

  test('skips the pairing screen and goes straight to login', async ({ page }) => {
    await page.goto('/');

    await expect(page).toHaveURL(/\/login$/);
    await expect(pos.loginHeading(page)).toBeVisible();
  });

  test('a bookmarked /pairing on an already-paired till redirects out', async ({
    page,
    backend,
  }) => {
    await page.goto('/pairing');

    await expect(page).toHaveURL(/\/login$/);
    expect(backend.requests.filter((r) => r.path.startsWith('/api/pairing'))).toHaveLength(0);
  });

  test('a revoked credential returns the terminal to pairing instead of retry-looping', async ({
    page,
    backend,
  }) => {
    await page.goto('/login');
    await loginAndOpenTable(page);
    await expect(pos.ordersHeading(page)).toBeVisible();

    // The gateway was re-provisioned (or this device was unpaired from the admin side). Every
    // gateway route now answers the uniform 401.
    backend.scenario.gatewayRejectsDevice = true;
    await addProduct(page, 'Espreso');

    await expect(pos.pairingHeading(page)).toBeVisible();
    await expect(page).toHaveURL(/\/pairing$/);
    // The dead credential is gone, so nothing keeps replaying it.
    expect(
      await page.evaluate(() => localStorage.getItem('pos_gateway_device_credential'))
    ).toBeNull();
    // ONE rejected order attempt, not a retry storm.
    expect(backend.countOf('POST', '/orders')).toBe(1);
  });

  test('signing out keeps the terminal paired', async ({ page }) => {
    await page.goto('/login');
    await loginAndOpenTable(page);
    await expect(pos.ordersHeading(page)).toBeVisible();

    await page.getByRole('button', { name: 'Odjava' }).click();

    // Back to the LOGIN screen, not the pairing screen: a shift change must not need a manager
    // to approve the till again.
    await expect(pos.loginHeading(page)).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('pos_gateway_device_credential'))).toBe(
      DEVICE_CREDENTIAL
    );
  });
});

test.describe('Fiscal compliance mode is read from the gateway, not guessed', () => {
  test('consumes effectiveComplianceMode from GET /fiscal/profiles', async ({ page, backend }) => {
    backend.scenario.fiscalComplianceMode = 'required';
    backend.scenario.fiscalIssuance = 'failed_terminal';

    await page.goto('/login');
    await loginAndOpenTable(page);
    await addProduct(page, 'Espreso');
    await pos.goToPayment(page).click();
    await tapDigits(page, '12000');
    await pos.payCash(page).click();

    // The blocked banner only appears under 'required', which came from the gateway's field.
    await expect(pos.supervisorOverride(page)).toBeVisible();

    const [profiles] = backend.matching('GET', '/fiscal/profiles');
    expect(profiles.url).toContain(`tenantId=${TENANT_ID}`);
    expect(profiles.headers['x-device-id']).toBe(DEVICE_ID);
  });
});
