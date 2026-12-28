/**
 * A REAL site gateway for the till's browser tests under a blocked licence.
 *
 * Real: Fastify with the production wiring order (device auth first, then installHardLock), the
 * order, fiscal and cloud-proxy routes, app hosting of the pos-web build under /kasa/, better-sqlite3
 * with every migration, DeviceAuthService with a hashed credential. Faked: the cloud (a small http
 * server answering the few cloud-api routes the till calls) and the licence verdict, which is a
 * state the test flips through the control endpoint (POST /__ctl/lock on the cloud port) because
 * the real HardLockManager would need a signed licence from Centralni admin.
 *
 * Started by apps/pos-web/playwright.config.ts (project "blocked-licence") through tsx.
 * Env: BLOCKED_E2E_GATEWAY_PORT, BLOCKED_E2E_CLOUD_PORT, BLOCKED_E2E_POS_DIST.
 */
import http from 'node:http';
import Database from 'better-sqlite3';
import helmet from '@fastify/helmet';
import { runMigrations } from '../database/migrate.js';
import { createGateway } from '../core/gateway.js';
import { DeviceAuthService, registerDeviceAuth, sha256Hex } from '../core/device-auth.js';
import { EmployeeAssertionVerifier } from '../core/employee-assertion.js';
import {
  HardLockManager,
  installHardLock,
  locationPrinterLookup,
  openOrderLookup,
  paidOrderLookup,
  type HardLockState,
} from '../components/hard-lock.js';
import { PrintQueueService } from '../components/print/print-queue.service.js';
import { registerPrintRoutes } from '../components/print/print-routes.js';
import { LocalOrderService } from '../components/orders/local-order.service.js';
import { registerOrderRoutes } from '../components/orders/order-routes.js';
import { UnconfiguredCloudOrderClient } from '../components/orders/cloud-order-client.js';
import { FiscalizationService } from '../components/fiscal/fiscalization.service.js';
import { registerFiscalRoutes } from '../components/fiscal/fiscal-routes.js';
import { fiscalServiceOptions } from '../components/fiscal/fiscal-lock-wiring.js';
import { registerCloudProxy } from '../api/cloud-proxy.js';
import { registerAppHosting, gatewayHelmetOptions } from '../api/app-hosting.js';
import type { Config } from '../config/index.js';

// Same values as apps/pos-web/e2e/fixtures/seed.ts: the spec seeds the browser with them.
const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const LOCATION_ID = '22222222-2222-4222-8222-222222222222';
const EMPLOYEE_ID = '33333333-3333-4333-8333-333333333333';
const AREA_ID = '44444444-4444-4444-8444-444444444301';
const TABLE_OCCUPIED_ID = '44444444-4444-4444-8444-444444444311';
const TABLE_FREE_ID = '44444444-4444-4444-8444-444444444312';
const DEVICE_ID = 'dev-99999999abcdef01';
const DEVICE_CREDENTIAL = 'b'.repeat(64);
export const OPEN_ORDER_ID = '99999999-9999-4999-8999-999999990001';
const CASH_SESSION_ID = '99999999-9999-4999-8999-999999999999';

const gatewayPort = Number(process.env.BLOCKED_E2E_GATEWAY_PORT ?? 3180);
const cloudPort = Number(process.env.BLOCKED_E2E_CLOUD_PORT ?? 3181);
const posDist = process.env.BLOCKED_E2E_POS_DIST;

const logger = {
  info: () => {},
  warn: () => {},
  error: (...args: unknown[]) => console.error('[gateway]', ...args),
  debug: () => {},
  child: () => logger,
} as never;

// ---- the licence verdict the test flips -----------------------------------
type LockMode = 'open' | 'grace' | 'suspended' | 'cancelled' | 'revoked' | 'expired';
let lockMode: LockMode = 'open';
let lockedAt = new Date().toISOString();
/** In grace the paid period is over but the gateway keeps working until this instant. */
const GRACE_UNTIL = '2099-01-05T10:00:00.000Z';

function currentState(): HardLockState {
  const allowlistedActions = ['close_order', 'print_receipt', 'login', 'logout'];
  // GRACE is unlocked, exactly like VALID: the gateway's own promise to keep working.
  if (lockMode === 'open' || lockMode === 'grace') {
    return { isLocked: false, reason: '', allowlistedActions: [] };
  }
  const byMode: Record<Exclude<LockMode, 'open' | 'grace'>, Partial<HardLockState>> = {
    suspended: { reason: 'Pretplata je suspendovana.', reasonCode: 'ENTITLEMENT_SUSPENDED' },
    cancelled: {
      reason: 'Pretplata je otkazana.',
      reasonCode: 'ENTITLEMENT_EXPIRED',
      plainExpiry: false,
    },
    revoked: { reason: 'Ova instalacija je opozvana.', reasonCode: 'INSTALLATION_REVOKED' },
    expired: {
      reason: 'Pretplata je istekla.',
      reasonCode: 'ENTITLEMENT_EXPIRED',
      plainExpiry: true,
    },
  };
  return { isLocked: true, lockedAt, allowlistedActions, ...byMode[lockMode] } as HardLockState;
}

// ---- the database and the one open bill -----------------------------------
const db = new Database(':memory:');
db.pragma('foreign_keys = ON');
runMigrations(db);
db.prepare(
  `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id, device_type)
   VALUES (?, 'site-e2e', 'Kasa 1', ?, ?, ?, 'active', 'cloud-pos-e2e', 'pos')`
).run(DEVICE_ID, sha256Hex(DEVICE_CREDENTIAL), TENANT_ID, LOCATION_ID);

const orders = new LocalOrderService(db, logger);
/** Opens one bill on table 1 with one Espreso (120,00 din.), as a waiter did before any lock. */
function openBill(orderId: string, itemId: string): void {
  orders.createOrder({
    id: orderId,
    tenantId: TENANT_ID,
    locationId: LOCATION_ID,
    tableId: TABLE_OCCUPIED_ID,
    areaId: AREA_ID,
    employeeId: EMPLOYEE_ID,
    currency: 'RSD',
  });
  orders.addItem(orderId, {
    id: itemId,
    productId: '55555555-5555-4555-8555-555555555501',
    productName: 'Espreso',
    quantity: 1,
    unitPriceMinor: 12000,
    employeeId: EMPLOYEE_ID,
  });
}
openBill(OPEN_ORDER_ID, '99999999-9999-4999-8999-999999990002');

// ---- the fake cloud ---------------------------------------------------------
const json = (res: http.ServerResponse, status: number, body: unknown, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};
const CSRF = 'blocked-e2e-csrf';

const cloud = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://cloud');
  const path = url.pathname.replace(/^\/api\/v1/, '');
  const method = req.method ?? 'GET';
  const seen: string[] = ((globalThis as { __cloudSeen?: string[] }).__cloudSeen ??= []);
  if (!url.pathname.startsWith('/__ctl')) seen.push(`${method} ${path}`);

  // Control endpoints for the test.
  if (url.pathname === '/__ctl/lock' && method === 'POST') {
    const mode = url.searchParams.get('mode') as LockMode;
    lockMode = mode;
    lockedAt = new Date().toISOString();
    return json(res, 200, { mode });
  }
  // A fresh open bill on table 1 (the first one is spent once a test has paid it).
  if (url.pathname === '/__ctl/bill' && method === 'POST') {
    const id = url.searchParams.get('id') ?? '';
    const item = `${id.slice(0, 24)}${(Date.now() % 1e12).toString(16).padStart(12, '0')}`;
    openBill(id, item);
    // Opened an hour ago: the fiscal service only receipts a bill created before the lock began
    // (second precision), and a test flips the licence moments after calling this.
    db.prepare(`UPDATE local_orders SET created_at = datetime('now', '-1 hour') WHERE id = ?`).run(
      id
    );
    return json(res, 200, { id });
  }
  if (url.pathname === '/__ctl/seen') return json(res, 200, seen);
  // The ids of the pre-bill jobs the gateway accepted (documentType 'prebill'), oldest first.
  if (url.pathname === '/__ctl/prebills') {
    const rows = db
      .prepare(`SELECT document_id FROM print_jobs WHERE document_type = 'prebill' ORDER BY rowid`)
      .all() as { document_id: string }[];
    return json(
      res,
      200,
      rows.map((r) => r.document_id)
    );
  }

  if (method === 'POST' && path === '/employees/verify-pin') {
    return json(
      res,
      200,
      { verified: true, employeeId: EMPLOYEE_ID, expiresIn: 3600, csrfToken: CSRF },
      { 'set-cookie': 'session=e2e; Path=/; HttpOnly; SameSite=Lax' }
    );
  }
  if (method === 'GET' && path === '/auth/me') {
    return json(res, 200, {
      id: EMPLOYEE_ID,
      firstName: 'Marko',
      lastName: 'Marković',
      email: 'marko@e2e.test',
      tenantId: TENANT_ID,
      permissions: ['orders.create', 'orders.read', 'orders.add_item', 'payments.view'],
      tenant: { isDemo: false },
      csrfToken: CSRF,
    });
  }
  if (method === 'GET' && path === '/licence/status') {
    // Same shape as cloud-api's LicenceStatusService: only a plain expiry carries dates.
    const state = lockMode === 'open' ? 'VALID' : lockMode === 'grace' ? 'GRACE' : 'EXPIRED';
    return json(res, 200, {
      state,
      reason: state === 'EXPIRED' ? (lockMode === 'expired' ? 'expired' : lockMode) : null,
      currentPeriodEnd: null,
      graceUntil: state === 'GRACE' ? GRACE_UNTIL : null,
      modules: [],
      limits: {},
      usage: { locations: 1, devices: 1, users: 1 },
    });
  }
  // The menu: only reachable while the lock lets reads through (open, grace, plain expiry).
  if (method === 'GET' && path === '/catalog/categories') {
    return json(res, 200, [
      {
        id: '44444444-4444-4444-8444-444444444401',
        name: 'Pića',
        displayOrder: 1,
        color: null,
        icon: null,
        isActive: true,
      },
    ]);
  }
  if (method === 'GET' && path === '/catalog/products') {
    const data = [
      {
        id: '55555555-5555-4555-8555-555555555501',
        categoryId: '44444444-4444-4444-8444-444444444401',
        name: 'Espreso',
        basePriceMinor: 12000,
        currency: 'RSD',
        isActive: true,
        displayOrder: 1,
      },
    ];
    return json(res, 200, { data, meta: { page: 1, limit: 500, total: data.length } });
  }
  if (method === 'GET' && path === '/locations') {
    return json(res, 200, [
      { id: LOCATION_ID, tenantId: TENANT_ID, name: 'Glavna lokacija', isActive: true },
    ]);
  }
  if (method === 'GET' && path === '/areas') {
    return json(res, 200, [
      {
        id: AREA_ID,
        locationId: LOCATION_ID,
        name: 'Sala',
        code: 'SALA',
        displayOrder: 1,
        isActive: true,
      },
    ]);
  }
  if (method === 'GET' && path === '/tables') {
    const table = (id: string, number: number, status: string) => ({
      id,
      areaId: AREA_ID,
      number,
      name: null,
      capacity: 4,
      status,
      position: { x: number, y: 1 },
      isActive: true,
    });
    return json(res, 200, [
      table(TABLE_OCCUPIED_ID, 1, 'occupied'),
      table(TABLE_FREE_ID, 2, 'available'),
    ]);
  }
  if (method === 'GET' && path === '/orders') return json(res, 200, []);
  if (method === 'GET' && path === '/payments/cash-sessions') {
    return json(res, 200, {
      items: [
        {
          id: CASH_SESSION_ID,
          locationId: LOCATION_ID,
          status: 'open',
          openedAt: '2026-08-22T08:00:00.000Z',
          closedAt: null,
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
      pageCount: 1,
    });
  }
  if (method === 'POST' && path === '/auth/gateway-assertion') {
    return json(res, 200, { assertion: 'e2e.unsigned', expiresAt: '2099-01-01T00:00:00.000Z' });
  }
  // Everything else would be a menu or history read the lock must have stopped before the cloud.
  return json(res, 404, { statusCode: 404, message: `fake cloud has no ${method} ${path}` });
});

// ---- the gateway ------------------------------------------------------------
// The same lookups main.ts hands the real lock: a receipt only for a paid bill, a pre-bill only for
// an open one, both to an active printer of this device's location.
const lock = new HardLockManager(
  {} as Config,
  {
    isPaidOrder: paidOrderLookup(db),
    isOpenOrder: openOrderLookup(db),
    isLocationPrinter: locationPrinterLookup(db),
  } as never,
  logger
);
lock.getHardLockState = async () => currentState();

const gateway = createGateway({} as Config, logger);
registerDeviceAuth(gateway, new DeviceAuthService(db, logger), logger, {});
installHardLock(gateway, lock);
await gateway.register(helmet, gatewayHelmetOptions());

const verifier = new EmployeeAssertionVerifier({
  publicKey: undefined,
  now: () => new Date(),
  logger,
  observeIssuedAt: () => {},
});
const fiscal = new FiscalizationService(
  db,
  logger,
  fiscalServiceOptions(lock, false, () => new Date())
);
// The mock provider issues a MOCK- receipt; a paid bill opened before the lock still gets it.
fiscal.upsertProfile({
  id: '77777777-7777-4777-8777-777777777777',
  tenant_id: TENANT_ID,
  location_id: LOCATION_ID,
  provider: 'mock',
  base_url: null,
  api_key_ref: null,
  pfr_type: 'LPFR',
  business_name: 'E2E Kafana',
  tin: null,
  active: 1,
  fiscal_compliance_mode: 'optional',
});
registerFiscalRoutes(gateway, fiscal, logger, verifier, { splitByItem: false });
// Print routes and one active default printer. The queue is never started, so a job is only
// recorded (a test asks for it), and no network printer is contacted.
const printQueue = new PrintQueueService(db, logger);
printQueue.registerPrinter({
  id: '88888888-8888-4888-8888-888888888801',
  name: 'Šank',
  locationId: LOCATION_ID,
  connectionType: 'network',
  connectionTarget: '127.0.0.1:9',
  paperWidth: 80,
  isDefault: true,
  active: true,
});
registerPrintRoutes(gateway, printQueue, logger);
registerOrderRoutes(gateway, orders, logger, verifier, new UnconfiguredCloudOrderClient());
await registerAppHosting(gateway, { posDist, logger });
await registerCloudProxy(gateway, {
  cloudApiUrl: `http://127.0.0.1:${cloudPort}`,
  deviceId: 'gateway-1',
  deviceCredential: 'gateway-secret',
  allowedHostnames: [],
  offlineLinkPossible: () => false,
  offlineLinkMisses: () => 0,
  linkRevoked: () => false,
});

await new Promise<void>((resolve) => cloud.listen(cloudPort, '127.0.0.1', resolve));
await gateway.listen({ port: gatewayPort, host: '127.0.0.1' });
console.log(`blocked-till harness ready: gateway ${gatewayPort}, cloud ${cloudPort}`);
