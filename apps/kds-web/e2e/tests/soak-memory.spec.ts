import { expect, test } from '../pw';
import type { WebSocketRoute } from '@playwright/test';

// Manual measurement, not a CI gate: 200 link drops on the station screen against the same mock
// backend as connection-loss.spec.ts, with the JS heap sampled after a forced GC. Run with
// KDS_SOAK=1; it takes about 12 minutes because every reconnect waits out the real 3 s backoff.
const iso = () => new Date().toISOString();
const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});
const CYCLES = 200;

test('200 prekida veze: heap, listeneri i DOM posle GC', async ({ page, context }, info) => {
  test.skip(!process.env.KDS_SOAK, 'merenje se pokreće ručno sa KDS_SOAK=1');
  test.skip(info.project.name !== '1920x1080', 'jedan viewport je dovoljan');
  test.setTimeout(30 * 60_000);
  const sockets: WebSocketRoute[] = [];
  let boardReads = 0;

  await page.addInitScript(() => {
    localStorage.setItem('kds_gateway_device_id', 'mock-device');
    localStorage.setItem('kds_gateway_device_credential', 'mock-credential-not-real');
    localStorage.setItem('kds_gateway_device_tenant_id', 'mock-tenant');
    localStorage.setItem(
      'kds_settings',
      JSON.stringify({ state: { locationId: 'loc-mock' }, version: 0 })
    );
  });
  await page.route('**/api/ws-ticket', (r) => r.fulfill(json({ ticket: 'gw-ticket' })));
  await page.route('**/api/backend/**', (r) => {
    const url = r.request().url();
    if (url.includes('/auth/ws-ticket')) return r.fulfill(json({ ticket: 'cloud-ticket' }));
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
      boardReads += 1;
      return r.fulfill(json({ station: { id: 'st-1', code: 'KUH', name: 'Kuhinja' }, orders: [] }));
    }
    return r.fulfill(json({}));
  });
  await page.routeWebSocket('**/ws/kds**', (ws) => {
    sockets.push(ws);
    ws.onMessage(() => ws.send(JSON.stringify({ type: 'board:sync', payload: {} })));
  });

  await page.goto('/kuhinja/');
  await page.getByRole('link', { name: /Kuhinja/ }).click();
  await expect(page.getByText('Povezano', { exact: true })).toBeVisible();

  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  const sample = async (cycle: number) => {
    await cdp.send('HeapProfiler.collectGarbage');
    const { metrics } = await cdp.send('Performance.getMetrics');
    const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
    return {
      cycle,
      heapMB: +(m.JSHeapUsedSize! / 1024 / 1024).toFixed(2),
      listeners: m.JSEventListeners,
      nodes: m.Nodes,
      sockets: sockets.length,
      boardReads,
    };
  };

  const samples = [await sample(0)];
  for (let i = 1; i <= CYCLES; i++) {
    const before = sockets.length;
    // The link drops: emulated offline, and the server side of the socket goes away (offline
    // emulation alone may leave a routed socket open, then only the poll would be measured).
    await context.setOffline(true);
    sockets.at(-1)!.close();
    await expect(page.getByText('Bez veze', { exact: true })).toBeVisible();
    await context.setOffline(false);
    await expect.poll(() => sockets.length, { timeout: 60_000 }).toBe(before + 1);
    await expect(page.getByText('Povezano', { exact: true })).toBeVisible();
    if (i % 50 === 0) samples.push(await sample(i));
  }
  console.info('[soak-memory]', JSON.stringify(samples));
  // One socket per drop, never a second one next to it.
  expect(sockets.length).toBe(CYCLES + 1);
});
