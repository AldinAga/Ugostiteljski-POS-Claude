/**
 * Network-level stand-in for cloud-api, for the admin-web browser tests.
 *
 * Nothing here ships in the app: the browser still runs the real Next bundle and the real
 * `apiClient`; only the HTTP answers for /api/backend/* are produced here. There is no Postgres
 * or cloud-api in the test environment, so the stand-in keeps the state the real endpoints would
 * keep, and enforces the same state machine, so a screen that skips a step fails instead of
 * passing against a mock that accepts anything:
 *
 *   stock count   draft --start--> in_progress --complete--> completed --post--> posted
 *                 set-line only while in_progress (409 otherwise), start/complete/post answer 404
 *                 from the wrong state; the book quantity of a line is read from the stock level,
 *                 never from the client; post books (counted - system) into the stock level
 *                 (apps/cloud-api inventory.service.ts, setStockCountLine / postStockCount).
 *   storno limit  PUT bumps `version`; `appliedVersion` only moves when the test calls
 *                 `tillApplies()`, i.e. when the till pulls it (fiscal-settings.service.ts).
 *
 * Quantities are numeric strings, like the Postgres numeric columns the real API returns.
 */
import { test as base, expect, type Page, type Route } from '@playwright/test';

export const TENANT_ID = 'tenant-e2e';
export const LOCATION_ID = 'loc-e2e';
export const WAREHOUSE_ID = 'wh-e2e';
export const PRODUCTS = {
  coffee: { id: 'prod-coffee', name: 'Kafa u zrnu 1 kg', onHand: '10.000000' },
  milk: { id: 'prod-milk', name: 'Mleko 1 l', onHand: '5.000000' },
} as const;

type CountStatus = 'draft' | 'in_progress' | 'completed' | 'posted';
interface CountLine {
  id: string;
  inventoryProductId: string;
  systemQuantity: string;
  countedQuantity: string;
  variance: string;
}
interface Count {
  id: string;
  tenantId: string;
  warehouseId: string;
  status: CountStatus;
  createdAt: string;
  updatedAt: string;
  lines: CountLine[];
}
interface Threshold {
  locationId: string;
  thresholdMinor: number;
  version: number;
  appliedVersion: number | null;
  appliedThresholdMinor: number | null;
  appliedAt: string | null;
  updatedAt: string | null;
  updatedBy: string | null;
}

export class Backend {
  /** "METHOD /path" of every request that was answered, in order (query string stripped). */
  readonly calls: string[] = [];
  /** Requests nobody modelled; every spec asserts this stays empty. */
  readonly unhandled: string[] = [];
  readonly onHand = new Map<string, string>(
    Object.values(PRODUCTS).map((p) => [p.id, p.onHand] as [string, string])
  );
  readonly counts: Count[] = [];
  threshold: Threshold | null = null;
  /** GET /analytics/cogs-margin answer, chosen per test; mirrors cogs-margin.service.ts (money as strings). */
  cogsAnswer: (q: URLSearchParams) => { status: number; body: unknown } = () => ({
    status: 500,
    body: { message: 'no cogs scenario set' },
  });
  /** Query string of every cogs-margin request, in order. */
  readonly cogsQueries: URLSearchParams[] = [];
  /** GET /catalog/products rows (schema.products shape, refundDisposition a plain enum string). */
  readonly products: Array<Record<string, unknown>> = [];
  /** Body of every POST /catalog/products and PUT /catalog/products/:id, in order. */
  readonly productWrites: Array<{ method: string; path: string; body: Record<string, unknown> }> =
    [];

  /** GET /orders/:id and /orders/:id/item-balances answers, chosen per test (cloud-api order.controller.ts). */
  orderAnswer: (id: string) => { status: number; body: unknown } = () => ({
    status: 500,
    body: { message: 'no order scenario set' },
  });
  balancesAnswer: (id: string) => { status: number; body: unknown } = () => ({
    status: 500,
    body: { message: 'no balances scenario set' },
  });

  /** GET /modules and GET /licence/status answers, chosen per test (hooks/useModules.ts, useLicenceStatus.ts). */
  modulesAnswer: () => { status: number; body: unknown } = () => ({
    status: 500,
    body: { message: 'no modules scenario set' },
  });
  licenceAnswer: () => { status: number; body: unknown } = () => ({
    status: 500,
    body: { message: 'no licence scenario set' },
  });

  /**
   * Screen sweeps (screens-375.spec.ts) only look at layout: with this on, an unmodelled GET answers an
   * empty list instead of failing the test. Writes stay strict.
   */
  lenientReads = false;

  /** Non-null: GET /auth/me answers this status (e.g. 403 when the entitlement withholds a module). */
  authMeFailure: number | null = null;

  /** The till pulled the requested value (gateway sync): appliedVersion catches up. */
  tillApplies() {
    if (this.threshold) {
      this.threshold.appliedVersion = this.threshold.version;
      this.threshold.appliedThresholdMinor = this.threshold.thresholdMinor;
      this.threshold.appliedAt = new Date().toISOString();
    }
  }

  callsTo(prefix: string) {
    return this.calls.filter((c) => c.includes(prefix));
  }

  async handle(route: Route) {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^\/api\/backend/, '');
    const method = req.method();
    this.calls.push(`${method} ${path}`);
    const body = req.postDataJSON?.() as Record<string, unknown> | null;
    const json = (status: number, data: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    const fail = (status: number, message: string) => json(status, { message });
    const now = new Date().toISOString();

    if (path === '/auth/me') {
      if (this.authMeFailure !== null) return fail(this.authMeFailure, 'Forbidden');
      return json(200, {
        id: 'emp-e2e',
        firstName: 'Test',
        lastName: 'Vlasnik',
        email: 'owner@e2e.test',
        tenantId: TENANT_ID,
        permissions: [
          'inventory.adjustment.create',
          'settings.manage',
          'analytics.reports.view',
          'orders.read',
          'catalog.manage',
          'tenancy.modules.manage',
        ],
        csrfToken: 'csrf-e2e',
        tenant: { isDemo: true },
      });
    }
    if (path.startsWith('/tenants/')) {
      return json(200, { id: TENANT_ID, name: 'E2E restoran', isActive: true });
    }
    // Postavke also renders the delivery section for settings.manage; no platform is connected.
    if (path === '/delivery/settings') return json(200, []);
    if (path === '/locations') {
      return json(200, [
        { id: LOCATION_ID, tenantId: TENANT_ID, name: 'Centar', code: 'CEN', isActive: true },
      ]);
    }

    // ---- licence screens ----
    if (path === '/modules' && method === 'GET') {
      const a = this.modulesAnswer();
      return json(a.status, a.body);
    }
    if (path === '/licence/status' && method === 'GET') {
      const a = this.licenceAnswer();
      return json(a.status, a.body);
    }

    // ---- orders (receipt detail) ----
    const om = path.match(/^\/orders\/([^/]+)(\/item-balances)?$/);
    if (om && method === 'GET') {
      const a = om[2] ? this.balancesAnswer(om[1]) : this.orderAnswer(om[1]);
      return json(a.status, a.body);
    }

    // ---- analytics ----
    if (path === '/analytics/payments/by-method') return json(200, { rows: [] });
    if (path === '/analytics/sales/daily') return json(200, { rows: [] });
    if (path === '/analytics/cogs-margin' && method === 'GET') {
      this.cogsQueries.push(url.searchParams);
      // Same required inputs as CogsMarginQueryDto: locationId and a known groupBy.
      if (url.searchParams.get('locationId') !== LOCATION_ID) return fail(400, 'locationId');
      if (
        !['product', 'cash-session', 'location', 'period'].includes(
          url.searchParams.get('groupBy') ?? ''
        )
      )
        return fail(400, 'groupBy');
      const a = this.cogsAnswer(url.searchParams);
      return json(a.status, a.body);
    }

    // ---- catalog (CreateProductDto / UpdateProductDto: refundDisposition is written_off | restocked) ----
    if (path === '/catalog/categories' && method === 'GET') return json(200, []);
    if (path === '/catalog/modifier-groups' && method === 'GET') return json(200, []);
    if (path === '/catalog/products' && method === 'GET') {
      return json(200, { data: this.products, meta: { total: this.products.length } });
    }
    if (path === '/catalog/products' && method === 'POST') {
      if (body?.refundDisposition && !REFUND.includes(String(body.refundDisposition)))
        return fail(400, 'refundDisposition');
      this.productWrites.push({ method, path, body: body ?? {} });
      const created = { ...productRow(`prod-new-${this.products.length + 1}`), ...body };
      this.products.push(created);
      return json(201, created);
    }
    const pm = path.match(/^\/catalog\/products\/([^/]+)$/);
    if (pm && method === 'PUT') {
      const row = this.products.find((p) => p.id === pm[1]);
      if (!row) return fail(404, 'Product not found');
      if (body?.refundDisposition && !REFUND.includes(String(body.refundDisposition)))
        return fail(400, 'refundDisposition');
      this.productWrites.push({ method, path, body: body ?? {} });
      Object.assign(row, body);
      return json(200, row);
    }

    // ---- fiscal: storno approval threshold ----
    if (path === '/fiscal/storno-approval-threshold') {
      if (method === 'GET') return json(200, this.thresholdView());
      if (method === 'PUT') {
        const minor = Number(body?.thresholdMinor);
        if (!Number.isInteger(minor) || minor < 0) return fail(400, 'thresholdMinor invalid');
        const prev = this.threshold;
        this.threshold = {
          locationId: LOCATION_ID,
          thresholdMinor: minor,
          version: (prev?.version ?? 0) + 1,
          appliedVersion: prev?.appliedVersion ?? null,
          appliedThresholdMinor: prev?.appliedThresholdMinor ?? null,
          appliedAt: prev?.appliedAt ?? null,
          updatedAt: now,
          updatedBy: 'emp-e2e',
        };
        return json(200, this.thresholdView());
      }
    }

    // ---- inventory ----
    if (path === '/inventory/warehouses') {
      return json(200, [
        {
          id: WAREHOUSE_ID,
          tenantId: TENANT_ID,
          name: 'Glavni magacin',
          code: 'GM',
          type: 'storage',
          address: {},
          isActive: true,
          createdAt: now,
          updatedAt: now,
        },
      ]);
    }
    if (path === '/inventory/stock-levels') {
      return json(
        200,
        Object.values(PRODUCTS).map((p) => ({
          inventoryProductId: p.id,
          name: p.name,
          sku: null,
          unitOfMeasureId: 'uom-e2e',
          isActive: true,
          reorderLevel: null,
          onHand: this.onHand.get(p.id),
          averageCostMinor: null,
        }))
      );
    }
    if (
      ['/inventory/purchase-orders', '/inventory/suppliers', '/inventory/stock-receipts'].includes(
        path
      )
    ) {
      return json(200, []);
    }
    if (path === '/inventory/products') return json(200, { data: [], total: 0 });

    if (path === '/inventory/stock-counts') {
      if (method === 'GET')
        return json(
          200,
          this.counts.map(({ lines: _l, ...c }) => c)
        );
      if (method === 'POST') {
        if (body?.warehouseId !== WAREHOUSE_ID) return fail(404, 'Warehouse not found');
        const count: Count = {
          id: `count-${this.counts.length + 1}`,
          tenantId: TENANT_ID,
          warehouseId: WAREHOUSE_ID,
          status: 'draft',
          createdAt: now,
          updatedAt: now,
          lines: [],
        };
        this.counts.push(count);
        return json(201, this.header(count));
      }
    }
    const m = path.match(
      /^\/inventory\/stock-counts\/([^/]+)(?:\/(start|set-line|complete|post))?$/
    );
    if (m) {
      const count = this.counts.find((c) => c.id === m[1]);
      if (!count) return fail(404, 'Stock count not found');
      const action = m[2];
      if (!action && method === 'GET') {
        return json(200, {
          ...this.header(count),
          lines: count.lines.map((l) => ({ ...l, name: nameOf(l.inventoryProductId), sku: null })),
        });
      }
      if (method === 'PATCH') {
        if (action === 'start') {
          if (count.status !== 'draft')
            return fail(404, 'Stock count not found or cannot be started');
          count.status = 'in_progress';
          return json(200, this.header(count));
        }
        if (action === 'set-line') {
          if (count.status !== 'in_progress') return fail(409, 'Stock count is not in progress');
          const id = String(body?.inventoryProductId);
          const counted = Number(body?.countedQuantity);
          if (!this.onHand.has(id)) return fail(404, 'Inventory product not found');
          if (!Number.isFinite(counted) || counted < 0) return fail(400, 'countedQuantity invalid');
          // Book quantity is the level's, never the client's.
          const system = this.onHand.get(id) as string;
          const line: CountLine = {
            id: `line-${id}`,
            inventoryProductId: id,
            systemQuantity: system,
            countedQuantity: counted.toFixed(6),
            variance: (counted - Number(system)).toFixed(6),
          };
          count.lines = [...count.lines.filter((l) => l.inventoryProductId !== id), line];
          return json(200, line);
        }
        if (action === 'complete') {
          if (count.status !== 'in_progress')
            return fail(404, 'Stock count not found or cannot be completed');
          count.status = 'completed';
          return json(200, this.header(count));
        }
        if (action === 'post') {
          if (count.status !== 'completed')
            return fail(404, 'Stock count not found or cannot be posted');
          count.status = 'posted';
          for (const l of count.lines) {
            this.onHand.set(
              l.inventoryProductId,
              (Number(l.systemQuantity) + Number(l.variance)).toFixed(6)
            );
          }
          return json(200, this.header(count));
        }
      }
    }

    if (this.lenientReads && method === 'GET') return json(200, []);
    this.unhandled.push(`${method} ${path}`);
    return fail(404, `E2E backend does not model ${method} ${path}`);
  }

  private header({ lines: _lines, ...c }: Count) {
    return c;
  }

  private thresholdView(): Threshold {
    return (
      this.threshold ?? {
        locationId: LOCATION_ID,
        thresholdMinor: 0,
        version: 0,
        appliedVersion: null,
        appliedThresholdMinor: null,
        appliedAt: null,
        updatedAt: null,
        updatedBy: null,
      }
    );
  }
}

const REFUND = ['written_off', 'restocked'];

export function productRow(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    tenantId: TENANT_ID,
    categoryId: null,
    taxProfileId: null,
    sku: null,
    barcode: null,
    name: 'Voda',
    description: null,
    status: 'active',
    basePriceMinor: 200,
    currency: 'RSD',
    isSoldByWeight: false,
    kitchenStation: null,
    refundDisposition: 'written_off',
    preparationMinutes: null,
    allergens: [],
    tags: [],
    imageUrl: null,
    displayOrder: 0,
    metadata: {},
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

function nameOf(productId: string) {
  return Object.values(PRODUCTS).find((p) => p.id === productId)?.name ?? productId;
}

export type Theme = 'light' | 'dark';

/** Pins the stored theme (lib/theme.ts reads localStorage "theme") before any page script runs. */
export async function useTheme(page: Page, theme: Theme) {
  await page.addInitScript((t) => window.localStorage.setItem('theme', t), theme);
}

export const test = base.extend<{ backend: Backend }>({
  backend: [
    async ({ page }, use) => {
      const backend = new Backend();
      // Every /api/* request of the page is answered here and none is ever continued to a server, so
      // the same suite is safe against a staging build (E2E_BASE_URL). Anything outside /api/backend
      // is aborted and recorded as unhandled, which fails the test below.
      await page.route('**/api/**', (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname.startsWith('/api/backend/')) return backend.handle(route);
        backend.unhandled.push(`${route.request().method()} ${pathname}`);
        return route.abort();
      });
      await use(backend);
      expect(backend.unhandled, 'requests the E2E backend does not model').toEqual([]);
    },
    // auto: even a test that never names `backend` cannot reach a real server.
    { auto: true },
  ],
});
export { expect };
