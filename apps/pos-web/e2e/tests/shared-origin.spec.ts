/**
 * A till and a kitchen screen in ONE browser, on ONE gateway origin.
 *
 * The site gateway serves the till at /kasa/ and the kitchen screen at /kuhinja/ from the same
 * origin, so both bundles share one localStorage. On staging the owner paired a till and then a
 * kitchen screen in the same browser: the kitchen screen's pairing overwrote the till's
 * credential (both used the same keys), the till then spoke to the cloud as the kitchen screen
 * and was refused with 403.
 *
 * Here both REAL bundles run in one browser context on one origin: /kasa/ is the gateway-build
 * dev server itself, /kuhinja/ on that same origin is routed to kds-web's gateway-build dev
 * server (see playwright.config.ts). Only the gateway's and the cloud's HTTP answers are faked,
 * shaped as site-gateway's routes.ts / core/device-self.ts send them.
 */
import { test, expect } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { KDS_GATEWAY_BUILD_PORT } from '../fixtures/endpoints';

const HOST = process.env.E2E_HOST ?? '127.0.0.1';
const KDS_ORIGIN = `http://${HOST}:${KDS_GATEWAY_BUILD_PORT}`;
const TENANT = '11111111-1111-4111-8111-111111111111';

const TILL = { id: 'dev-till-1', credential: 't'.repeat(64), type: 'pos' };
const KITCHEN = { id: 'dev-kds-1', credential: 'k'.repeat(64), type: 'kds' };
const DEVICES = [TILL, KITCHEN];

/** The body an approved request hands over once, as site-gateway's routes.ts sends it. */
function approved(device: typeof TILL) {
  return {
    device: {
      id: device.id,
      siteId: 'site-1',
      name: device.type === 'kds' ? 'Kuhinja' : 'Kasa 1',
      tenantId: TENANT,
      locationId: 'loc-1',
      status: 'active',
      createdAt: '2026-10-26T09:00:00.000Z',
      updatedAt: '2026-10-26T09:00:00.000Z',
    },
    credential: device.credential,
    locatorToken: `locator-${device.id}`,
    deviceType: device.type,
    kitchenStationId: device.type === 'kds' ? 'station-1' : null,
  };
}

const DEVICE_UNAUTHORIZED = {
  error: {
    code: 'DEVICE_UNAUTHORIZED',
    message: 'Valid X-Device-ID and X-Device-Credential headers are required',
  },
};

interface Seen {
  /** When true, every request is approved on its first poll, as the device that asked. */
  approve: boolean;
  /** Every cloud call through the gateway: which app made it, and as which device. */
  backend: Array<{ app: 'kasa' | 'kuhinja' | 'other'; deviceId: string | undefined }>;
}

function appOf(frameUrl: string): 'kasa' | 'kuhinja' | 'other' {
  const path = new URL(frameUrl).pathname;
  if (path.startsWith('/kasa/')) return 'kasa';
  if (path.startsWith('/kuhinja/')) return 'kuhinja';
  return 'other';
}

async function oneGatewayOrigin(context: BrowserContext, origin: string): Promise<Seen> {
  const seen: Seen = { approve: false, backend: [] };
  // /kuhinja/ on this origin is the kitchen bundle, exactly as the gateway serves it.
  await context.route(`${origin}/kuhinja/**`, async (route) => {
    const url = new URL(route.request().url());
    const response = await route.fetch({ url: `${KDS_ORIGIN}${url.pathname}${url.search}` });
    await route.fulfill({ response });
  });
  // The gateway's own routes and its cloud proxy.
  await context.route(`${origin}/api/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const headers = request.headers();
    if (path === '/api/pairing/requests') {
      // A new device asking to be approved. The request id says which kind asked, so the
      // approval below hands each its own identity.
      const type = (request.postDataJSON() as { deviceType?: string }).deviceType;
      await route.fulfill({
        status: 201,
        json: {
          requestId: `req-${type}`,
          secret: 'e'.repeat(64),
          verificationCode: '482173',
          suggestedName: 'Kasa 2',
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        },
      });
      return;
    }
    if (path.startsWith('/api/pairing/requests/')) {
      const device = DEVICES.find((d) => path.endsWith(`/req-${d.type}`));
      await route.fulfill(
        seen.approve && device
          ? { status: 200, json: { status: 'approved', ...approved(device) } }
          : { status: 200, json: { status: 'pending', verificationCode: '482173' } }
      );
      return;
    }
    if (path === '/api/pairing/self') {
      const device = DEVICES.find(
        (d) => d.id === headers['x-device-id'] && d.credential === headers['x-device-credential']
      );
      await route.fulfill(
        device
          ? { status: 200, json: { device: { id: device.id, deviceType: device.type } } }
          : { status: 401, json: DEVICE_UNAUTHORIZED }
      );
      return;
    }
    if (path.startsWith('/api/backend/')) {
      const app = appOf(request.frame().url());
      seen.backend.push({ app, deviceId: headers['x-device-id'] });
      // The till has no staff session yet (PIN screen); the kitchen screen's cloud is "down",
      // which it shows without dropping its pairing. Neither answer clears a credential.
      await route.fulfill(
        app === 'kasa'
          ? { status: 401, json: { message: 'Unauthorized' } }
          : { status: 503, json: { message: 'Servis trenutno nije dostupan' } }
      );
      return;
    }
    // Anything else on the gateway (the kitchen socket's ticket): unavailable, not refused.
    await route.fulfill({ status: 503, json: { message: 'Servis trenutno nije dostupan' } });
  });
  return seen;
}

async function stored(page: Page) {
  return page.evaluate(() => ({
    till: localStorage.getItem('pos_gateway_device_id'),
    kitchen: localStorage.getItem('kds_gateway_device_id'),
    legacy: localStorage.getItem('gateway_device_id'),
  }));
}

test.describe('till and kitchen screen in one browser', () => {
  test('pairing a kitchen screen after a till leaves both paired, each as itself', async ({
    context,
    baseURL,
  }) => {
    const seen = await oneGatewayOrigin(context, baseURL!);
    seen.approve = true;
    const till = await context.newPage();
    const kitchen = await context.newPage();

    // Each asks to be approved and the owner approves it.
    await till.goto('/kasa/');
    await expect(till.getByText('Unesite PIN')).toBeVisible();

    await kitchen.goto('/kuhinja/');
    // Its own pairing (not the till's) gave it a station, and the board opens on it.
    await expect(kitchen).toHaveURL(/\/kuhinja\/station\/station-1$/);

    // Both reload, as a till does every morning: neither is sent back to the approval screen.
    seen.approve = false;
    seen.backend.length = 0;
    await till.reload();
    await expect(till.getByText('Unesite PIN')).toBeVisible();
    await expect(till.getByRole('heading', { name: 'Čeka odobrenje' })).toHaveCount(0);
    await kitchen.reload();
    await expect(kitchen).toHaveURL(/\/kuhinja\/station\/station-1$/);
    await expect(kitchen.getByRole('heading', { name: 'Čeka odobrenje' })).toHaveCount(0);

    expect(await stored(till)).toEqual({ till: TILL.id, kitchen: KITCHEN.id, legacy: null });
    // What staging got wrong: after the kitchen screen paired, the till spoke as it.
    await expect.poll(() => seen.backend.filter((c) => c.app === 'kasa').length).toBeGreaterThan(0);
    await expect
      .poll(() => seen.backend.filter((c) => c.app === 'kuhinja').length)
      .toBeGreaterThan(0);
    for (const call of seen.backend.filter((c) => c.app === 'kasa')) {
      expect(call.deviceId).toBe(TILL.id);
    }
    for (const call of seen.backend.filter((c) => c.app === 'kuhinja')) {
      expect(call.deviceId).toBe(KITCHEN.id);
    }
  });

  test("a kitchen screen's credential left by an older bundle is taken by the kitchen screen, never by the till", async ({
    context,
    baseURL,
  }) => {
    await oneGatewayOrigin(context, baseURL!);
    // The older bundles' shared keys, holding the screen that paired last: the kitchen screen.
    await context.addInitScript(
      ([id, credential, tenant]) => {
        try {
          // Once per browser, not per tab or navigation: localStorage is what both tabs share.
          if (localStorage.getItem('e2e_seeded')) return;
          localStorage.setItem('e2e_seeded', '1');
          localStorage.setItem('gateway_device_id', id);
          localStorage.setItem('gateway_device_credential', credential);
          localStorage.setItem('gateway_device_tenant_id', tenant);
        } catch {
          // about:blank has no storage; the seed happens on the first real page.
        }
      },
      [KITCHEN.id, KITCHEN.credential, TENANT]
    );
    const till = await context.newPage();

    await till.goto('/kasa/');
    // Not the till's: it asks to be approved and leaves the credential where it was.
    await expect(till.getByRole('heading', { name: 'Čeka odobrenje' })).toBeVisible();
    expect(await stored(till)).toEqual({ till: null, kitchen: null, legacy: KITCHEN.id });

    const kitchen = await context.newPage();
    await kitchen.goto('/kuhinja/');
    await expect(kitchen).toHaveURL(/\/kuhinja\/dashboard$/);
    expect(await stored(kitchen)).toEqual({ till: null, kitchen: KITCHEN.id, legacy: null });
  });
});
