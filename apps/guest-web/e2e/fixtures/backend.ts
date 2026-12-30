/**
 * Network-level stand-in for cloud-api, for the guest-web browser tests.
 *
 * Nothing here ships in the app: the browser runs the real Vite bundle and the real `apiClient`;
 * only the HTTP answers for /api/backend/* are produced here. The stand-in keeps the state and
 * the rules the real endpoints keep (apps/cloud-api guest + order modules), so a screen that skips
 * a step or sends the wrong thing fails instead of passing against a mock that accepts anything:
 *
 *   QR token      POST /guest/session: known token -> scoped session for ITS table, unknown -> 404.
 *   table scope   every other call needs that session's Bearer token. An order can only be created
 *                 for the session's own table, and only its owner may read its status (404 for
 *                 anybody else's order, like GuestService does). `lockedTables` answer 403 on
 *                 create, the "waiter has taken the table over" case.
 *   order         create (Idempotency-Key required) -> add items (server reprices from the catalog,
 *                 required modifier groups enforced) -> send-to-kitchen (Idempotency-Key required,
 *                 needs at least one item). Status is derived from the lines, which only the
 *                 kitchen moves: tests call `kitchen('preparing' | 'ready')`.
 */
import { test as base, expect, type Page, type Route } from '@playwright/test';

export const TOKENS = {
  table12: 'qr-token-table-12',
  locked: 'qr-token-table-locked',
} as const;

interface Modifier {
  id: string;
  name: string;
  priceDeltaMinor: number;
  isDefault: boolean;
  displayOrder: number;
}
interface Group {
  id: string;
  name: string;
  minSelect: number;
  maxSelect: number | null;
  isRequired: boolean;
  displayOrder: number;
  modifiers: Modifier[];
}

const mod = (id: string, name: string, priceDeltaMinor: number, order: number, isDefault = false) =>
  ({ id, name, priceDeltaMinor, isDefault, displayOrder: order }) satisfies Modifier;

export const CATEGORIES = [
  { id: 'cat-drinks', name: 'Napici', displayOrder: 1, color: null, icon: null, isActive: true },
  { id: 'cat-food', name: 'Hrana', displayOrder: 2, color: null, icon: null, isActive: true },
];

const SIZE: Group = {
  id: 'grp-size',
  name: 'Veličina',
  minSelect: 1,
  maxSelect: 1,
  isRequired: true,
  displayOrder: 1,
  modifiers: [mod('mod-small', 'Mala', 0, 1, true), mod('mod-large', 'Velika', 5000, 2)],
};
const EXTRAS: Group = {
  id: 'grp-extras',
  name: 'Dodaci',
  minSelect: 0,
  maxSelect: 2,
  isRequired: false,
  displayOrder: 2,
  modifiers: [mod('mod-cream', 'Šlag', 3000, 1), mod('mod-milk', 'Mleko', 2000, 2)],
};

export const PRODUCTS = [
  {
    id: 'prod-espresso',
    categoryId: 'cat-drinks',
    name: 'Espresso',
    basePriceMinor: 20000,
    currency: 'RSD',
    isActive: true,
    displayOrder: 1,
    imageUrl: null,
    modifierGroups: [SIZE, EXTRAS],
  },
  {
    id: 'prod-lemonade',
    categoryId: 'cat-drinks',
    name: 'Domaća limunada',
    basePriceMinor: 35000,
    currency: 'RSD',
    isActive: true,
    displayOrder: 2,
    imageUrl: null,
    modifierGroups: [],
  },
  {
    id: 'prod-burger',
    categoryId: 'cat-food',
    name: 'Pljeskavica',
    basePriceMinor: 90000,
    currency: 'RSD',
    isActive: true,
    displayOrder: 1,
    imageUrl: null,
    modifierGroups: [],
  },
];

type LineStatus = 'sent' | 'preparing' | 'ready';
interface Line {
  productId: string;
  quantity: number;
  clientUnitPriceMinor: number;
  serverUnitPriceMinor: number;
  modifierIds: string[];
  note: string | null;
  status: LineStatus;
}
export interface Order {
  id: string;
  accessToken: string;
  tableId: string;
  status: 'draft' | 'sent';
  lines: Line[];
}

interface Session {
  accessToken: string;
  tenantId: string;
  locationId: string;
  currency: string;
  tableId: string;
  tableLabel: string;
  employeeId: string;
  branding: { tenantName: string };
  isDemo: boolean;
}

export class Backend {
  /** "METHOD /path" of every request that was answered, in order (query string stripped). */
  readonly calls: string[] = [];
  /** Requests nobody modelled; every spec asserts this stays empty. */
  readonly unhandled: string[] = [];
  readonly orders: Order[] = [];
  /** Tables whose orders a till has taken over: POST /orders answers 403. */
  readonly lockedTables = new Set<string>(['table-locked']);
  /** Orders that exist but belong to another guest's table. */
  readonly foreignOrderId = 'order-of-table-7';
  private seq = 0;

  private readonly sessions = new Map<string, Session>([
    [TOKENS.table12, this.session('tok-access-12', 'table-12', 'Sto 12')],
    [TOKENS.locked, this.session('tok-access-locked', 'table-locked', 'Sto 99')],
  ]);

  constructor() {
    this.orders.push({
      id: this.foreignOrderId,
      accessToken: 'tok-access-7',
      tableId: 'table-7',
      status: 'sent',
      lines: [],
    });
  }

  private session(accessToken: string, tableId: string, tableLabel: string): Session {
    return {
      accessToken,
      tenantId: 'tenant-e2e',
      locationId: 'loc-e2e',
      currency: 'RSD',
      tableId,
      tableLabel,
      employeeId: 'emp-e2e',
      branding: { tenantName: 'E2E Restoran' },
      isDemo: false,
    };
  }

  callsTo(prefix: string) {
    return this.calls.filter((c) => c.includes(prefix));
  }

  /** The order this guest placed (the last one that is not the foreign fixture). */
  get mine(): Order {
    const o = this.orders.filter((x) => x.id !== this.foreignOrderId).at(-1);
    if (!o) throw new Error('no order was created');
    return o;
  }

  /** The kitchen moves every line of the guest's order (KDS only moves order_items.status). */
  kitchen(status: LineStatus) {
    for (const l of this.mine.lines) l.status = status;
  }

  /** Server-side total: priced from the catalog, never from what the client sent. */
  serverTotalMinor(order: Order = this.mine) {
    return order.lines.reduce((s, l) => s + l.quantity * l.serverUnitPriceMinor, 0);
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

    if (path === '/guest/session' && method === 'POST') {
      const s = this.sessions.get(String(body?.token));
      return s ? json(201, s) : fail(404, 'Table not found');
    }

    const bearer = (req.headers()['authorization'] ?? '').replace(/^Bearer /, '');
    const session = [...this.sessions.values()].find((s) => s.accessToken === bearer);
    if (!session) {
      this.calls.pop();
      this.calls.push(`${method} ${path} [401]`);
      return fail(401, 'Unauthorized');
    }

    if (path === '/catalog/categories') return json(200, CATEGORIES);
    if (path === '/catalog/products') {
      return json(200, {
        data: PRODUCTS,
        meta: { page: 1, limit: 500, total: PRODUCTS.length },
      });
    }
    if (path === '/guest/requests' && method === 'GET') return json(200, []);

    const status = path.match(/^\/guest\/orders\/([^/]+)\/status$/);
    if (status && method === 'GET') {
      const order = this.orders.find((o) => o.id === status[1]);
      // Not this guest's order and a missing one look the same from outside.
      if (!order || order.accessToken !== session.accessToken) {
        return fail(404, 'Order not found');
      }
      const itemCounts: Record<string, number> = {};
      for (const l of order.lines) itemCounts[l.status] = (itemCounts[l.status] ?? 0) + 1;
      return json(200, {
        orderId: order.id,
        orderStatus: order.status === 'draft' ? 'open' : 'sent',
        itemCounts,
      });
    }

    if (path === '/orders' && method === 'POST') {
      if (!req.headers()['idempotency-key']) return fail(400, 'Idempotency-Key required');
      if (body?.tableId !== session.tableId) return fail(403, 'Forbidden table');
      if (this.lockedTables.has(session.tableId)) {
        return fail(403, 'Porudžbinu sada vodi konobar — pozovite konobara');
      }
      const order: Order = {
        id: `order-${++this.seq}`,
        accessToken: session.accessToken,
        tableId: session.tableId,
        status: 'draft',
        lines: [],
      };
      this.orders.push(order);
      return json(201, { id: order.id });
    }

    const m = path.match(/^\/orders\/([^/]+)\/(items|send-to-kitchen)$/);
    if (m && method === 'POST') {
      const order = this.orders.find((o) => o.id === m[1]);
      if (!order || order.accessToken !== session.accessToken) return fail(404, 'Order not found');
      if (order.status !== 'draft') return fail(409, 'Order is not open');
      if (m[2] === 'items') return this.addItem(order, body ?? {}, json, fail);
      if (!req.headers()['idempotency-key']) return fail(400, 'Idempotency-Key required');
      if (order.lines.length === 0) return fail(400, 'Order has no items');
      order.status = 'sent';
      return json(200, { id: order.id });
    }

    this.unhandled.push(`${method} ${path}`);
    return fail(404, `E2E backend does not model ${method} ${path}`);
  }

  private addItem(
    order: Order,
    body: Record<string, unknown>,
    json: (s: number, d: unknown) => Promise<void>,
    fail: (s: number, m: string) => Promise<void>
  ) {
    const product = PRODUCTS.find((p) => p.id === body.productId);
    if (!product) return fail(404, 'Product not found');
    const quantity = Number(body.quantity);
    if (!Number.isInteger(quantity) || quantity < 1) return fail(400, 'quantity invalid');
    const sent = (body.modifiers as Array<{ modifierId: string }> | undefined) ?? [];
    const ids = sent.map((x) => x.modifierId);
    let delta = 0;
    for (const group of product.modifierGroups) {
      const chosen = group.modifiers.filter((x) => ids.includes(x.id));
      const need = Math.max(group.minSelect, group.isRequired ? 1 : 0);
      if (chosen.length < need) return fail(400, `Modifier group ${group.name} is required`);
      if (group.maxSelect !== null && chosen.length > group.maxSelect) {
        return fail(400, `Too many modifiers in ${group.name}`);
      }
      delta += chosen.reduce((s, x) => s + x.priceDeltaMinor, 0);
    }
    const known = product.modifierGroups.flatMap((g) => g.modifiers.map((x) => x.id));
    if (ids.some((id) => !known.includes(id))) return fail(400, 'Unknown modifier');
    order.lines.push({
      productId: product.id,
      quantity,
      clientUnitPriceMinor: Number(body.unitPriceMinor),
      serverUnitPriceMinor: product.basePriceMinor + delta,
      modifierIds: ids,
      note: typeof body.note === 'string' ? body.note : null,
      status: 'sent',
    });
    return json(201, { id: `line-${order.lines.length}` });
  }
}

export type Scheme = 'light' | 'dark';

export const test = base.extend<{ backend: Backend }>({
  backend: async ({ page }, use) => {
    const backend = new Backend();
    await page.route('**/api/backend/**', (route) => backend.handle(route));
    await use(backend);
    expect(backend.unhandled, 'requests the E2E backend does not model').toEqual([]);
  },
});
export { expect };
export type { Page };
