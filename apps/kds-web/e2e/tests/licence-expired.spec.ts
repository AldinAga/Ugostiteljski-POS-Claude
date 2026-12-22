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
const LOCK_TEXT = 'Licenca je istekla: pregled radi, nove narudžbe ne. Obratite se podršci.';
const EXPIRED_402 = {
  statusCode: 402,
  message: 'Subscription expired',
  code: 'subscription_expired',
};

async function mockExpiredKitchen(
  page: Page,
  opts: { statusExpired: boolean; boardRefused?: { on: boolean } }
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
  await page.route('**/api/backend/**', (route) => {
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
    if (url.includes('/bump')) return route.fulfill(json(402, EXPIRED_402));
    if (url.includes('/licence/status')) {
      return route.fulfill(json(200, { state: opts.statusExpired ? 'EXPIRED' : 'VALID' }));
    }
    if (url.includes('/kds/board')) {
      if (opts.boardRefused?.on) return route.fulfill(json(402, EXPIRED_402));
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

test('istekla licenca (status EXPIRED): narudžba ostaje, baner je role=alert', async ({
  page,
}, info) => {
  await mockExpiredKitchen(page, { statusExpired: true });
  await page.goto('/kuhinja/');
  await page.getByRole('link', { name: /Kuhinja/ }).click();

  await expect(page.getByRole('button', { name: 'Start stavku Gulaš' })).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: LOCK_TEXT })).toBeVisible();
  if (info.project.name === '1920x1080') {
    await page.screenshot({ path: join(SHOTS, 'licenca-istekla-status.png') });
  }
});

test('istekla licenca (status EXPIRED, board 200): bump 402 vraća stavku i baner ostaje', async ({
  page,
}) => {
  await mockExpiredKitchen(page, { statusExpired: true });
  await page.goto('/kuhinja/');
  await page.getByRole('link', { name: /Kuhinja/ }).click();
  await expect(page.getByText('Sto 4')).toBeVisible();

  await page.getByRole('button', { name: 'Start stavku Gulaš' }).click();
  // Rollback: the refused bump leaves the item in "sent"; the lock text stays.
  await expect(page.getByRole('button', { name: 'Start stavku Gulaš' })).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: LOCK_TEXT })).toBeVisible();
});

test('istekla licenca (402): akcija odbijena, jasna poruka, narudžba ostaje', async ({
  page,
}, info) => {
  await mockExpiredKitchen(page, { statusExpired: false });
  await page.goto('/kuhinja/');
  await page.getByRole('link', { name: /Kuhinja/ }).click();

  await page.getByRole('button', { name: 'Start stavku Gulaš' }).click();
  await expect(page.getByRole('alert').filter({ hasText: LOCK_TEXT })).toBeVisible();
  // Rollback: the item is back to "sent" and still on the board.
  await expect(page.getByRole('button', { name: 'Start stavku Gulaš' })).toBeVisible();
  await expect(page.getByText('Sto 4')).toBeVisible();
  if (info.project.name === '1920x1080') {
    await page.screenshot({ path: join(SHOTS, 'licenca-istekla-402.png') });
  }
});

test('istekla licenca: 402 na čitanju boarda posle reload-a prikazuje sačuvano stanje', async ({
  page,
}, info) => {
  const boardRefused = { on: false };
  await mockExpiredKitchen(page, { statusExpired: false, boardRefused });
  await page.goto('/kuhinja/');
  await page.getByRole('link', { name: /Kuhinja/ }).click();
  await expect(page.getByText('Sto 4')).toBeVisible(); // live load saves the snapshot

  boardRefused.on = true;
  await page.reload();
  await expect(page.getByRole('alert').filter({ hasText: LOCK_TEXT })).toBeVisible();
  await expect(page.getByText('Sto 4')).toBeVisible();
  await expect(page.getByText(/Poslednje stanje \d{2}:\d{2}.*Nije uživo/)).toBeVisible();
  if (info.project.name === '1920x1080') {
    await page.screenshot({ path: join(SHOTS, 'licenca-istekla-kes.png') });
  }
});
