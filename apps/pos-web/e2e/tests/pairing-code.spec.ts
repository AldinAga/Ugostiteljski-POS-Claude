/**
 * "Unesite kod": the till pairs by code on the site gateway's own origin.
 *
 * Runs against the gateway build (VITE_SERVED_BY_GATEWAY=1, served under /kasa/ -- see the
 * 'gateway-build' project in playwright.config.ts). This is the first place pos-web imports
 * @pos/contracts at runtime (normalizeCode / isWellFormedCode), so this tier is what proves the
 * package resolves and bundles in a browser. Only the HTTP answers are faked; they are
 * self-contained here because the shared backend fixture models the old cross-origin gateway.
 */
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';

const DEVICE_ID = 'dev-gw-1';
const CREDENTIAL = 'c'.repeat(64);
const TENANT = '11111111-1111-4111-8111-111111111111';

const REDEEM_OK = {
  device: {
    id: DEVICE_ID,
    siteId: 'site-1',
    name: 'Kasa 1',
    tenantId: TENANT,
    locationId: 'loc-1',
    status: 'active',
    createdAt: '2026-10-26T09:00:00.000Z',
    updatedAt: '2026-10-26T09:00:00.000Z',
  },
  credential: CREDENTIAL,
  locatorToken: 'locator-1',
  deviceType: 'pos',
  kitchenStationId: null,
};

interface Seen {
  redeemBodies: unknown[];
  backendDeviceHeaders: Array<string | undefined>;
}

/** The cloud behind the gateway: no staff session, and a 401 for a device the gateway rejects. */
async function fakeGateway(page: Page, options: { rejectDevice?: boolean } = {}): Promise<Seen> {
  const seen: Seen = { redeemBodies: [], backendDeviceHeaders: [] };
  await page.route('**/api/pairing/redeem', async (route) => {
    seen.redeemBodies.push(route.request().postDataJSON());
    await route.fulfill({ status: 200, json: REDEEM_OK });
  });
  await page.route('**/api/backend/**', async (route) => {
    const headers = route.request().headers();
    seen.backendDeviceHeaders.push(headers['x-device-id']);
    if (options.rejectDevice || !headers['x-device-id']) {
      await route.fulfill({
        status: 401,
        json: { error: { code: 'DEVICE_UNAUTHORIZED', message: 'Valid X-Device-ID required' } },
      });
      return;
    }
    await route.fulfill({ status: 401, json: { message: 'Unauthorized' } });
  });
  return seen;
}

test.describe('Unesite kod', () => {
  test('an unpaired till opens the code screen, and the build has no service worker', async ({
    page,
  }) => {
    await fakeGateway(page);
    await page.goto('/kasa/');

    await expect(page).toHaveURL(/\/kasa\/pairing$/);
    await expect(page.getByRole('heading', { name: 'Unesite kod' })).toBeVisible();
    expect(
      await page.evaluate(() => navigator.serviceWorker?.getRegistrations().then((r) => r.length))
    ).toBe(0);
  });

  test('a code in the address is submitted, removed from the address, and ends on the PIN screen', async ({
    page,
  }) => {
    const seen = await fakeGateway(page);
    await page.goto('/kasa/#kod=K7QM3XPA');

    await expect(page.getByText('Unesite PIN')).toBeVisible();
    expect(seen.redeemBodies).toEqual([{ code: 'K7QM3XPA' }]);
    expect(await page.evaluate(() => window.location.hash)).toBe('');
    const stored = await page.evaluate(() => ({
      id: localStorage.getItem('gateway_device_id'),
      credential: localStorage.getItem('gateway_device_credential'),
    }));
    expect(stored).toEqual({ id: DEVICE_ID, credential: CREDENTIAL });
  });

  test('a typed code is normalized before it is sent', async ({ page }) => {
    const seen = await fakeGateway(page);
    await page.goto('/kasa/pairing');

    await page.getByLabel('Kod').fill('k7qm 3xpa');
    await page.getByRole('button', { name: 'Poveži terminal' }).click();

    await expect(page.getByText('Unesite PIN')).toBeVisible();
    expect(seen.redeemBodies).toEqual([{ code: 'K7QM3XPA' }]);
  });

  test('a refused code shows the Serbian reason and keeps the till unpaired', async ({ page }) => {
    await fakeGateway(page);
    await page.route('**/api/pairing/redeem', (route) =>
      route.fulfill({
        status: 503,
        json: {
          error: {
            code: 'CLOUD_UNREACHABLE',
            message:
              'Nema veze sa oblakom. Proverite internet gateway-a ili zamolite menadžera da doda uređaj sa već povezane kase.',
          },
        },
      })
    );
    await page.goto('/kasa/pairing');

    await page.getByLabel('Kod').fill('K7QM3XPA');
    await page.getByRole('button', { name: 'Poveži terminal' }).click();

    await expect(page.getByRole('alert')).toContainText('Nema veze sa oblakom');
    expect(await page.evaluate(() => localStorage.getItem('gateway_device_credential'))).toBeNull();
  });

  test('a revoked till clears its credential and ends on the code screen', async ({ page }) => {
    await fakeGateway(page, { rejectDevice: true });
    await page.addInitScript(
      ([id, credential, tenant]) => {
        // Once per tab: the init script runs again on the hard navigation to the code screen, and
        // re-seeding there would hand the till back the credential the app just cleared.
        if (sessionStorage.getItem('seeded')) return;
        sessionStorage.setItem('seeded', '1');
        localStorage.setItem('gateway_device_id', id);
        localStorage.setItem('gateway_device_credential', credential);
        localStorage.setItem('gateway_device_tenant_id', tenant);
      },
      [DEVICE_ID, CREDENTIAL, TENANT]
    );
    await page.goto('/kasa/');

    await expect(page.getByRole('heading', { name: 'Unesite kod' })).toBeVisible();
    await expect(page).toHaveURL(/\/kasa\/pairing$/);
    expect(await page.evaluate(() => localStorage.getItem('gateway_device_credential'))).toBeNull();
  });
});
