/**
 * PIN login — the POS terminal's front door.
 *
 * These assertions are against the REAL rendered LoginPage (src/routes/LoginPage.tsx)
 * and the REAL auth store (src/stores/auth.ts), including its localStorage session
 * persistence. Only the HTTP response from cloud-api's POST /employees/verify-pin is
 * faked — see the header of e2e/fixtures/backend.ts.
 */
import { test, expect } from '../fixtures/backend';
import { EMPLOYEE_CODE, EMPLOYEE_PIN, TENANT_ID } from '../fixtures/seed';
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

  test('a valid PIN lands on the table picker and posts the real verify-pin contract', async ({
    page,
    backend,
  }) => {
    await page.goto('/login');
    await loginAsCashier(page);

    // Login now opens the floor plan (TablesPage); the orders screen is reached via a table.
    await expect(pos.tablesHeading(page)).toBeVisible();
    await expect(page).toHaveURL(/\/tables$/);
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

  // OUTDATED ASSERTION REPLACED (commit 72c0cb4 moved auth to an HttpOnly cookie session): the
  // bearer token and employee used to live in localStorage; the app now deletes those keys and
  // re-derives identity from GET /auth/me on every page load. What matters is that a reload
  // stays logged in via the session probe and that no credential is left in browser storage.
  test('keeps the session in a cookie, not localStorage: a reload re-bootstraps from /auth/me', async ({
    page,
    backend,
  }) => {
    await page.goto('/login');
    await loginAsCashier(page);
    await expect(pos.tablesHeading(page)).toBeVisible();

    const stored = await page.evaluate(() => ({
      token: localStorage.getItem('auth_token'),
      employee: localStorage.getItem('auth_employee'),
      expiresAt: localStorage.getItem('auth_expires_at'),
    }));
    expect(stored).toEqual({ token: null, employee: null, expiresAt: null });

    const meBefore = backend.countOf('GET', '/auth/me');
    await page.reload();
    await expect(pos.tablesHeading(page)).toBeVisible();
    expect(backend.countOf('GET', '/auth/me')).toBeGreaterThan(meBefore);
    const [me] = backend.matching('GET', '/auth/me').slice(-1);
    expect(me.headers['x-client-cookie-capable']).toBe('1');
  });

  test('logging in sends the cookie-capable header so cloud-api answers with a CSRF token', async ({
    page,
    backend,
  }) => {
    await page.goto('/login');
    await loginAsCashier(page);
    await expect(pos.tablesHeading(page)).toBeVisible();

    const [verify] = backend.matching('POST', '/employees/verify-pin');
    expect(verify.headers['x-client-cookie-capable']).toBe('1');
    // Public route: no CSRF header is sent (there is no session to bind one to yet).
    expect(verify.headers['x-csrf-token']).toBeUndefined();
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

  test('logging out clears the session and returns to the login screen', async ({
    page,
    backend,
  }) => {
    await page.goto('/login');
    await loginAsCashier(page);
    await expect(pos.tablesHeading(page)).toBeVisible();

    await page.getByRole('button', { name: 'Odjava' }).click();

    await expect(pos.loginHeading(page)).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('auth_token'))).toBeNull();
    // The server-side session is closed too, with the CSRF token the login handed out.
    const [logout] = backend.matching('POST', '/auth/logout');
    expect(logout.headers['x-csrf-token']).toMatch(/^e2e-csrf-/);
  });
});
