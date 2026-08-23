/**
 * PIN login — the POS terminal's front door.
 *
 * These assertions are against the REAL rendered LoginPage (src/routes/LoginPage.tsx)
 * and the REAL auth store (src/stores/auth.ts), including its localStorage session
 * persistence. Only the HTTP response from cloud-api's POST /employees/verify-pin is
 * faked — see the header of e2e/fixtures/backend.ts.
 */
import { test, expect } from '../fixtures/backend';
import { EMPLOYEE_CODE, EMPLOYEE_ID, EMPLOYEE_PIN, TENANT_ID } from '../fixtures/seed';
import { loginAsCashier, pos, tapDigits } from '../support/pos';

test.describe('PIN login', () => {
  test('renders the Serbian login prompt with the submit button disabled', async ({ page }) => {
    await page.goto('/login');

    await expect(pos.loginHeading(page)).toBeVisible();
    await expect(page.getByText('Unesite šifru zaposlenog i PIN')).toBeVisible();
    // Nothing typed yet -> `disabled={!code || !pin || isLoading}`.
    await expect(pos.submitLogin(page)).toBeDisabled();
  });

  test('enables submit only once both the employee code and the PIN are entered', async ({
    page,
  }) => {
    await page.goto('/login');

    await page.getByRole('button', { name: /Šifra zaposlenog/ }).click();
    await tapDigits(page, EMPLOYEE_CODE);
    // The code is echoed back verbatim; the PIN is masked with bullets.
    await expect(
      page.getByRole('button', { name: `Šifra zaposlenog ${EMPLOYEE_CODE}` })
    ).toBeVisible();
    await expect(pos.submitLogin(page)).toBeDisabled();

    await page.getByRole('button', { name: /^PIN/ }).click();
    await tapDigits(page, EMPLOYEE_PIN);
    await expect(
      page.getByRole('button', { name: `PIN ${'•'.repeat(EMPLOYEE_PIN.length)}` })
    ).toBeVisible();
    await expect(pos.submitLogin(page)).toBeEnabled();
  });

  test('a valid PIN lands on the orders screen and posts the real verify-pin contract', async ({
    page,
    backend,
  }) => {
    await page.goto('/login');
    await loginAsCashier(page);

    await expect(pos.ordersHeading(page)).toBeVisible();
    await expect(page).toHaveURL(/\/orders$/);
    // The header shows the logged-in cashier's code.
    await expect(page.getByText(EMPLOYEE_CODE, { exact: true })).toBeVisible();

    // Contract check: cloud-api's VerifyPinDto takes tenantId in the BODY here (this
    // route is @SkipAuth, so there is no request context to derive it from) — unlike
    // the order/payment routes, which take tenantId from the request context.
    const [verify] = backend.matching('POST', '/employees/verify-pin');
    expect(verify.body).toEqual({
      tenantId: TENANT_ID,
      employeeCode: EMPLOYEE_CODE,
      pin: EMPLOYEE_PIN,
    });
  });

  test('persists the session in localStorage so a reload stays logged in', async ({ page }) => {
    await page.goto('/login');
    await loginAsCashier(page);
    await expect(pos.ordersHeading(page)).toBeVisible();

    const session = await page.evaluate(() => ({
      token: localStorage.getItem('auth_token'),
      employee: localStorage.getItem('auth_employee'),
    }));
    expect(session.token).toBe('e2e.access.token');
    expect(JSON.parse(session.employee ?? 'null')).toEqual({
      id: EMPLOYEE_ID,
      employeeCode: EMPLOYEE_CODE,
      tenantId: TENANT_ID,
    });

    await page.reload();
    await expect(pos.ordersHeading(page)).toBeVisible();
  });

  test('a rejected PIN shows the Serbian error and stays on the login screen', async ({
    page,
    backend,
  }) => {
    backend.scenario.pin = 'rejected';
    await page.goto('/login');
    await loginAsCashier(page);

    await expect(pos.errorAlert(page)).toHaveText('Pogrešna šifra zaposlenog ili PIN.');
    await expect(pos.loginHeading(page)).toBeVisible();
    await expect(page).toHaveURL(/\/login$/);
  });

  test('tapping a digit after a failed attempt clears the error banner', async ({
    page,
    backend,
  }) => {
    backend.scenario.pin = 'rejected';
    await page.goto('/login');
    await loginAsCashier(page);
    await expect(pos.errorAlert(page)).toBeVisible();

    await tapDigits(page, '5');
    await expect(pos.errorAlert(page)).toBeHidden();
  });

  test('AuthGuard bounces an unauthenticated visit to /orders back to /login', async ({ page }) => {
    await page.goto('/orders');

    await expect(page).toHaveURL(/\/login$/);
    await expect(pos.loginHeading(page)).toBeVisible();
  });

  test('logging out clears the session and returns to the login screen', async ({ page }) => {
    await page.goto('/login');
    await loginAsCashier(page);
    await expect(pos.ordersHeading(page)).toBeVisible();

    await page.getByRole('button', { name: 'Odjava' }).click();

    await expect(pos.loginHeading(page)).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('auth_token'))).toBeNull();
  });
});
