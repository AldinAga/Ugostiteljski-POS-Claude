/**
 * Terminal <-> Site Gateway pairing — the screen in front of the front door.
 *
 * Assertions are against the REAL PairingPage (src/routes/PairingPage.tsx), the REAL pairing
 * store, the REAL gatewayClient interceptors and REAL localStorage. Only the gateway's HTTP
 * responses are faked — see the header of e2e/fixtures/backend.ts, and note that the fixture
 * enforces the same default-deny device-auth rule the real gateway does, so a missing header
 * here produces a real 401 rather than a silently accepted request.
 */
import { test, expect } from '../fixtures/backend';
import {
  DEVICE_CREDENTIAL,
  DEVICE_ID,
  EMPLOYEE_FULL_NAME,
  PAIRING_CODE,
  TENANT_ID,
} from '../fixtures/seed';
import {
  addProduct,
  loginAndOpenTable,
  openTable,
  pairTerminal,
  pos,
  tapDigits,
} from '../support/pos';

test.describe('Unpaired terminal', () => {
  test.beforeEach(async ({ backend }) => {
    await backend.unpairTerminal();
  });

  test('blocks the whole app: even /login redirects to the pairing screen', async ({ page }) => {
    await page.goto('/login');

    await expect(page).toHaveURL(/\/pairing$/);
    await expect(pos.pairingHeading(page)).toBeVisible();
    await expect(page.getByText('Unesite šestocifreni kod sa Gateway uređaja')).toBeVisible();
  });

  test('bounces /orders and /payment to pairing too', async ({ page }) => {
    await page.goto('/orders');
    await expect(page).toHaveURL(/\/pairing$/);

    await page.goto('/payment');
    await expect(page).toHaveURL(/\/pairing$/);
  });

  test('keeps submit disabled until all six digits are tapped in', async ({ page }) => {
    await page.goto('/pairing');

    await expect(pos.submitPairing(page)).toBeDisabled();
    await tapDigits(page, '48021');
    // Five digits would be rejected by the gateway's `^[0-9]{6}$` schema and would burn a
    // rate-limit slot for nothing.
    await expect(pos.submitPairing(page)).toBeDisabled();

    await tapDigits(page, '5');
    await expect(pos.submitPairing(page)).toBeEnabled();
  });

  test('a valid code stores the once-only credential and unblocks the app', async ({
    page,
    backend,
  }) => {
    await page.goto('/pairing');
    await pairTerminal(page, PAIRING_CODE);

    // Unblocked: PairingGuard now passes and AuthGuard takes over.
    await expect(page).toHaveURL(/\/login$/);
    await expect(pos.loginHeading(page)).toBeVisible();

    const [verify] = backend.matching('POST', '/api/pairing/verify');
    expect(verify.body).toEqual({ code: PAIRING_CODE, deviceType: 'pos' });
    // The redeem route is the one EXEMPT route — it must not present a credential.
    expect(verify.headers['x-device-credential']).toBeUndefined();

    const stored = await page.evaluate(() => ({
      id: localStorage.getItem('pos_gateway_device_id'),
      credential: localStorage.getItem('pos_gateway_device_credential'),
    }));
    expect(stored).toEqual({ id: DEVICE_ID, credential: DEVICE_CREDENTIAL });
  });

  test('a wrong code shows Serbian recovery copy and clears the entry', async ({
    page,
    backend,
  }) => {
    backend.scenario.pairing = 'invalid-code';
    await page.goto('/pairing');
    await pairTerminal(page, '000000');

    await expect(pos.errorAlert(page)).toHaveText(
      'Kod nije ispravan ili je istekao. Zatražite novi kod od menadžera.'
    );
    await expect(page).toHaveURL(/\/pairing$/);
    // The code is cleared, so submit is disabled again — no accidental re-send of a dead code.
    await expect(pos.submitPairing(page)).toBeDisabled();
  });

  test('tapping a digit after a failure clears the error banner', async ({ page, backend }) => {
    backend.scenario.pairing = 'invalid-code';
    await page.goto('/pairing');
    await pairTerminal(page, '000000');
    await expect(pos.errorAlert(page)).toBeVisible();

    await tapDigits(page, '4');
    await expect(pos.errorAlert(page)).toBeHidden();
  });

  test('a 429 tells the cashier to WAIT, with a countdown, instead of showing a raw error', async ({
    page,
    backend,
  }) => {
    // PairingAttemptLimiter: 10 failed redemptions per client IP per 5 minutes.
    backend.scenario.pairing = 'rate-limited';
    await page.goto('/pairing');
    await pairTerminal(page, PAIRING_CODE);

    const alert = pos.errorAlert(page);
    await expect(alert).toContainText('Previše neuspešnih pokušaja');
    // Retry-After: 300 -> minutes, not a bare number of seconds.
    await expect(alert).toContainText('5 minuta');
    // Nothing about "429", and none of the gateway's English text.
    await expect(alert).not.toContainText('429');
    await expect(alert).not.toContainText('Too many');

    // Submit is held closed while the window runs, and the countdown is visible so the screen
    // never looks like a dead terminal.
    await expect(pos.submitPairing(page)).toBeDisabled();
    await expect(alert).toContainText(/\(\d+ s\)/);
  });

  test('a gateway that pairs without TENANT_ID is refused rather than stored dead', async ({
    page,
    backend,
  }) => {
    // The credential is real but the device row has no tenant, so DeviceAuthService would answer
    // the same uniform 401 forever. Storing it would loop the cashier back here with no reason.
    backend.scenario.pairing = 'no-tenant';
    await page.goto('/pairing');
    await pairTerminal(page, PAIRING_CODE);

    await expect(pos.errorAlert(page)).toContainText('još nije povezan sa oblakom');
    await expect(page).toHaveURL(/\/pairing$/);
    expect(
      await page.evaluate(() => localStorage.getItem('pos_gateway_device_credential'))
    ).toBeNull();
  });

  test('an unreachable gateway is reported as a connection problem, not a bad code', async ({
    page,
  }) => {
    await page.route('**/api/pairing/verify', (route) => route.abort('connectionrefused'));
    await page.goto('/pairing');
    await pairTerminal(page, PAIRING_CODE);

    await expect(pos.errorAlert(page)).toContainText('Nema veze sa lokalnim Gateway uređajem');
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

  test('a bookmarked /pairing on an already-paired till redirects out instead of burning a code', async ({
    page,
    backend,
  }) => {
    await page.goto('/pairing');

    await expect(page).toHaveURL(/\/login$/);
    expect(backend.countOf('POST', '/api/pairing/verify')).toBe(0);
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

  test('re-pairing after a revocation restores a working till', async ({ page, backend }) => {
    await page.goto('/login');
    await loginAndOpenTable(page);
    await expect(pos.ordersHeading(page)).toBeVisible();

    backend.scenario.gatewayRejectsDevice = true;
    await addProduct(page, 'Espreso');
    await expect(pos.pairingHeading(page)).toBeVisible();

    backend.scenario.gatewayRejectsDevice = false;
    await pairTerminal(page, PAIRING_CODE);

    // The cashier session survived — pairing is terminal identity, not shift identity. UPDATED:
    // pairing navigates to '/', which now redirects to the table picker, so the cashier lands on
    // the floor plan and re-opens the table.
    await expect(pos.tablesHeading(page)).toBeVisible();
    // The page reloaded through pairing, so the cashier is re-derived from GET /auth/me, which
    // knows a name rather than the typed employee code the header showed right after login.
    await expect(page.getByText(EMPLOYEE_FULL_NAME, { exact: true })).toBeVisible();
    await openTable(page);
    await expect(pos.ordersHeading(page)).toBeVisible();
    await addProduct(page, 'Espreso');
    await expect(pos.cart(page)).toContainText('Espreso');
  });

  test('signing out keeps the terminal paired', async ({ page }) => {
    await page.goto('/login');
    await loginAndOpenTable(page);
    await expect(pos.ordersHeading(page)).toBeVisible();

    await page.getByRole('button', { name: 'Odjava' }).click();

    // Back to the LOGIN screen, not the pairing screen: a shift change must not need a manager
    // and a freshly minted pairing code.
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
