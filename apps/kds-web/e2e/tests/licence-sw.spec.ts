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

const EXPO = {
  orders: [
    {
      orderId: 'o7',
      orderNumber: '17',
      status: 'sent',
      tableId: 't7',
      tableName: 'Sto 7',
      areaName: 'Sala',
      stations: [],
      overallState: 'QUEUED',
      allReady: false,
      oldestQueuedAt: iso(2),
      allReadyAt: null,
    },
  ],
};
const STALE = /Nije uživo/;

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
  /** /kds/board and /kds/expo: 'ok' 200, a lock's 402, or 'down' (a network failure). */
  board: 'ok' | Lock | 'down';
  /** /licence/status: VALID, a lock's status, or 'down'. */
  status: 'valid' | Lock | 'down';
  /** /auth/me: the session, or 'down' (a network failure, as in a real outage). */
  auth: 'ok' | 'down';
  boardReads: number;
  /** Board reads the service worker itself made (so they went through runtimeCaching). */
  swBoardReads: number;
  expoReads: number;
  swExpoReads: number;
  authReads: number;
}

const newCloud = (over: Partial<Cloud> = {}): Cloud => ({
  board: 'ok',
  status: 'valid',
  auth: 'ok',
  boardReads: 0,
  swBoardReads: 0,
  expoReads: 0,
  swExpoReads: 0,
  authReads: 0,
  ...over,
});

async function mockCloud(context: BrowserContext, page: Page, cloud: Cloud) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'kds_settings',
      JSON.stringify({ state: { locationId: 'loc-mock' }, version: 0 })
    );
  });
  await context.route('**/api/backend/**', async (route) => {
    const url = route.request().url();
    if (url.includes('/auth/me')) cloud.authReads += 1;
    // 'down' is a real outage: every /api read fails, /auth/me included.
    if (cloud.auth === 'down') return route.abort('internetdisconnected');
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
    if (url.includes('/kds/expo')) {
      cloud.expoReads += 1;
      if (route.request().serviceWorker()) cloud.swExpoReads += 1;
      if (cloud.board === 'down') return route.abort('internetdisconnected');
      if (cloud.board !== 'ok') return route.fulfill(json(402, LOCK[cloud.board].refusal));
      return route.fulfill(json(200, EXPO));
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

/**
 * One more /api read through the SW, waited for until it is in the cache. Cache writes land in
 * request order, so once this one is there every earlier board/expo read had its chance.
 */
async function sentinelCached(page: Page) {
  await page.evaluate(() => fetch('/api/backend/kds/sw-sentinel'));
  await expect
    .poll(async () => ((await swCacheUrls(page)) ?? []).some((u) => u.includes('/sw-sentinel')))
    .toBe(true);
}

/** Opens a screen ('Kuhinja' station or 'Expo') and waits until the SW controls the page. */
async function openScreen(page: Page, link: RegExp = /Kuhinja/) {
  await page.goto('/');
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await page.getByRole('link', { name: link }).click();
}
const openStation = (page: Page) => openScreen(page);
const openExpo = (page: Page) => openScreen(page, /^Expo$/);

/** Reload, then wait for one more board (or expo) read so the screen has acted on its answer. */
async function reloadAndRead(
  page: Page,
  cloud: Cloud,
  reads: 'boardReads' | 'expoReads' = 'boardReads'
) {
  const before = cloud[reads];
  await page.reload();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await expect.poll(() => cloud[reads]).toBeGreaterThan(before);
  await page.waitForTimeout(1000);
}

test('(A) pravi service worker: /api odgovori idu u kds-session-api-v2, tabla i expo nikad', async ({
  context,
  page,
}) => {
  const cloud = newCloud();
  await mockCloud(context, page, cloud);
  await openStation(page);
  await expect(page.getByText('Sto 4')).toBeVisible();
  // The WS has no backend, so the 3 s poll runs; each read now goes through the SW.
  await expect.poll(() => cloud.swBoardReads).toBeGreaterThan(1);

  // The expo screen itself, so its reads are the app's own, through the same SW.
  await page.getByRole('link', { name: 'Nazad na stanice' }).click();
  await page.getByRole('link', { name: /^Expo$/ }).click();
  await expect(page.getByText('Sto 7')).toBeVisible();
  await expect.poll(() => cloud.swExpoReads).toBeGreaterThan(1);

  await sentinelCached(page);
  const urls = (await swCacheUrls(page)) ?? [];
  expect(urls.filter((u) => /\/kds\/(board|expo)/.test(u))).toEqual([]);
});

// Control for (B) and (C): the same offline restart with no lock brings the board back as the
// labelled snapshot. So a hidden board there is the lock's doing, not a flow that shows nothing.
// /auth/me still answers here; with it down too the screen never gets this far, see (D).
for (const screen of ['board', 'expo'] as const) {
  test(`(B0) bez lock-a: ${screen} posle reload-a bez mreže je označeni snimak`, async ({
    context,
    page,
  }) => {
    const cloud = newCloud();
    const order = screen === 'board' ? 'Sto 4' : 'Sto 7';
    await mockCloud(context, page, cloud);
    await (screen === 'board' ? openStation(page) : openExpo(page));
    await expect(page.getByText(order)).toBeVisible();
    await expect(page.getByText(STALE)).toBeHidden();

    cloud.board = 'down';
    cloud.status = 'down';
    await reloadAndRead(page, cloud, screen === 'board' ? 'boardReads' : 'expoReads');
    await expect(page.getByText(order)).toBeVisible();
    await expect(page.getByText(STALE)).toBeVisible();
  });
}

// What a cook sees after a FULL outage restart on the cloud build: /auth/me fails with the rest.
// The cloud session is an HttpOnly cookie and nothing about it is kept in the browser, so an
// unanswered /auth/me cannot be told from no session: the screen goes to /login and the saved
// snapshot is not shown. Kept as-is on purpose: letting the screen past /login on a failed probe
// would need a session marker in storage that an expired or revoked cookie cannot clear while
// offline. (B0) is the control. The phases of (B) and (C) "with the network gone" keep /auth/me
// answering, so they test the caches, not a real outage.
for (const cut of ['abort', 'setOffline'] as const) {
  test(`(D) ${cut}: pun prekid mreže, reload sa važećom licencom vodi na /login, snimak se ne vidi`, async ({
    context,
    page,
  }) => {
    const cloud = newCloud();
    await mockCloud(context, page, cloud);
    await openStation(page);
    await expect(page.getByText('Sto 4')).toBeVisible();
    await expect(banner(page)).toBeHidden();
    // The labelled snapshot is on this screen, ready for an offline restart.
    expect(
      await page.evaluate(() =>
        Object.keys(localStorage).some((k) => k.startsWith('kds_board_cache:'))
      )
    ).toBe(true);

    const authBefore = cloud.authReads;
    // abort: every /api read, /auth/me included, fails at the mock. setOffline: the browser's own
    // offline switch with the mock removed. Measured on 1.62.1: context.route is still hit under
    // setOffline(true), so offline alone with the mock in place restores the board as if online.
    if (cut === 'abort') {
      cloud.auth = 'down';
      cloud.board = 'down';
      cloud.status = 'down';
    } else {
      await context.unrouteAll({ behavior: 'wait' });
      await context.setOffline(true);
    }
    await page.reload();
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole('heading', { name: 'Kuhinjski ekran' })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveText('Provjera sesije nije uspjela.');
    await expect(page.getByText('Sto 4')).toBeHidden();
    await expect(page.getByText(STALE)).toBeHidden();
    // The probe was really made (and failed), not skipped.
    if (cut === 'abort') expect(cloud.authReads).toBeGreaterThan(authBefore);
    // Offline for real: the same probe through the SW is a network error, not the preview
    // server's 500 (its proxy has no backend), which would also land on /login.
    else
      expect(
        await page.evaluate(() =>
          fetch('/api/backend/auth/me').then(
            (r) => r.status,
            () => 'neterr'
          )
        )
      ).toBe('neterr');
  });
}

for (const lock of ['blocked', 'none'] as const) {
  test(`(E) ${lock}: expo pod lock-om ne prikazuje narudžbe ni sa 200 odgovorom`, async ({
    context,
    page,
  }) => {
    // Expo answers 200 with an order; only the status says locked. (A) is the unlocked control.
    const cloud = newCloud({ status: lock });
    await mockCloud(context, page, cloud);
    await openExpo(page);
    await expect(banner(page)).toHaveText(LOCK[lock].text);
    const seen = cloud.expoReads;
    await expect.poll(() => cloud.expoReads).toBeGreaterThan(seen);
    await page.waitForTimeout(1000);
    await expect(page.getByText('Sto 7')).toBeHidden();
  });
}

for (const lock of ['blocked', 'none'] as const) {
  test(`(B) ${lock}: 402 briše SW keš, posle reload-a tabla se ne vraća ni iz SW-a ni iz localStorage-a`, async ({
    context,
    page,
  }) => {
    const cloud = newCloud();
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
    const cloud = newCloud({ status: lock });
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
