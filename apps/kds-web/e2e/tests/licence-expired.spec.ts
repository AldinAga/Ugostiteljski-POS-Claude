import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '../pw';
import type { Page } from '@playwright/test';

// Mock layer only: invented credentials, every /api call is answered here, no backend.
const SHOTS = join(dirname(fileURLToPath(import.meta.url)), '../screenshots');
mkdirSync(SHOTS, { recursive: true });

const iso = (minAgo: number) => new Date(Date.now() - minAgo * 60000).toISOString();
const json = (status: number, body: unknown) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});
// A real expiry with a board the cloud still serves: the only case that promises reading.
const READABLE_TEXT =
  'Licenca je istekla. Postojeće narudžbe možete pregledati i završavati; nove narudžbe i izmene su zaključane.';
// The board read itself refused: nothing is promised.
const UNREAD_TEXT = 'Licenca je istekla. Obratite se podršci.';
const BLOCKED_TEXT = 'Licenca je blokirana. Obratite se podršci.';
const EXPIRED_402 = {
  statusCode: 402,
  message: 'Subscription expired',
  code: 'subscription_expired',
};

/** The always-mounted licence banner: a polite status region, not an alert. */
const banner = (page: Page) => page.getByTestId('licence-banner');

async function mockExpiredKitchen(
  page: Page,
  opts: {
    statusExpired: boolean;
    boardRefused?: { on: boolean };
    /** Held bump: answered only once this resolves, so the optimistic state can be seen. */
    bumpGate?: Promise<void>;
    bumpCode?: string;
    /** Code of the refused board read (default subscription_expired). */
    boardCode?: string;
    /** Board reads left unanswered: only the client's own rollback can move the item back. */
    boardFrozen?: { on: boolean };
  }
) {
  await page.addInitScript(() => {
    localStorage.setItem('kds_gateway_device_id', 'mock-device');
    localStorage.setItem('kds_gateway_device_credential', 'mock-credential-not-real');
    localStorage.setItem('kds_gateway_device_tenant_id', 'mock-tenant');
    localStorage.setItem(
      'kds_settings',
      JSON.stringify({ state: { locationId: 'loc-mock' }, version: 0 })
    );
  });
  await page.route('**/api/backend/**', async (route) => {
    const url = route.request().url();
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
    if (url.includes('/bump')) {
      await opts.bumpGate;
      return route.fulfill(json(402, { ...EXPIRED_402, code: opts.bumpCode ?? EXPIRED_402.code }));
    }
    if (url.includes('/licence/status')) {
      return route.fulfill(json(200, { state: opts.statusExpired ? 'EXPIRED' : 'VALID' }));
    }
    if (url.includes('/kds/board')) {
      if (opts.boardFrozen?.on) return new Promise<void>(() => {});
      if (opts.boardRefused?.on)
        return route.fulfill(
          json(402, { ...EXPIRED_402, code: opts.boardCode ?? EXPIRED_402.code })
        );
      const item = {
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
      };
      return route.fulfill(
        json(200, {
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
              items: [item],
              readyItems: [],
            },
          ],
        })
      );
    }
    return route.fulfill(json(200, {}));
  });
}

test('istekla licenca (status EXPIRED, board 200): narudžba ostaje, pregled je obećan, baner je status', async ({
  page,
}, info) => {
  await mockExpiredKitchen(page, { statusExpired: true });
  await page.goto('/kuhinja/');
  await page.getByRole('link', { name: /Kuhinja/ }).click();

  await expect(page.getByRole('button', { name: 'Start stavku Gulaš' })).toBeVisible();
  await expect(banner(page)).toHaveText(READABLE_TEXT);
  await expect(banner(page)).toHaveAttribute('role', 'status');
  await expect(banner(page)).toHaveAttribute('aria-live', 'polite');
  if (info.project.name === '1920x1080') {
    await page.screenshot({ path: join(SHOTS, 'licenca-istekla-status.png') });
  }
});

test('istekla licenca (status EXPIRED, board 200): bump 402 prvo pomeri stavku, pa je vrati', async ({
  page,
}) => {
  let release!: () => void;
  const bumpGate = new Promise<void>((r) => (release = r));
  const boardFrozen = { on: false };
  await mockExpiredKitchen(page, { statusExpired: true, bumpGate, boardFrozen });
  await page.goto('/kuhinja/');
  await page.getByRole('link', { name: /Kuhinja/ }).click();
  await expect(page.getByText('Sto 4')).toBeVisible();
  // No later poll may restore "sent": the rollback seen below is the client's own.
  boardFrozen.on = true;

  await page.getByRole('button', { name: 'Start stavku Gulaš' }).click();
  // Optimistic: while the bump is in flight the item has moved on.
  await expect(page.getByRole('button', { name: 'Gotovo stavku Gulaš' })).toBeVisible();
  release();
  // Rollback: the refused bump puts the item back in "sent"; the lock text stays.
  await expect(page.getByRole('button', { name: 'Start stavku Gulaš' })).toBeVisible();
  await expect(banner(page)).toHaveText(READABLE_TEXT);
});

test('istekla licenca (402 na bump-u, status VALID): baner se pojavi tek posle odbijanja', async ({
  page,
}, info) => {
  await mockExpiredKitchen(page, { statusExpired: false });
  await page.goto('/kuhinja/');
  await page.getByRole('link', { name: /Kuhinja/ }).click();
  await expect(page.getByText('Sto 4')).toBeVisible();
  await expect(banner(page)).toHaveText('');

  await page.getByRole('button', { name: 'Start stavku Gulaš' }).click();
  await expect(banner(page)).toHaveText(READABLE_TEXT);
  // Rollback: the item is back to "sent" and still on the board.
  await expect(page.getByRole('button', { name: 'Start stavku Gulaš' })).toBeVisible();
  await expect(page.getByText('Sto 4')).toBeVisible();
  if (info.project.name === '1920x1080') {
    await page.screenshot({ path: join(SHOTS, 'licenca-istekla-402.png') });
  }
});

test('blokirana licenca (402 licence_blocked na bump-u): tabla nestaje i ne vraća se posle reload-a', async ({
  page,
}) => {
  // The cloud reports a blocked licence as EXPIRED in /licence/status; the 402 code is the precise one.
  const boardRefused = { on: false };
  await mockExpiredKitchen(page, {
    statusExpired: true,
    bumpCode: 'licence_blocked',
    boardRefused,
    boardCode: 'licence_blocked',
  });
  await page.goto('/kuhinja/');
  await page.getByRole('link', { name: /Kuhinja/ }).click();
  await expect(page.getByText('Sto 4')).toBeVisible(); // live load saves the snapshot

  await page.getByRole('button', { name: 'Start stavku Gulaš' }).click();
  await expect(banner(page)).toHaveText(BLOCKED_TEXT);
  await expect(page.getByText('Sto 4')).toBeHidden();
  // Only the banner speaks: no second message on the empty screen.
  await expect(page.getByText('Narudžbe trenutno nisu dostupne')).toBeHidden();
  // The saved copy is gone too, not merely hidden.
  const savedBoards = () =>
    page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('kds_board_cache:')));
  expect(await savedBoards()).toEqual([]);

  boardRefused.on = true;
  await page.reload();
  await expect(banner(page)).toHaveText(BLOCKED_TEXT);
  await expect(page.getByText('Sto 4')).toBeHidden();
  await expect(page.getByText(/Poslednje stanje/)).toBeHidden();
  expect(await savedBoards()).toEqual([]);
});

test('istekla licenca: 402 na čitanju boarda posle reload-a prikazuje sačuvano stanje bez obećanja', async ({
  page,
}, info) => {
  const boardRefused = { on: false };
  await mockExpiredKitchen(page, { statusExpired: false, boardRefused });
  await page.goto('/kuhinja/');
  await page.getByRole('link', { name: /Kuhinja/ }).click();
  await expect(page.getByText('Sto 4')).toBeVisible(); // live load saves the snapshot

  boardRefused.on = true;
  await page.reload();
  await expect(banner(page)).toHaveText(UNREAD_TEXT);
  await expect(page.getByText('Sto 4')).toBeVisible();
  await expect(page.getByText(/Poslednje stanje \d{2}:\d{2}.*Nije uživo/)).toBeVisible();
  if (info.project.name === '1920x1080') {
    await page.screenshot({ path: join(SHOTS, 'licenca-istekla-kes.png') });
  }
});
