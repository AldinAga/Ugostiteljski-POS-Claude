/**
 * PIN-only login on the gateway origin, against a mocked /api/backend/employees/verify-pin.
 * The till is already paired (the device credential is seeded the way pairing leaves it); the
 * cashier types a PIN on the keypad and nothing else.
 */
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';

const DEVICE_ID = 'dev-gw-1';
const CREDENTIAL = 'c'.repeat(64);
const TENANT = '11111111-1111-4111-8111-111111111111';

type PinOutcome = 'accepted' | 'rejected' | 'locked';

async function pairedTill(page: Page, outcome: PinOutcome) {
  const verifyCalls: Array<{ body: unknown; deviceId?: string; credential?: string }> = [];
  let loggedIn = false;
  await page.addInitScript(
    ([id, credential, tenant]) => {
      localStorage.setItem('pos_gateway_device_id', id);
      localStorage.setItem('pos_gateway_device_credential', credential);
      localStorage.setItem('pos_gateway_device_tenant_id', tenant);
    },
    [DEVICE_ID, CREDENTIAL, TENANT]
  );
  await page.route('**/api/backend/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/employees/verify-pin')) {
      const headers = request.headers();
      verifyCalls.push({
        body: request.postDataJSON(),
        deviceId: headers['x-device-id'],
        credential: headers['x-device-credential'],
      });
      if (outcome === 'locked') {
        await route.fulfill({
          status: 429,
          json: {
            code: 'PIN_LOCKED',
            message: 'Previše pogrešnih PIN-ova. Pokušajte ponovo za 15 min.',
          },
        });
      } else if (outcome === 'rejected') {
        await route.fulfill({
          status: 200,
          json: { verified: false, message: 'Neispravan unos.' },
        });
      } else {
        loggedIn = true;
        await route.fulfill({
          status: 200,
          json: { verified: true, employeeId: 'emp-1', csrfToken: 'csrf-1' },
        });
      }
      return;
    }
    if (path.endsWith('/auth/me')) {
      if (!loggedIn) {
        await route.fulfill({ status: 401, json: { message: 'Unauthorized' } });
      } else {
        await route.fulfill({
          status: 200,
          json: {
            id: 'emp-1',
            firstName: 'Marko',
            lastName: 'Marković',
            email: 'm@example.test',
            tenantId: TENANT,
            permissions: [],
            csrfToken: 'csrf-1',
          },
        });
      }
      return;
    }
    await route.fulfill({ status: 404, json: { message: 'not modelled' } });
  });
  return verifyCalls;
}

async function tapPin(page: Page, pin: string) {
  for (const digit of pin) {
    await page.getByRole('button', { name: digit, exact: true }).click();
  }
}

test.describe('PIN-only login', () => {
  test('shows a keypad and no employee code field', async ({ page }) => {
    await pairedTill(page, 'accepted');
    await page.goto('/kasa/login');

    await expect(page.getByText('Unesite PIN')).toBeVisible();
    await expect(page.getByText('Šifra zaposlenog')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Prijava' })).toBeDisabled();
  });

  test('posts the PIN alone, with the device headers, and opens the tables', async ({ page }) => {
    const calls = await pairedTill(page, 'accepted');
    await page.goto('/kasa/login');

    await tapPin(page, '1234');
    await page.getByRole('button', { name: 'Prijava' }).click();

    await expect(page).toHaveURL(/\/kasa\/tables$/);
    expect(calls).toEqual([{ body: { pin: '1234' }, deviceId: DEVICE_ID, credential: CREDENTIAL }]);
  });

  test('a wrong PIN shows Pogrešan PIN.', async ({ page }) => {
    await pairedTill(page, 'rejected');
    await page.goto('/kasa/login');

    await tapPin(page, '0000');
    await page.getByRole('button', { name: 'Prijava' }).click();

    await expect(page.getByRole('alert')).toHaveText('Pogrešan PIN.');
    await expect(page).toHaveURL(/\/kasa\/login$/);
  });

  test('a locked till shows the server message', async ({ page }) => {
    await pairedTill(page, 'locked');
    await page.goto('/kasa/login');

    await tapPin(page, '1234');
    await page.getByRole('button', { name: 'Prijava' }).click();

    await expect(page.getByRole('alert')).toHaveText(
      'Previše pogrešnih PIN-ova. Pokušajte ponovo za 15 min.'
    );
  });
});
