import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '../pw';
import type { WebSocketRoute } from '@playwright/test';

// Mock layer only: credentials are invented, the gateway link (ticket + WebSocket) is faked here.
const SHOTS = join(dirname(fileURLToPath(import.meta.url)), '../screenshots');
mkdirSync(SHOTS, { recursive: true });

const iso = () => new Date().toISOString();
const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

test('pad veze: baner i zvučni prag, pa povratak na dugme Pokušaj ponovo', async ({
  page,
}, info) => {
  test.skip(info.project.name !== '1920x1080', 'screenshot se snima samo u 1920x1080');
  let gatewayUp = true;
  const sockets: WebSocketRoute[] = [];

  await page.addInitScript(() => {
    localStorage.setItem('kds_gateway_device_id', 'mock-device');
    localStorage.setItem('kds_gateway_device_credential', 'mock-credential-not-real');
    localStorage.setItem('kds_gateway_device_tenant_id', 'mock-tenant');
    localStorage.setItem(
      'kds_settings',
      JSON.stringify({ state: { locationId: 'loc-mock' }, version: 0 })
    );
  });
  await page.route('**/api/ws-ticket', (r) =>
    gatewayUp ? r.fulfill(json({ ticket: 'gw-ticket' })) : r.fulfill(json({}, 503))
  );
  await page.route('**/api/backend/**', (r) => {
    const url = r.request().url();
    if (url.includes('/auth/ws-ticket')) {
      return gatewayUp ? r.fulfill(json({ ticket: 'cloud-ticket' })) : r.fulfill(json({}, 503));
    }
    if (url.includes('/kds/stations')) {
      return r.fulfill(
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
            createdAt: iso(),
            updatedAt: iso(),
          },
        ])
      );
    }
    if (url.includes('/kds/board')) {
      // A working poll counts as a live link (Station linkUp), so an outage must fail it too.
      if (!gatewayUp) return r.fulfill(json({}, 503));
      return r.fulfill(json({ station: { id: 'st-1', code: 'KUH', name: 'Kuhinja' }, orders: [] }));
    }
    return r.fulfill(json({}));
  });
  await page.routeWebSocket('**/ws/kds**', (ws) => {
    if (!gatewayUp) return void ws.close();
    sockets.push(ws);
    // KdsGateway answers the first frame; that answer is what marks the board live.
    ws.onMessage(() => ws.send(JSON.stringify({ type: 'board:sync', payload: {} })));
  });

  await page.goto('/kuhinja/');
  await page.getByRole('link', { name: /Kuhinja/ }).click();
  await expect(page.getByText('Povezano', { exact: true })).toBeVisible();
  await expect(page.getByText('Veza sa serverom je prekinuta')).toHaveCount(0);

  // The gateway goes away: the socket drops and every reconnect (ticket) fails.
  gatewayUp = false;
  sockets.forEach((s) => void s.close());
  await expect(page.getByText('Bez veze', { exact: true })).toBeVisible();
  // The escalation appears after the 10 s threshold, not at once.
  const banner = page.getByRole('alert').filter({ hasText: 'Veza sa serverom je prekinuta' });
  await expect(banner).toBeVisible({ timeout: 20_000 });
  await page.screenshot({ path: join(SHOTS, 'connection-loss-banner-1920x1080.png') });

  // Flip and click back to back: a pending backoff timer must not heal the link first.
  const retry = banner.getByRole('button', { name: 'Pokušaj ponovo' });
  gatewayUp = true;
  await retry.click({ timeout: 2000 });
  await expect(page.getByText('Povezano', { exact: true })).toBeVisible();
  await expect(page.getByText('Veza sa serverom je prekinuta')).toHaveCount(0);
  await page.screenshot({ path: join(SHOTS, 'connection-restored-1920x1080.png') });
});
