import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '../pw';
import type { Page } from '@playwright/test';

// Mock layer only: the credentials below are invented, every /api call is answered here.
const SHOTS = join(dirname(fileURLToPath(import.meta.url)), '../../../../docs/test-guides/kds-e2e');
mkdirSync(SHOTS, { recursive: true });

type Status = 'sent' | 'preparing' | 'ready';
const iso = (minAgo: number) => new Date(Date.now() - minAgo * 60000).toISOString();

async function mockKitchen(page: Page) {
  const state = { status: 'sent' as Status, bumps: [] as string[] };
  await page.addInitScript(() => {
    localStorage.setItem('kds_gateway_device_id', 'mock-device');
    localStorage.setItem('kds_gateway_device_credential', 'mock-credential-not-real');
    localStorage.setItem('kds_gateway_device_tenant_id', 'mock-tenant');
    localStorage.setItem(
      'kds_settings',
      JSON.stringify({ state: { locationId: 'loc-mock' }, version: 0 })
    );
  });
  const json = (body: unknown) => ({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
  await page.route('**/api/backend/**', (route) => {
    const url = route.request().url();
    if (url.includes('/kds/stations')) {
      return route.fulfill(
        json([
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
      state.status = (route.request().postDataJSON() as { toStatus: Status }).toStatus;
      state.bumps.push(state.status);
      return route.fulfill(json({}));
    }
    if (url.includes('/kds/board')) {
      const item = {
        id: 'it-1',
        productName: 'Gulaš',
        variantName: null,
        quantity: 2,
        kitchenStation: 'KUH',
        note: null,
        seatNumber: null,
        course: null,
        displayOrder: 1,
        sentAt: iso(3),
        elapsedSeconds: 180,
        slaState: 'ok',
        modifiers: [],
      };
      const order = {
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
        items: state.status === 'ready' ? [] : [{ ...item, status: state.status }],
        readyItems: state.status === 'ready' ? [{ ...item, status: 'ready', readyAt: iso(0) }] : [],
      };
      return route.fulfill(
        json({ station: { id: 'st-1', code: 'KUH', name: 'Kuhinja' }, orders: [order] })
      );
    }
    if (url.includes('/kds/expo')) {
      const ready = state.status === 'ready';
      return route.fulfill(
        json({
          orders: [
            {
              orderId: 'o1',
              orderNumber: '12',
              status: 'sent',
              tableId: 't4',
              tableName: 'Sto 4',
              areaName: 'Bašta',
              stations: [
                {
                  stationId: 'st-1',
                  stationCode: 'KUH',
                  stationName: 'Kuhinja',
                  status: ready ? 'ready' : 'preparing',
                  ticketCount: 1,
                  oldestQueuedAt: iso(3),
                  readyAt: ready ? iso(0) : null,
                },
              ],
              overallState: ready ? 'READY' : 'IN_PROGRESS',
              allReady: ready,
              oldestQueuedAt: iso(3),
              allReadyAt: ready ? iso(0) : null,
            },
          ],
        })
      );
    }
    return route.fulfill(json({}));
  });
  return state;
}

test('prijava: nespojen ekran traži odobrenje i prikazuje broj za proveru', async ({
  page,
}, info) => {
  await page.route('**/api/pairing/requests**', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            requestId: 'r1',
            secret: 'mock-secret',
            verificationCode: '123456',
            expiresAt: new Date(Date.now() + 600000).toISOString(),
          }),
        })
      : route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'pending',
            verificationCode: '123456',
            expiresAt: new Date(Date.now() + 600000).toISOString(),
          }),
        })
  );
  await page.goto('/kuhinja/login');
  await expect(page.getByRole('heading', { name: 'Čeka odobrenje' })).toBeVisible();
  await expect(page.getByText('Broj za proveru')).toBeVisible();
  await page.screenshot({ path: join(SHOTS, `1-prijava-${info.project.name}.png`) });
});

test('kuhinja: stanica, Start, Gotovo, pa Expo pokazuje Spremno', async ({ page }, info) => {
  const state = await mockKitchen(page);
  const shot = (n: string) =>
    page.screenshot({ path: join(SHOTS, `${n}-${info.project.name}.png`) });

  await page.goto('/kuhinja/');
  await expect(page.getByRole('heading', { name: 'Izaberite stanicu' })).toBeVisible();
  await shot('2-stanice');
  await page.getByRole('link', { name: /Kuhinja/ }).click();

  await page.getByRole('button', { name: 'Start stavku Gulaš' }).click();
  await page.getByRole('button', { name: 'Gotovo stavku Gulaš' }).click();
  await expect(page.getByRole('button', { name: 'Recall stavku Gulaš' })).toBeVisible();
  expect(state.bumps).toEqual(['preparing', 'ready']);
  await shot('3-stanica-gotovo');

  await page.goto('/kuhinja/expo');
  await expect(page.getByRole('heading', { name: 'Sto 4' })).toBeVisible();
  await expect(page.getByRole('listitem').filter({ hasText: 'Kuhinja' })).toContainText('Spremno');
  await shot('4-expo-spremno');
});
