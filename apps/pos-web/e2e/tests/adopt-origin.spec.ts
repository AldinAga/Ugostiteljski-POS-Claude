/**
 * "Samopreuzimanje": the gateway's LAN address changed (DHCP) after the till was paired.
 *
 * The till's credential sits in localStorage on the OLD origin. The cloud start page sends it to
 * the NEW origin with `#preuzmi=<locator token>`; that origin's storage is empty, so the till must
 * adopt itself on the gateway instead of asking for a code.
 *
 * The origin really changes here: the old one is the gateway-build dev server
 * (http://127.0.0.1:<port>), the new one is http://192.168.1.77:13200, a different origin whose
 * every request is served by the same real bundle (proxied with route.fetch) and whose gateway
 * routes are answered the way site-gateway's routes.ts answers them.
 */
import { test, expect } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';

const NEW_ORIGIN = 'http://192.168.1.77:13200';
const TENANT = '11111111-1111-4111-8111-111111111111';
const LOCATOR = 'a1'.repeat(32);
const OLD_CREDENTIAL = 'c'.repeat(64);
const NEW_CREDENTIAL = 'd'.repeat(64);

function preuzmi(locatorToken: string) {
  return `#preuzmi=${Buffer.from(JSON.stringify({ locatorToken })).toString('base64url')}`;
}

type AdoptOutcome = 'adopted' | 'refused';

async function newGatewayOrigin(
  context: BrowserContext,
  realOrigin: string,
  outcome: AdoptOutcome
) {
  const adoptBodies: unknown[] = [];
  // Everything on the new origin is the real app, fetched from the dev server...
  await context.route(`${NEW_ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    const response = await route.fetch({ url: `${realOrigin}${url.pathname}${url.search}` });
    await route.fulfill({ response });
  });
  // ...except the gateway's own routes and the proxied cloud (registered later, so they win).
  await context.route(`${NEW_ORIGIN}/api/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/pairing/requests') {
      // A new device asking to be approved: the request stays pending.
      await route.fulfill({
        status: 201,
        json: {
          requestId: 'req-1',
          secret: 'e'.repeat(64),
          verificationCode: '482173',
          suggestedName: 'Kasa 2',
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        },
      });
      return;
    }
    if (path.startsWith('/api/pairing/requests/')) {
      await route.fulfill({ status: 200, json: { status: 'pending', verificationCode: '482173' } });
      return;
    }
    if (path === '/api/pairing/adopt') {
      adoptBodies.push(request.postDataJSON());
      if (outcome === 'refused') {
        await route.fulfill({
          status: 400,
          json: {
            error: {
              code: 'INVALID_CODE',
              message: 'Kod nije ispravan ili je istekao. U Upravljanju lokalom napravite novi.',
            },
          },
        });
        return;
      }
      await route.fulfill({
        status: 200,
        json: {
          device: {
            id: 'dev-cloud-1',
            siteId: 'site-1',
            name: 'Kasa 1',
            tenantId: TENANT,
            locationId: 'loc-1',
            status: 'active',
            createdAt: '2026-10-26T08:00:00.000Z',
            updatedAt: '2026-10-26T09:00:00.000Z',
          },
          credential: NEW_CREDENTIAL,
          deviceType: 'pos',
          kitchenStationId: null,
        },
      });
      return;
    }
    if (path.endsWith('/auth/me')) {
      await route.fulfill({ status: 401, json: { message: 'Unauthorized' } });
      return;
    }
    await route.fulfill({ status: 404, json: { message: 'not modelled' } });
  });
  return adoptBodies;
}

async function stored(page: Page) {
  return page.evaluate(() => ({
    id: localStorage.getItem('pos_gateway_device_id'),
    credential: localStorage.getItem('pos_gateway_device_credential'),
    locator: localStorage.getItem('pos_gateway_device_locator_token'),
  }));
}

test.describe('the gateway moved to a new address', () => {
  test('the till adopts itself on the new origin and opens the PIN keypad', async ({
    page,
    context,
    baseURL,
  }) => {
    // Paired on the old origin, as a redeem leaves it.
    await page.goto('/kasa/');
    await page.evaluate(
      ([credential, tenant, locator]) => {
        localStorage.setItem('pos_gateway_device_id', 'dev-cloud-1');
        localStorage.setItem('pos_gateway_device_credential', credential);
        localStorage.setItem('pos_gateway_device_tenant_id', tenant);
        localStorage.setItem('pos_gateway_device_locator_token', locator);
      },
      [OLD_CREDENTIAL, TENANT, LOCATOR]
    );
    const adoptBodies = await newGatewayOrigin(context, baseURL!, 'adopted');

    await page.goto(`${NEW_ORIGIN}/kasa/login${preuzmi(LOCATOR)}`);

    await expect(page.getByText('Unesite PIN')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Čeka odobrenje' })).toHaveCount(0);
    expect(adoptBodies).toEqual([{ locatorToken: LOCATOR, expectedType: 'pos' }]);
    expect(new URL(page.url()).origin).toBe(NEW_ORIGIN);
    expect(new URL(page.url()).hash).toBe('');
    expect(await stored(page)).toEqual({
      id: 'dev-cloud-1',
      credential: NEW_CREDENTIAL,
      locator: LOCATOR,
    });
  });

  test('a refused adopt shows the approval screen with an honest line', async ({
    page,
    context,
    baseURL,
  }) => {
    const adoptBodies = await newGatewayOrigin(context, baseURL!, 'refused');

    await page.goto(`${NEW_ORIGIN}/kasa/login${preuzmi(LOCATOR)}`);

    await expect(page.getByRole('heading', { name: 'Čeka odobrenje' })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveText(
      'Uređaj nije prepoznat na novoj adresi gateway-a. Zatražite odobrenje ponovo.'
    );
    expect(adoptBodies).toHaveLength(1);
    expect((await stored(page)).credential).toBeNull();
  });

  test('a till already paired on the new origin ignores the fragment', async ({
    page,
    context,
    baseURL,
  }) => {
    const adoptBodies = await newGatewayOrigin(context, baseURL!, 'adopted');
    await page.goto(`${NEW_ORIGIN}/kasa/`);
    await page.evaluate(
      ([credential, tenant]) => {
        localStorage.setItem('pos_gateway_device_id', 'dev-here');
        localStorage.setItem('pos_gateway_device_credential', credential);
        localStorage.setItem('pos_gateway_device_tenant_id', tenant);
      },
      [OLD_CREDENTIAL, TENANT]
    );

    await page.goto(`${NEW_ORIGIN}/kasa/login${preuzmi(LOCATOR)}`);

    await expect(page.getByText('Unesite PIN')).toBeVisible();
    expect(adoptBodies).toEqual([]);
    expect(new URL(page.url()).hash).toBe('');
    expect((await stored(page)).id).toBe('dev-here');
  });
});
