import { expect, test } from '../pw';
import type { BrowserContext, Page } from '@playwright/test';

// Runs only under playwright.sw.config.ts: the cloud build with its real service worker. Mock layer
// only (invented session, no backend). context.route, not page.route: it also sees the fetches the
// SW makes itself, which is where Cache Storage is written.
const API_CACHE = 'kds-session-api-v2'; // KDS_API_CACHE_NAME
const BLOCKED_TEXT = 'Licenca je blokirana. Obratite se podršci.';
const NONE_TEXT = 'Nema aktivne licence. Obratite se podršci.';

const iso = (minAgo: number) => new Date(Date.now() - minAgo * 60000).toISOString();
const json = (status: number, body: unknown) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

const BOARD = {
  station: { id: 'st-1', code: 'KUH', name: 'Kuhinja' },
  orders: [
    {
      orderId: 'o1',
      orderNumber: '12',
      status: 'sent',
      type: 'dine_in',
      guestCount: 2,
      tableId: 't4',
      tableName: 'Sto 4',
      areaName: 'Bašta',
      note: null,
      openedAt: iso(3),
      elapsedSeconds: 180,
      slaState: 'ok',
      items: [
        {
          id: 'it-1',
          productName: 'Gulaš',
          variantName: null,
          quantity: 2,
          kitchenStation: 'KUH',
          status: 'sent',
          note: null,
          seatNumber: null,
          course: null,
          displayOrder: 1,
          sentAt: iso(3),
          elapsedSeconds: 180,
          slaState: 'ok',
          modifiers: [],
        },
      ],
      readyItems: [],
    },
  ],
};

type Lock = 'blocked' | 'none';
const LOCK = {
  blocked: {
    text: BLOCKED_TEXT,
    status: { state: 'EXPIRED', reason: 'suspended' },
    refusal: {
      statusCode: 402,
      message: 'Licenca je blokirana.',
      error: 'Payment Required',
      code: 'licence_blocked',
      reason: 'suspended',
    },
  },
  none: {
    text: NONE_TEXT,
    status: { state: 'NONE', reason: null },
    refusal: {
      statusCode: 402,
      message: 'Nema aktivne licence.',
      error: 'Payment Required',
      code: 'no_entitlement',
    },
  },
} as const;

/** What the mock cloud answers; flipped by the tests mid-run. */
interface Cloud {
  /** 'ok' 200, a lock's 402, or 'down' (a network failure: the SW falls back to its cache). */
  board: 'ok' | Lock | 'down';
  /** /licence/status: VALID, a lock's status, or 'down'. */
  status: 'valid' | Lock | 'down';
  boardReads: number;
  /** Board reads the service worker itself made (so they went through runtimeCaching). */
  swBoardReads: number;
}

async function mockCloud(context: BrowserContext, page: Page, cloud: Cloud) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'kds_settings',
      JSON.stringify({ state: { locationId: 'loc-mock' }, version: 0 })
    );
  });
  await context.route('**/api/backend/**', async (route) => {
    const url = route.request().url();
    if (url.includes('/auth/me')) {
      return route.fulfill(
        json(200, {
          id: 'u1',
          firstName: 'Test',
          lastName: 'Kuhinja',
          email: 'kuhinja@example.test',
          tenantId: 'mock-tenant',
          permissions: [],
          csrfToken: 'mock-csrf-not-real',
        })
      );
    }
    if (url.includes('/kds/stations')) {
      return route.fulfill(
        json(200, [
          {
            id: 'st-1',
            tenantId: 't',
            locationId: 'loc-mock',
            code: 'KUH',
            name: 'Kuhinja',
            displayOrder: 1,
            settings: {},
            isActive: true,
            createdAt: iso(0),
            updatedAt: iso(0),
          },
        ])
      );
    }
    if (url.includes('/licence/status')) {
      if (cloud.status === 'down') return route.abort('internetdisconnected');
      return route.fulfill(
        json(
          200,
          cloud.status === 'valid' ? { state: 'VALID', reason: null } : LOCK[cloud.status].status
        )
      );
    }
    if (url.includes('/kds/board')) {
      cloud.boardReads += 1;
      if (route.request().serviceWorker()) cloud.swBoardReads += 1;
      if (cloud.board === 'down') return route.abort('internetdisconnected');
      if (cloud.board !== 'ok') return route.fulfill(json(402, LOCK[cloud.board].refusal));
      return route.fulfill(json(200, BOARD));
    }
    return route.fulfill(json(200, {}));
  });
}

/** URLs in the SW's API cache, or null when the cache does not exist. */
const swCacheUrls = (page: Page) =>
  page.evaluate(async (name) => {
    if (!(await caches.has(name))) return null;
    return (await (await caches.open(name)).keys()).map((r) => r.url);
  }, API_CACHE);
const swHasBoard = async (page: Page) =>
  ((await swCacheUrls(page)) ?? []).some((u) => u.includes('/kds/board'));

const banner = (page: Page) => page.getByTestId('licence-banner');

/** Opens the station and waits until the SW controls the page. */
async function openStation(page: Page) {
  await page.goto('/');
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await page.getByRole('link', { name: /Kuhinja/ }).click();
}

/** Reload, then wait for one more board read so the screen has acted on its answer. */
async function reloadAndRead(page: Page, cloud: Cloud) {
  const before = cloud.boardReads;
  await page.reload();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await expect.poll(() => cloud.boardReads).toBeGreaterThan(before);
  await page.waitForTimeout(1000);
}

test('(A) pravi service worker: /api odgovori idu u kds-session-api-v2, tabla nikad', async ({
  context,
  page,
}) => {
  const cloud: Cloud = { board: 'ok', status: 'valid', boardReads: 0, swBoardReads: 0 };
  await mockCloud(context, page, cloud);
  await openStation(page);
  await expect(page.getByText('Sto 4')).toBeVisible();

  // The WS has no backend, so the 3 s poll runs; each read now goes through the SW.
  await expect.poll(() => cloud.swBoardReads).toBeGreaterThan(1);
  // Expo has the same lock and the same NetworkOnly rule; the screen is not opened, one read is enough.
  await page.evaluate(() => fetch('/api/backend/kds/expo?locationId=loc-mock'));
  // The SW's API cache is live (other /api reads are in it), board and expo reads are not.
  await expect.poll(async () => ((await swCacheUrls(page)) ?? []).length).toBeGreaterThan(0);
  const urls = (await swCacheUrls(page)) ?? [];
  expect(urls.filter((u) => /\/kds\/(board|expo)/.test(u))).toEqual([]);
});

for (const lock of ['blocked', 'none'] as const) {
  test(`(B) ${lock}: 402 briše SW keš, posle reload-a tabla se ne vraća ni iz SW-a ni iz localStorage-a`, async ({
    context,
    page,
  }) => {
    const cloud: Cloud = { board: 'ok', status: 'valid', boardReads: 0, swBoardReads: 0 };
    await mockCloud(context, page, cloud);
    await openStation(page);
    await expect(page.getByText('Sto 4')).toBeVisible();
    await expect.poll(() => swCacheUrls(page)).not.toBeNull();
    // A board an older SW (before board reads were NetworkOnly) could have left in the cache, at the
    // URL the screen reads: the lock must drop the whole cache, that entry included.
    await page.evaluate(
      async ([name, body]) => {
        const url = performance
          .getEntriesByType('resource')
          .map((e) => e.name)
          .find((u) => u.includes('/kds/board'));
        if (!url) throw new Error('no board read seen');
        const headers = { 'content-type': 'application/json' };
        await (await caches.open(name)).put(url, new Response(body, { headers }));
      },
      [API_CACHE, JSON.stringify(BOARD)] as const
    );
    expect(await swHasBoard(page)).toBe(true);

    cloud.board = lock;
    cloud.status = lock;
    await expect(banner(page)).toHaveText(LOCK[lock].text);
    await expect(page.getByText('Sto 4')).toBeHidden();
    // The whole SW cache goes, not merely the board entry.
    await expect.poll(() => swCacheUrls(page)).toBeNull();

    // Reload, cloud still refusing: the 402 is the answer, nothing is served from a cache.
    await reloadAndRead(page, cloud);
    await expect(banner(page)).toHaveText(LOCK[lock].text);
    await expect(page.getByText('Sto 4')).toBeHidden();

    // Reload with the network gone: the lock is not known yet, so only empty caches keep it off.
    cloud.board = 'down';
    cloud.status = 'down';
    await reloadAndRead(page, cloud);
    await expect(page.getByText('Sto 4')).toBeHidden();
    expect(await swHasBoard(page)).toBe(false);
  });

  test(`(C) ${lock}: cloud javlja lock, a /kds/board i dalje 200 — SW ne sme ponovo da sačuva tablu`, async ({
    context,
    page,
  }) => {
    const cloud: Cloud = { board: 'ok', status: lock, boardReads: 0, swBoardReads: 0 };
    await mockCloud(context, page, cloud);
    await openStation(page);
    await expect(banner(page)).toHaveText(LOCK[lock].text);
    await expect(page.getByText('Sto 4')).toBeHidden();

    // Several more 200 board reads through the SW while the lock is on.
    const seen = cloud.swBoardReads;
    await expect.poll(() => cloud.swBoardReads).toBeGreaterThan(seen + 1);
    // Soft: the reload below shows what a kept copy would do on screen.
    expect.soft(await swHasBoard(page)).toBe(false);

    // Restart with the network gone: a board the SW kept would come back as if live.
    cloud.board = 'down';
    cloud.status = 'down';
    await reloadAndRead(page, cloud);
    await expect(page.getByText('Sto 4')).toBeHidden();
  });
}
