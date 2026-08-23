import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Guards against re-introducing calls to cloud-api routes that do not exist.
 *
 * The audited failures were all "the client calls a URL nobody implemented",
 * which unit-testing a single module can't catch. This scans the whole source
 * tree instead. Comments are stripped first so the explanatory doc-comments
 * that *name* the dead routes don't trip it.
 */

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [full] : [];
  });
}

function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const files = sourceFiles(SRC).map((path) => ({
  path,
  code: stripComments(readFileSync(path, 'utf8')),
}));

describe('cloud-api route contract', () => {
  it('finds source files to scan', () => {
    expect(files.length).toBeGreaterThan(5);
  });

  // Routes verified absent from apps/cloud-api's controllers.
  it.each([
    ['/auth/refresh', 'no refresh-token flow exists server-side'],
    ['/auth/logout', 'no server-side token revocation exists'],
    ['/auth/password-reset', 'no password-reset flow exists'],
    ['/auth/push-token', 'real route is POST /notifications/push-tokens'],
  ])('never calls %s (%s)', (route) => {
    const offenders = files.filter((f) => f.code.includes(route)).map((f) => f.path);
    expect(offenders).toEqual([]);
  });

  it('registers push tokens against the real notifications route', () => {
    const hook = files.find((f) => f.path.endsWith('usePushNotifications.ts'));
    expect(hook).toBeDefined();
    expect(hook!.code).toContain("'/notifications/push-tokens'");
  });

  // -------------------------------------------------------------------------
  // Routes added for the Alerts / Reports / Inventory screens. Each string
  // below was read off a real controller before being called:
  //   notifications.controller.ts  GET /notifications, PATCH /notifications/:id/ack
  //   analytics.controller.ts      GET /analytics/sales/{daily,by-item,by-employee}
  //   inventory.controller.ts      GET /inventory/{reorder-report,warehouses}
  // -------------------------------------------------------------------------

  const allCode = () => files.map((f) => f.code).join('\n');

  it.each([
    ['/notifications', 'notificationsApi.ts'],
    ['/analytics/sales/daily', 'analyticsApi.ts'],
    ['/analytics/sales/by-item', 'analyticsApi.ts'],
    ['/analytics/sales/by-employee', 'analyticsApi.ts'],
    ['/inventory/reorder-report', 'inventoryApi.ts'],
    ['/inventory/warehouses', 'inventoryApi.ts'],
  ])('calls %s from %s', (route, file) => {
    const module = files.find((f) => f.path.endsWith(file));
    expect(module, `${file} should exist`).toBeDefined();
    expect(module!.code).toContain(route);
  });

  // Plausible-looking routes that do NOT exist on any cloud-api controller.
  // Each is a shape a future author might reasonably guess at.
  it.each([
    ['/notifications/ack-all', 'no bulk-acknowledge route exists'],
    ['/notifications/unread-count', 'no unread-count route exists'],
    ['/analytics/sales/summary', 'no summary route exists; aggregate client-side from /daily'],
    ['/analytics/kds', 'KDS analytics (EPIC-611) is not implemented server-side'],
    ['/inventory/low-stock', 'the real route is /inventory/reorder-report'],
    ['/inventory/levels', 'no flat levels route exists on InventoryController'],
    ['/owner/alerts', 'alerts live under /notifications, not /owner'],
  ])('never calls %s (%s)', (route) => {
    const offenders = files.filter((f) => f.code.includes(route)).map((f) => f.path);
    expect(offenders).toEqual([]);
  });

  it('acknowledges notifications via the delivery-scoped ack route', () => {
    const module = files.find((f) => f.path.endsWith('notificationsApi.ts'));
    expect(module).toBeDefined();
    expect(module!.code).toMatch(/\/notifications\/\$\{deliveryId\}\/ack/);
  });

  it('sends the tenant context cloud-api’s global TenancyGuard requires', () => {
    // TenancyGuard runs before the JWT guard and 403s any request without a
    // tenant in the header/query/body; there is no middleware deriving it from
    // the bearer token. Losing this header breaks every authenticated screen.
    const client = files.find((f) => /api[\\/]client\.ts$/.test(f.path));
    expect(client).toBeDefined();
    expect(client!.code).toContain('x-tenant-id');
  });

  it('passes tenantId as a query param to the inventory controller', () => {
    // InventoryController reads @Query('tenantId') explicitly rather than
    // request.tenantId, so the header alone is not enough there.
    const module = files.find((f) => f.path.endsWith('inventoryApi.ts'));
    expect(module).toBeDefined();
    expect(module!.code).toContain('tenantId');
  });

  it('does not reintroduce "u razvoju" placeholder tiles on the dashboard', () => {
    const dashboard = files.find((f) => f.path.endsWith('DashboardScreen.tsx'));
    expect(dashboard).toBeDefined();
    expect(dashboard!.code).not.toContain('u razvoju');
  });

  it('does not hardcode an app version string in the settings screen', () => {
    const settings = files.find((f) => f.path.endsWith('SettingsScreen.tsx'));
    expect(settings).toBeDefined();
    expect(settings!.code).not.toContain('Phase 0');
    expect(settings!.code).toContain('appVersionLabel');
  });

  it('renders money from minor units rather than dividing by 100 inline', () => {
    // Phase 6 §37: analytics money fields are integer minor units.
    const screens = files.filter((f) =>
      /screens[\\/](Reports|Inventory|Alerts)Screen/.test(f.path)
    );
    expect(screens.length).toBe(3);
    for (const screen of screens) {
      expect(screen.code, `${screen.path} should not divide money inline`).not.toMatch(
        /Minor\s*\/\s*100/
      );
    }
    expect(allCode()).toContain('formatMinor');
  });
});
