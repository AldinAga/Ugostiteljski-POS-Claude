import { PairingRequestStore } from '../components/pairing-requests.js';
import { OutboxWorker } from '../components/outbox-worker.js';
import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { runMigrations } from '../database/migrate.js';
import {
  DeviceAuthService,
  registerDeviceAuth,
  generateDeviceCredential,
  sha256Hex,
} from '../core/device-auth.js';
import { PairingAttemptLimiter } from '../core/pairing-rate-limit.js';
import { GATEWAY_AJV_OPTIONS } from '../core/gateway.js';
import { registerApiRoutes } from './routes.js';
import { registerAdminPage } from './admin-page.js';
import { registerStickerPage } from './sticker-page.js';
import { registerHealthRoutes } from './health.js';
import { registerMetricsRoutes } from './metrics-routes.js';
import { MetricsService } from '../components/metrics.service.js';
import { LicenceStore } from '../licensing/licence-store.js';
import { LicenceManager } from '../licensing/licence-manager.js';
import { TrustedClock } from '../licensing/trusted-clock.js';
import { ModuleAccessResolver } from '../components/module-access-resolver.js';
import { HardLockManager } from '../components/hard-lock.js';
import { DevicePairingService } from '../components/device-pairing.js';
import { LocalOrderService } from '../components/orders/local-order.service.js';
import { registerOrderRoutes } from '../components/orders/order-routes.js';
import { FiscalizationService } from '../components/fiscal/fiscalization.service.js';
import { registerFiscalRoutes } from '../components/fiscal/fiscal-routes.js';
import { PrintQueueService } from '../components/print/print-queue.service.js';
import { registerPrintRoutes } from '../components/print/print-routes.js';
import type { Config } from '../config/index.js';
import { EmployeeAssertionVerifier } from '../core/employee-assertion.js';
import {
  makeAssertion,
  makeKeyPair,
  type TestKeyPair,
} from '../test-support/employee-assertion.js';

/**
 * Real-HTTP security tests for the Gateway's inbound auth layer (core/device-auth.ts) via
 * `fastify.inject()` against the REAL route registrations, a REAL better-sqlite3 database and
 * the REAL DevicePairingService -- the same style as chaos-wan-partition.test.ts.
 *
 * The properties under test are the ship-gate findings themselves:
 *   1. an unauthenticated request to a protected route is rejected AND applies no effect
 *   2. a wrong / revoked / unknown credential is rejected, uniformly
 *   3. a valid credential succeeds
 *   4. a body-supplied tenantId cannot override the authenticated device's tenant
 *   5. a malformed body is rejected by the typebox schema before any handler runs
 *   6. fiscal compliance is fail-closed by default
 */

const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';
const LOCATION_A = 'loc-a';
/** A catalog product id: the items route requires one (a uuid), as cloud-api does. */
const PRODUCT = '5e5e5e5e-0000-4000-8000-000000000001';
const ADMIN_TOKEN = 'operator-bootstrap-token-abc123';

function makeLogger() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
}

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    PORT: 3100,
    HOST: '127.0.0.1',
    SITE_ID: 'site-test',
    TENANT_ID: TENANT_A,
    LOCATION_ID: LOCATION_A,
    CLOUD_API_URL: 'http://127.0.0.1:65533',
    dataDir: '.',
    database: { filename: ':memory:', wal: false },
    corsOrigins: [],
    syncEndpointUrl: 'http://127.0.0.1:65533/sync/events',
    snapshotDir: '.',
    ...overrides,
  } as unknown as Config;
}

interface Harness {
  db: Database.Database;
  app: FastifyInstance;
  pairing: DevicePairingService;
  fiscal: FiscalizationService;
  printQueue: PrintQueueService;
  limiter: PairingAttemptLimiter;
  /** Signs the employee assertions the fiscal routes verify (the fiscal verifier trusts its public half). */
  keys: TestKeyPair;
}

/** Headers of a paired till plus a cloud-signed assertion of an employee holding `permissions`. */
function withEmployee(
  keys: TestKeyPair,
  device: Record<string, string>,
  tenantId: string,
  permissions: string[],
  employeeId = 'emp-1'
): Record<string, string> {
  return {
    ...device,
    'x-employee-assertion': makeAssertion(keys, {
      tenant_id: tenantId,
      employee_id: employeeId,
      permissions,
    }),
  };
}

async function buildHarness(
  options: { config?: Partial<Config>; adminToken?: string | null } = {}
): Promise<Harness> {
  const db = makeDb();
  const logger = makeLogger();
  const config = makeConfig(options.config);

  // An unactivated licence (no parent): these tests are about inbound auth, not licensing.
  const licence = new LicenceManager({
    store: new LicenceStore(db, '.'),
    client: null,
    rootKeySet: null,
    logger,
    version: 'test',
  });
  const hardLock = new HardLockManager(config, { licence, clock: new TrustedClock(db) }, logger);
  const pairing = new DevicePairingService(config, db, logger);
  const printQueue = new PrintQueueService(db, logger);
  const fiscal = new FiscalizationService(db, logger);
  const localOrders = new LocalOrderService(db, logger);
  const limiter = new PairingAttemptLimiter();

  // Same validator configuration as the real gateway (core/gateway.ts) so schema behaviour
  // here is not a more forgiving dialect than production's.
  const app = Fastify({ ajv: { customOptions: { ...GATEWAY_AJV_OPTIONS } } });
  // Order matters and mirrors main.ts: auth hook first, then every route.
  registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {
    adminToken: options.adminToken === null ? undefined : (options.adminToken ?? ADMIN_TOKEN),
  });
  registerHealthRoutes(app, config, hardLock, pairing);
  registerApiRoutes(
    app,
    db,
    logger,
    licence,
    hardLock,
    pairing,
    new ModuleAccessResolver(config, licence),
    {
      pairingLimiter: limiter,
      pairingRequests: new PairingRequestStore(db),
    }
  );
  registerAdminPage(app);
  registerStickerPage(app, {
    lanUrls: () => ['http://192.168.1.42:13100'],
    hostname: () => 'KASA-PC',
  });
  // Device-auth tests only; employee checks are covered in void-authorization.test.ts.
  registerOrderRoutes(
    app,
    localOrders,
    logger,
    new EmployeeAssertionVerifier({
      publicKey: undefined,
      now: () => new Date(),
      logger,
      observeIssuedAt: () => {},
    })
  );
  const keys = makeKeyPair();
  registerFiscalRoutes(
    app,
    fiscal,
    logger,
    new EmployeeAssertionVerifier({
      publicKey: keys.publicKey,
      now: () => new Date(),
      logger,
      observeIssuedAt: () => {},
    })
  );
  registerPrintRoutes(app, printQueue, logger);
  registerMetricsRoutes(app, new MetricsService(db));
  await app.ready();

  return { db, app, pairing, fiscal, printQueue, limiter, keys };
}

/** Inserts a paired device as DevicePairingService stores one: only the credential digest. */
function pairDevice(
  db: Database.Database,
  opts: {
    id: string;
    tenantId: string | null;
    locationId?: string | null;
    status?: string;
    deviceType?: string;
  }
): { id: string; credential: string; headers: Record<string, string> } {
  const credential = generateDeviceCredential();
  db.prepare(
    `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, device_type)
     VALUES (?, 'site-test', ?, ?, ?, ?, ?, ?)`
  ).run(
    opts.id,
    opts.id,
    sha256Hex(credential),
    opts.tenantId,
    opts.locationId ?? null,
    opts.status ?? 'active',
    opts.deviceType ?? null
  );
  return {
    id: opts.id,
    credential,
    headers: { 'x-device-id': opts.id, 'x-device-credential': credential },
  };
}

/**
 * Every protected route, with a body that WOULD succeed if it ever reached a handler. Used to
 * prove both "rejected" and "no effect": each entry names the table an effect would land in.
 */
const PROTECTED_ROUTES: Array<{
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  payload?: unknown;
  /** Table that must stay unchanged when the request is rejected. */
  effectTable?: string;
}> = [
  { method: 'GET', url: '/build-info' },
  { method: 'GET', url: '/hard-lock/status' },
  { method: 'POST', url: '/hard-lock/refresh' },
  { method: 'GET', url: '/api/device' },
  {
    method: 'POST',
    url: '/api/device',
    payload: { id: 'attacker-device', siteId: 'attacker-site' },
    effectTable: 'device',
  },
  { method: 'GET', url: '/api/config/anything' },
  {
    method: 'PUT',
    url: '/api/config/pos_theme',
    payload: { value: { pwned: true } },
    effectTable: 'local_config',
  },
  { method: 'GET', url: '/api/outbox/status' },
  { method: 'GET', url: '/api/outbox/failed' },
  { method: 'POST', url: '/api/outbox/requeue', payload: {} },
  { method: 'POST', url: '/api/outbox/skip', payload: { id: 'evt-x' } },
  { method: 'GET', url: '/api/inbox/status' },
  { method: 'GET', url: '/api/entitlement/status' },
  { method: 'POST', url: '/api/entitlement/refresh' },
  { method: 'GET', url: '/api/entitlement/module/orders' },
  { method: 'GET', url: '/api/hard-lock/status' },
  { method: 'POST', url: '/api/hard-lock/refresh' },
  { method: 'GET', url: '/api/pairing/devices' },
  { method: 'DELETE', url: '/api/pairing/devices/dev-victim', effectTable: 'device' },
  { method: 'PATCH', url: '/api/pairing/devices/dev-victim', payload: { name: 'pwned' } },
  {
    method: 'POST',
    url: '/orders',
    payload: { tenantId: TENANT_B, locationId: LOCATION_A },
    effectTable: 'local_orders',
  },
  { method: 'GET', url: '/orders/some-order/local' },
  {
    method: 'POST',
    url: '/orders/some-order/items',
    payload: { productId: PRODUCT, productName: 'Espresso', quantity: 1, unitPriceMinor: 100 },
    effectTable: 'local_order_items',
  },
  { method: 'POST', url: '/orders/some-order/send-to-kitchen', payload: {} },
  {
    method: 'POST',
    url: '/orders/some-order/payments',
    payload: { methodType: 'cash', amountMinor: 500 },
    effectTable: 'local_payments',
  },
  {
    method: 'POST',
    url: '/fiscal/invoices',
    payload: {
      orderId: 'order-x',
      totalAmountMinor: 1000,
      items: [
        {
          name: 'Espresso',
          taxLabel: 'A',
          totalAmountMinor: 1000,
          unitPriceMinor: 1000,
          quantity: 1,
        },
      ],
      payments: [{ amountMinor: 1000, paymentType: 'Cash' }],
    },
    effectTable: 'fiscal_documents',
  },
  { method: 'GET', url: '/fiscal/invoices/doc-x' },
  { method: 'GET', url: '/fiscal/profiles' },
  {
    method: 'POST',
    url: '/fiscal/profiles',
    payload: { id: 'profile-x', provider: 'mock', fiscalComplianceMode: 'disabled' },
    effectTable: 'fiscal_profiles',
  },
  {
    method: 'POST',
    url: '/print/jobs',
    payload: {
      documentType: 'internal_receipt',
      documentId: 'doc-1',
      printerId: 'printer-1',
      payload: 'AAAA',
    },
    effectTable: 'print_jobs',
  },
  { method: 'GET', url: '/print/jobs/job-x' },
  { method: 'POST', url: '/print/jobs/job-x/reprint', payload: {} },
  { method: 'POST', url: '/print/reprint', payload: { jobId: 'job-x' } },
  { method: 'GET', url: '/printers' },
  {
    method: 'POST',
    url: '/printers',
    payload: {
      name: 'Attacker printer',
      connectionType: 'network',
      connectionTarget: '10.0.0.99:9100',
    },
    effectTable: 'printers',
  },
  { method: 'GET', url: '/ws' },
];

function countRows(db: Database.Database, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
}

describe('inbound device auth (default-deny)', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await buildHarness();
  });

  afterEach(async () => {
    await h.app.close();
    h.db.close();
  });

  it.each(PROTECTED_ROUTES)(
    'rejects unauthenticated $method $url with 401',
    async ({ method, url, payload }) => {
      const res = await h.app.inject({ method, url, payload: payload as any });

      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('DEVICE_UNAUTHORIZED');
    }
  );

  it('applies NO database effect for any rejected unauthenticated write', async () => {
    // A pre-existing device row so DELETE/PATCH /api/pairing/devices/:id have a real target
    // to (fail to) destroy.
    pairDevice(h.db, { id: 'dev-victim', tenantId: TENANT_A, locationId: LOCATION_A });

    const tables = [
      'device',
      'local_config',
      'local_orders',
      'local_order_items',
      'local_payments',
      'fiscal_documents',
      'fiscal_profiles',
      'print_jobs',
      'printers',
      'outbox',
    ];
    const before = Object.fromEntries(tables.map((t) => [t, countRows(h.db, t)]));

    for (const route of PROTECTED_ROUTES) {
      await h.app.inject({ method: route.method, url: route.url, payload: route.payload as any });
    }

    for (const table of tables) {
      expect(`${table}=${countRows(h.db, table)}`).toBe(`${table}=${before[table]}`);
    }
    // The victim device is untouched -- not revoked, not renamed.
    const victim = h.db.prepare('SELECT status, name FROM device WHERE id = ?').get('dev-victim');
    expect(victim).toEqual({ status: 'active', name: 'dev-victim' });
  });

  it('rejects an unknown device id, a wrong credential and a revoked device identically', async () => {
    const good = pairDevice(h.db, { id: 'dev-pos-1', tenantId: TENANT_A, locationId: LOCATION_A });
    const revoked = pairDevice(h.db, {
      id: 'dev-old',
      tenantId: TENANT_A,
      locationId: LOCATION_A,
      status: 'revoked',
    });

    const responses = await Promise.all([
      // unknown device id
      h.app.inject({
        method: 'GET',
        url: '/api/pairing/devices',
        headers: { 'x-device-id': 'dev-does-not-exist', 'x-device-credential': good.credential },
      }),
      // real device, wrong credential
      h.app.inject({
        method: 'GET',
        url: '/api/pairing/devices',
        headers: { 'x-device-id': good.id, 'x-device-credential': generateDeviceCredential() },
      }),
      // revoked device, correct credential
      h.app.inject({ method: 'GET', url: '/api/pairing/devices', headers: revoked.headers }),
      // missing headers entirely
      h.app.inject({ method: 'GET', url: '/api/pairing/devices' }),
    ]);

    for (const res of responses) {
      expect(res.statusCode).toBe(401);
    }
    // Uniform body -- no enumeration oracle distinguishing "no such device" from "bad secret".
    const bodies = new Set(responses.map((r) => r.body));
    expect(bodies.size).toBe(1);
  });

  it('rejects a device whose credential is a prefix of the real one (no truncation match)', async () => {
    const good = pairDevice(h.db, { id: 'dev-pos-1', tenantId: TENANT_A, locationId: LOCATION_A });

    const res = await h.app.inject({
      method: 'GET',
      url: '/api/pairing/devices',
      headers: { 'x-device-id': good.id, 'x-device-credential': good.credential.slice(0, 16) },
    });

    expect(res.statusCode).toBe(401);
  });

  it('accepts a valid credential', async () => {
    const good = pairDevice(h.db, { id: 'dev-pos-1', tenantId: TENANT_A, locationId: LOCATION_A });

    const res = await h.app.inject({
      method: 'GET',
      url: '/api/pairing/devices',
      headers: good.headers,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().devices).toHaveLength(1);
  });

  it('rejects a valid credential whose device has no tenant (gateway paired without TENANT_ID)', async () => {
    const orphan = pairDevice(h.db, { id: 'dev-no-tenant', tenantId: null });

    const res = await h.app.inject({
      method: 'GET',
      url: '/api/pairing/devices',
      headers: orphan.headers,
    });

    expect(res.statusCode).toBe(401);
  });

  it('leaves /live, /ready, /health and /metrics reachable without a credential', async () => {
    for (const url of ['/live', '/ready', '/health', '/metrics']) {
      const res = await h.app.inject({ method: 'GET', url });
      expect(`${url}=${res.statusCode}`).toBe(`${url}=200`);
    }
  });

  it('never echoes the credential or its digest back on a failure', async () => {
    const good = pairDevice(h.db, { id: 'dev-pos-1', tenantId: TENANT_A, locationId: LOCATION_A });

    const res = await h.app.inject({
      method: 'GET',
      url: '/api/pairing/devices',
      headers: { 'x-device-id': good.id, 'x-device-credential': 'wrong-secret-value' },
    });

    expect(res.body).not.toContain('wrong-secret-value');
    expect(res.body).not.toContain(sha256Hex(good.credential));
  });
});

describe('pairing bootstrap', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await buildHarness();
  });

  afterEach(async () => {
    await h.app.close();
    h.db.close();
  });

  it('serves the setup page at the bare gateway address, without a credential', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('/setup.js');
    expect((await h.app.inject({ method: 'GET', url: '/setup.js' })).statusCode).toBe(200);
  });

  it('serves the A6 sticker and its script without a credential', async () => {
    const page = await h.app.inject({ method: 'GET', url: '/nalepnica' });
    const script = await h.app.inject({ method: 'GET', url: '/nalepnica.js' });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.body).toContain('/nalepnica.js');
    expect(script.statusCode).toBe(200);
    expect(script.headers['content-type']).toContain('javascript');
  });

  it('does not extend the sticker exemption to neighbouring paths or other methods', async () => {
    const attempts: Array<[string, string]> = [
      ['GET', '/nalepnica/x'],
      ['GET', '/nalepnica.json'],
      ['POST', '/nalepnica'],
      ['PUT', '/nalepnica.js'],
    ];
    for (const [method, url] of attempts) {
      const res = await h.app.inject({ method: method as 'GET', url });
      expect(`${method} ${url}=${res.statusCode}`).toBe(`${method} ${url}=401`);
      expect(res.body).not.toContain('Kasa i kuhinja');
      expect(res.body).not.toContain('<svg');
    }
  });

  it('serves the operator page and its script without any credential (they carry no data)', async () => {
    const page = await h.app.inject({ method: 'GET', url: '/admin' });
    const script = await h.app.inject({ method: 'GET', url: '/admin/app.js' });

    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.body).toContain('/admin/app.js');
    expect(script.statusCode).toBe(200);
    expect(script.headers['content-type']).toContain('javascript');
    // The script lives in a TS template literal, where one unescaped character silently
    // changes what the browser receives: prove what is served at least parses.
    expect(() => new Function(script.body)).not.toThrow();
    expect(page.body).toContain('id="requeue"');
    expect(page.body).toContain('id="stuck-list"');
    expect(script.body).toContain('/api/outbox/skip');
    // A stuck row holds label, reason and a button; laid out as a flex ROW (the default `li`
    // rule) the label was squeezed to one word per line. Both event lists stack vertically.
    expect(page.body).toMatch(/#stuck-list li[^{]*\{[^}]*flex-direction:\s*column/);
    expect(page.body).toMatch(/#failed-list li[^{]*\{[^}]*flex-direction:\s*column/);
  });

  it('adopts without a credential and returns a new credential that is stored only as its digest', async () => {
    // A terminal the cloud registered (an owner's approval), stored the way the relay stores it.
    const locatorToken = 'a1'.repeat(32);
    const stored = h.pairing.storeCloudTerminal({
      deviceId: '11111111-2222-4333-8444-555555555555',
      deviceType: 'pos',
      name: 'Kasa 1',
      kitchenStationId: null,
      tenantId: TENANT_A,
      locationId: LOCATION_A,
      locatorToken,
    });
    expect(stored.ok).toBe(true);

    // Adopt is an EXEMPT write route: on the gateway's new address the till holds no credential.
    const adopted = await h.app.inject({
      method: 'POST',
      url: '/api/pairing/adopt',
      payload: { locatorToken, expectedType: 'pos' },
    });

    expect(adopted.statusCode).toBe(200);
    const credential = adopted.json().credential as string;
    expect(credential).toMatch(/^[0-9a-f]{64}$/);
    const row = h.db
      .prepare('SELECT credential_hash, tenant_id, status FROM device WHERE id = ?')
      .get(adopted.json().device.id) as any;
    expect(row.credential_hash).toBe(sha256Hex(credential));
    expect(row.credential_hash).not.toBe(credential);
    expect(row.tenant_id).toBe(TENANT_A);
    expect(row.status).toBe('active');

    // And it actually authenticates.
    const authed = await h.app.inject({
      method: 'GET',
      url: '/api/pairing/devices',
      headers: { 'x-device-id': adopted.json().device.id, 'x-device-credential': credential },
    });
    expect(authed.statusCode).toBe(200);
  });

  it('lets the operator admin token list paired devices', async () => {
    pairDevice(h.db, { id: 'dev-pos-listed', tenantId: TENANT_A, locationId: LOCATION_A });

    const res = await h.app.inject({
      method: 'GET',
      url: '/api/pairing/devices',
      headers: { 'x-gateway-admin-token': ADMIN_TOKEN },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().devices.map((d: { id: string }) => d.id)).toContain('dev-pos-listed');
  });

  it('does not list paired devices for a wrong admin token', async () => {
    const res = await h.app.inject({
      method: 'GET',
      url: '/api/pairing/devices',
      headers: { 'x-gateway-admin-token': 'not-the-token' },
    });

    expect(res.statusCode).toBe(401);
  });

  it('keeps the admin token scoped: it cannot delete a device', async () => {
    const victim = pairDevice(h.db, { id: 'dev-keep', tenantId: TENANT_A, locationId: LOCATION_A });

    const res = await h.app.inject({
      method: 'DELETE',
      url: `/api/pairing/devices/${victim.id}`,
      headers: { 'x-gateway-admin-token': ADMIN_TOKEN },
    });

    expect(res.statusCode).toBe(401);
  });

  it('revokes a device on unpair, and the revoked credential stops working immediately', async () => {
    const admin = pairDevice(h.db, { id: 'dev-admin', tenantId: TENANT_A, locationId: LOCATION_A });
    const target = pairDevice(h.db, { id: 'dev-kds', tenantId: TENANT_A, locationId: LOCATION_A });

    const beforeRevoke = await h.app.inject({
      method: 'GET',
      url: '/api/pairing/devices',
      headers: target.headers,
    });
    expect(beforeRevoke.statusCode).toBe(200);

    const removed = await h.app.inject({
      method: 'DELETE',
      url: `/api/pairing/devices/${target.id}`,
      headers: admin.headers,
    });
    expect(removed.statusCode).toBe(200);

    const afterRevoke = await h.app.inject({
      method: 'GET',
      url: '/api/pairing/devices',
      headers: target.headers,
    });
    expect(afterRevoke.statusCode).toBe(401);
  });
});

/**
 * Dead-lettered sync events are the operator's to deal with: listing them shows order and
 * payment payload metadata and requeueing re-sends money events to the cloud, so both routes
 * take the operator admin token ONLY — unlike the pairing routes, a paired terminal's device
 * credential is not enough.
 */
describe('a gateway without GATEWAY_ADMIN_TOKEN', () => {
  it('without GATEWAY_ADMIN_TOKEN the outbox admin routes answer 401', async () => {
    const h = await buildHarness({ adminToken: null });
    // Whatever the caller sends as a token, and even an empty one: there is nothing to match.
    for (const headers of [{}, { 'x-gateway-admin-token': '' }, { 'x-gateway-admin-token': 'x' }]) {
      for (const req of [
        { method: 'GET' as const, url: '/api/outbox/failed' },
        { method: 'POST' as const, url: '/api/outbox/requeue', payload: {} },
        { method: 'POST' as const, url: '/api/outbox/skip', payload: { id: 'evt-x' } },
      ]) {
        const res = await h.app.inject({ ...req, headers });
        expect(res.statusCode, `${req.method} ${req.url}`).toBe(401);
      }
    }
  });
});

describe('outbox dead-letter admin', () => {
  let h: Harness;
  const admin = { 'x-gateway-admin-token': ADMIN_TOKEN };

  function insertOutbox(id: string, deadLettered: boolean) {
    h.db
      .prepare(
        `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload, last_error,
                             rejection_count, dead_lettered_at)
         VALUES (?, 'order', ?, 'order.created.offline', '{}', ?, ?, ?)`
      )
      .run(
        id,
        `order-${id}`,
        deadLettered ? 'Cloud sync endpoint returned 400: SYNC_EVENT_INVALID_ID' : null,
        deadLettered ? 3 : 0,
        deadLettered ? '2026-10-01T08:00:00.000Z' : null
      );
  }

  beforeEach(async () => {
    h = await buildHarness();
    insertOutbox('evt-dead-1', true);
    insertOutbox('evt-dead-2', true);
    insertOutbox('evt-pending', false);
  });

  afterEach(async () => {
    await h.app.close();
    h.db.close();
  });

  it('lists dead-lettered events with their reason and the outbox counts for the admin token', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/api/outbox/failed', headers: admin });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toMatchObject({ pending: 3, failed: 2 });
    expect(body.failed.map((r: { id: string }) => r.id).sort()).toEqual([
      'evt-dead-1',
      'evt-dead-2',
    ]);
    expect(body.failed[0].lastError).toContain('SYNC_EVENT_INVALID_ID');
    // The payload itself is not echoed: counts and reasons are enough to act on.
    expect(body.failed[0]).not.toHaveProperty('payload');
  });

  it('shows held and quarantined rows: counts in /api/outbox/status, rows in /api/outbox/failed', async () => {
    h.db
      .prepare(
        `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload, last_error)
         VALUES ('evt-held', 'order', 'order-held', 'kds.item.bumped.offline', '{}', 'Held: licence')`
      )
      .run();
    h.db
      .prepare(
        "UPDATE outbox SET last_error = 'Quarantine: Unknown status from the cloud' WHERE id = 'evt-dead-2'"
      )
      .run();

    const pos = pairDevice(h.db, { id: 'dev-pos', tenantId: TENANT_A, locationId: LOCATION_A });
    const status = await h.app.inject({
      method: 'GET',
      url: '/api/outbox/status',
      headers: pos.headers,
    });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({
      pending: 4,
      failed: 2,
      held: 1,
      quarantined: 1,
      stuck: 0,
    });

    const list = await h.app.inject({ method: 'GET', url: '/api/outbox/failed', headers: admin });
    expect(list.json().held.map((r: { id: string }) => r.id)).toEqual(['evt-held']);
    expect(list.json().held[0]).not.toHaveProperty('payload');
    expect(list.json().failed.find((r: { id: string }) => r.id === 'evt-dead-2').quarantined).toBe(
      true
    );
  });

  it('shows unfinished snapshot requests (they block re-pairing): count and order ids in /status, rows in /failed, no payload', async () => {
    // The worker's constructor creates the table.
    new OutboxWorker(h.db, { info() {}, warn() {}, error() {}, debug() {} } as any, {
      syncEndpointUrl: 'https://cloud.example/sync/events',
    });
    const add = (eventId: string, orderId: string, doneAt: string | null, payload: string) =>
      h.db
        .prepare(
          `INSERT INTO outbox_snapshot_requests
             (event_id, order_id, event_type, aggregate_type, payload, status, outcome,
              requested_at, done_at)
           VALUES (?, ?, 'kds.item.bumped.offline', 'order', ?, 'accepted', 'delivered',
                   '2026-12-22T08:00:00Z', ?)`
        )
        .run(eventId, orderId, payload, doneAt);
    add('snap-1', 'order-snap-1', null, 'TOKEN-IN-PAYLOAD');
    add('snap-2', 'order-snap-2', null, 'x');
    add('snap-done', 'order-snap-done', '2026-12-22T00:00:00Z', 'x');

    const pos = pairDevice(h.db, { id: 'dev-pos', tenantId: TENANT_A, locationId: LOCATION_A });
    const status = await h.app.inject({
      method: 'GET',
      url: '/api/outbox/status',
      headers: pos.headers,
    });
    expect(status.statusCode).toBe(200);
    // Existing fields are unchanged, the new ones are added.
    expect(status.json()).toMatchObject({ pending: 3, failed: 2, held: 0, quarantined: 0 });
    expect(status.json().pendingSnapshotRequests).toBe(2);
    expect(status.json().pendingSnapshotOrderIds.sort()).toEqual(['order-snap-1', 'order-snap-2']);
    expect(status.body).not.toContain('TOKEN-IN-PAYLOAD');

    const list = await h.app.inject({ method: 'GET', url: '/api/outbox/failed', headers: admin });
    const { snapshotRequests } = list.json();
    expect(snapshotRequests.count).toBe(2);
    expect(snapshotRequests.requests.map((r: { orderId: string }) => r.orderId)).toEqual([
      'order-snap-1',
      'order-snap-2',
    ]);
    expect(snapshotRequests.requests[0]).toMatchObject({ eventId: 'snap-1', attempts: 0 });
    expect(list.body).not.toContain('TOKEN-IN-PAYLOAD');

    h.db.prepare("UPDATE outbox_snapshot_requests SET done_at = '2026-12-22T00:00:00Z'").run();
    const after = await h.app.inject({
      method: 'GET',
      url: '/api/outbox/status',
      headers: pos.headers,
    });
    expect(after.json()).toMatchObject({ pendingSnapshotRequests: 0, pendingSnapshotOrderIds: [] });
  });

  it('requeues every dead-lettered event for the admin token', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/outbox/requeue',
      headers: admin,
      payload: {},
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ requeued: 2 });
    const stillDead = h.db
      .prepare('SELECT COUNT(*) AS c FROM outbox WHERE dead_lettered_at IS NOT NULL')
      .get() as { c: number };
    expect(stillDead.c).toBe(0);
  });

  it('requeues only the named events when ids are given', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/outbox/requeue',
      headers: admin,
      payload: { ids: ['evt-dead-2'] },
    });

    expect(res.json()).toEqual({ requeued: 1 });
    const dead = h.db
      .prepare('SELECT id FROM outbox WHERE dead_lettered_at IS NOT NULL')
      .all() as Array<{ id: string }>;
    expect(dead.map((r) => r.id)).toEqual(['evt-dead-1']);
  });

  it('refuses a paired device credential on both routes (admin token only), changing nothing', async () => {
    const pos = pairDevice(h.db, { id: 'dev-pos', tenantId: TENANT_A, locationId: LOCATION_A });

    const list = await h.app.inject({
      method: 'GET',
      url: '/api/outbox/failed',
      headers: pos.headers,
    });
    const requeue = await h.app.inject({
      method: 'POST',
      url: '/api/outbox/requeue',
      headers: pos.headers,
      payload: {},
    });

    expect(list.statusCode).toBe(401);
    expect(requeue.statusCode).toBe(401);
    const stillDead = h.db
      .prepare('SELECT COUNT(*) AS c FROM outbox WHERE dead_lettered_at IS NOT NULL')
      .get() as { c: number };
    expect(stillDead.c).toBe(2);
  });

  it('names a stuck head in the listing and lets the admin token skip it', async () => {
    h.db
      .prepare(
        "UPDATE outbox SET retry_count = 50, last_error = 'Cloud sync endpoint returned 500: x' WHERE id = 'evt-pending'"
      )
      .run();

    const list = await h.app.inject({ method: 'GET', url: '/api/outbox/failed', headers: admin });
    expect(list.json().stuck.map((s: { id: string }) => s.id)).toEqual(['evt-pending']);
    expect(list.json().status.stuck).toBe(1);

    const skip = await h.app.inject({
      method: 'POST',
      url: '/api/outbox/skip',
      headers: admin,
      payload: { id: 'evt-pending' },
    });
    expect(skip.statusCode).toBe(200);
    expect(skip.json()).toEqual({ skipped: true });
    const row = h.db
      .prepare('SELECT dead_lettered_at, processed_at FROM outbox WHERE id = ?')
      .get('evt-pending') as { dead_lettered_at: string | null; processed_at: string | null };
    expect(row.dead_lettered_at).not.toBeNull();
    expect(row.processed_at).toBeNull();
  });

  it('answers 404 when skipping an event that is not pending', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/outbox/skip',
      headers: admin,
      payload: { id: 'evt-dead-1' },
    });

    expect(res.statusCode).toBe(404);
  });

  it('refuses a paired device credential on skip, changing nothing', async () => {
    const pos = pairDevice(h.db, { id: 'dev-pos', tenantId: TENANT_A, locationId: LOCATION_A });

    const res = await h.app.inject({
      method: 'POST',
      url: '/api/outbox/skip',
      headers: pos.headers,
      payload: { id: 'evt-pending' },
    });

    expect(res.statusCode).toBe(401);
    const row = h.db
      .prepare('SELECT dead_lettered_at FROM outbox WHERE id = ?')
      .get('evt-pending') as { dead_lettered_at: string | null };
    expect(row.dead_lettered_at).toBeNull();
  });

  // The router decodes the path; the auth hook must judge the route that will actually run,
  // not the raw URL, or `%66ailed` reaches the handler while the hook sees an unlisted key.
  it.each([
    ['GET', '/api/outbox/%66ailed', undefined],
    ['GET', '/api/%6Futbox/failed', undefined],
    ['POST', '/api/outbox/%72equeue', {}],
    ['POST', '/api/outbox/s%6Bip', { id: 'evt-pending' }],
  ])(
    'refuses a paired device on percent-encoded %s %s (admin-only by the routed path)',
    async (method, url, payload) => {
      const pos = pairDevice(h.db, { id: 'dev-pos', tenantId: TENANT_A, locationId: LOCATION_A });

      const res = await h.app.inject({
        method: method as 'GET' | 'POST',
        url,
        headers: pos.headers,
        payload: payload as any,
      });

      expect(res.statusCode).toBe(401);
      const dead = h.db
        .prepare('SELECT COUNT(*) AS c FROM outbox WHERE dead_lettered_at IS NOT NULL')
        .get() as { c: number };
      expect(dead.c).toBe(2);
    }
  );

  it('still serves a percent-encoded admin route to the admin token (positive control)', async () => {
    const res = await h.app.inject({
      method: 'GET',
      url: '/api/outbox/%66ailed',
      headers: admin,
    });

    expect(res.statusCode).toBe(200);
  });

  it('refuses a wrong admin token', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/outbox/requeue',
      headers: { 'x-gateway-admin-token': 'not-the-token' },
      payload: {},
    });

    expect(res.statusCode).toBe(401);
  });

  it('rejects a malformed requeue body before touching the outbox', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/outbox/requeue',
      headers: admin,
      payload: { ids: 'evt-dead-1', everything: true },
    });

    expect(res.statusCode).toBe(400);
    const stillDead = h.db
      .prepare('SELECT COUNT(*) AS c FROM outbox WHERE dead_lettered_at IS NOT NULL')
      .get() as { c: number };
    expect(stillDead.c).toBe(2);
  });
});

describe('tenant scoping', () => {
  let h: Harness;
  let deviceA: ReturnType<typeof pairDevice>;

  beforeEach(async () => {
    h = await buildHarness();
    deviceA = pairDevice(h.db, { id: 'dev-a', tenantId: TENANT_A, locationId: LOCATION_A });
  });

  afterEach(async () => {
    await h.app.close();
    h.db.close();
  });

  it('rejects a body tenantId that disagrees with the authenticated device (403, no write)', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/orders',
      headers: deviceA.headers,
      payload: { tenantId: TENANT_B, locationId: LOCATION_A },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('TENANT_MISMATCH');
    expect(countRows(h.db, 'local_orders')).toBe(0);
  });

  it('writes the AUTHENTICATED tenant, not the body one, when the body omits tenantId', async () => {
    const orderId = randomUUID();
    const res = await h.app.inject({
      method: 'POST',
      url: '/orders',
      headers: deviceA.headers,
      payload: { id: orderId, locationId: LOCATION_A },
    });

    expect(res.statusCode).toBe(201);
    const row = h.db
      .prepare('SELECT tenant_id, location_id FROM local_orders WHERE id = ?')
      .get(orderId);
    expect(row).toEqual({ tenant_id: TENANT_A, location_id: LOCATION_A });
  });

  it('rejects a body locationId that disagrees with the authenticated device', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/orders',
      headers: deviceA.headers,
      payload: { locationId: 'loc-somewhere-else' },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('LOCATION_MISMATCH');
  });

  it('scopes GET /orders/:id/local to the authenticated tenant (cross-tenant reads 404)', async () => {
    const orderId = randomUUID();
    await h.app.inject({
      method: 'POST',
      url: '/orders',
      headers: deviceA.headers,
      payload: { id: orderId, locationId: LOCATION_A },
    });

    const own = await h.app.inject({
      method: 'GET',
      url: `/orders/${orderId}/local`,
      headers: deviceA.headers,
    });
    expect(own.statusCode).toBe(200);

    const deviceB = pairDevice(h.db, { id: 'dev-b', tenantId: TENANT_B, locationId: LOCATION_A });
    const foreign = await h.app.inject({
      method: 'GET',
      url: `/orders/${orderId}/local`,
      headers: deviceB.headers,
    });
    // 404, not 403 -- the route must not confirm that another tenant's order exists.
    expect(foreign.statusCode).toBe(404);
  });

  it('refuses cross-tenant writes to an existing order', async () => {
    const orderId = randomUUID();
    await h.app.inject({
      method: 'POST',
      url: '/orders',
      headers: deviceA.headers,
      payload: { id: orderId, locationId: LOCATION_A },
    });

    const deviceB = pairDevice(h.db, { id: 'dev-b', tenantId: TENANT_B, locationId: LOCATION_A });
    const res = await h.app.inject({
      method: 'POST',
      url: `/orders/${orderId}/payments`,
      headers: deviceB.headers,
      payload: { methodType: 'cash', amountMinor: 5000 },
    });

    expect(res.statusCode).toBe(404);
    expect(countRows(h.db, 'local_payments')).toBe(0);
  });

  it('scopes GET /fiscal/profiles to the authenticated tenant', async () => {
    h.fiscal.upsertProfile({
      id: 'profile-b',
      tenant_id: TENANT_B,
      location_id: LOCATION_A,
      provider: 'mock',
      base_url: null,
      api_key_ref: null,
      pfr_type: 'LPFR',
      business_name: null,
      tin: null,
      active: 1,
      fiscal_compliance_mode: 'disabled',
    });

    const res = await h.app.inject({
      method: 'GET',
      url: '/fiscal/profiles',
      headers: deviceA.headers,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().profiles).toEqual([]);
  });
});

describe('request schema validation', () => {
  let h: Harness;
  let deviceA: ReturnType<typeof pairDevice>;

  beforeEach(async () => {
    h = await buildHarness();
    deviceA = pairDevice(h.db, { id: 'dev-a', tenantId: TENANT_A, locationId: LOCATION_A });
  });

  afterEach(async () => {
    await h.app.close();
    h.db.close();
  });

  const MALFORMED: Array<{ name: string; method: 'POST' | 'PUT'; url: string; payload: unknown }> =
    [
      {
        name: 'order item with a non-integer quantity',
        method: 'POST',
        url: '/orders/x/items',
        payload: {
          productId: PRODUCT,
          productName: 'Espresso',
          quantity: 1.5,
          unitPriceMinor: 100,
        },
      },
      {
        name: 'order item with a negative price',
        method: 'POST',
        url: '/orders/x/items',
        payload: { productId: PRODUCT, productName: 'Espresso', quantity: 1, unitPriceMinor: -100 },
      },
      {
        name: 'order item missing productName',
        method: 'POST',
        url: '/orders/x/items',
        payload: { productId: PRODUCT, quantity: 1, unitPriceMinor: 100 },
      },
      {
        name: 'order item missing productId (cloud refuses non-catalog items)',
        method: 'POST',
        url: '/orders/x/items',
        payload: { productName: 'Espresso', quantity: 1, unitPriceMinor: 100 },
      },
      {
        name: 'payment with a zero amount',
        method: 'POST',
        url: '/orders/x/payments',
        payload: { methodType: 'cash', amountMinor: 0 },
      },
      {
        name: 'payment with a non-numeric amount',
        method: 'POST',
        url: '/orders/x/payments',
        payload: { methodType: 'cash', amountMinor: 'a lot' },
      },
      {
        name: 'fiscal invoice with an empty items array',
        method: 'POST',
        url: '/fiscal/invoices',
        payload: { orderId: 'o1', totalAmountMinor: 100, items: [], payments: [] },
      },
      {
        name: 'fiscal invoice with an unknown paymentType',
        method: 'POST',
        url: '/fiscal/invoices',
        payload: {
          orderId: 'o1',
          totalAmountMinor: 100,
          items: [
            { name: 'x', taxLabel: 'A', totalAmountMinor: 100, unitPriceMinor: 100, quantity: 1 },
          ],
          payments: [{ amountMinor: 100, paymentType: 'Crypto' }],
        },
      },
      {
        name: 'fiscal profile with an unknown compliance mode',
        method: 'POST',
        url: '/fiscal/profiles',
        payload: { id: 'p1', fiscalComplianceMode: 'whenever' },
      },
      {
        name: 'fiscal profile with an unknown provider',
        method: 'POST',
        url: '/fiscal/profiles',
        payload: { id: 'p1', provider: 'evil' },
      },
      {
        name: 'printer with an unknown connectionType',
        method: 'POST',
        url: '/printers',
        payload: { name: 'p', connectionType: 'bluetooth', connectionTarget: 'x' },
      },
      {
        name: 'printer with an unsupported paperWidth',
        method: 'POST',
        url: '/printers',
        payload: { name: 'p', connectionType: 'network', connectionTarget: 'x', paperWidth: 999 },
      },
      {
        name: 'print job missing the payload',
        method: 'POST',
        url: '/print/jobs',
        payload: { documentType: 'r', documentId: 'd', printerId: 'p' },
      },
      {
        name: 'device registration with an unexpected extra field',
        method: 'POST',
        url: '/api/device',
        payload: { id: 'd1', siteId: 's1', credentialHash: 'smuggled' },
      },
      {
        name: 'config write with an unexpected extra field',
        method: 'PUT',
        url: '/api/config/k',
        payload: { value: 1, extra: true },
      },
    ];

  it.each(MALFORMED)(
    'rejects $name with 400 before the handler',
    async ({ method, url, payload }) => {
      const res = await h.app.inject({
        method,
        url,
        headers: deviceA.headers,
        payload: payload as any,
      });

      expect(res.statusCode).toBe(400);
    }
  );

  it('applies no database effect for any malformed request', async () => {
    const tables = [
      'device',
      'local_config',
      'local_order_items',
      'local_payments',
      'fiscal_documents',
      'fiscal_profiles',
      'print_jobs',
      'printers',
    ];
    const before = Object.fromEntries(tables.map((t) => [t, countRows(h.db, t)]));

    for (const m of MALFORMED) {
      await h.app.inject({
        method: m.method,
        url: m.url,
        headers: deviceA.headers,
        payload: m.payload as any,
      });
    }

    for (const table of tables) {
      expect(`${table}=${countRows(h.db, table)}`).toBe(`${table}=${before[table]}`);
    }
  });
});

describe('fiscal compliance fails closed', () => {
  let h: Harness;
  let deviceA: ReturnType<typeof pairDevice>;

  beforeEach(async () => {
    h = await buildHarness();
    deviceA = pairDevice(h.db, { id: 'dev-a', tenantId: TENANT_A, locationId: LOCATION_A });
  });

  afterEach(async () => {
    await h.app.close();
    h.db.close();
  });

  it("reports 'required' for a location with no fiscal profile at all", async () => {
    const res = await h.app.inject({
      method: 'GET',
      url: '/fiscal/profiles',
      headers: deviceA.headers,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().profiles).toEqual([]);
    expect(res.json().effectiveComplianceMode).toBe('required');
  });

  const MANAGER = ['settings.manage'];
  const manager = () => withEmployee(h.keys, deviceA.headers, TENANT_A, MANAGER, 'mgr-1');

  describe('writing a fiscal profile needs a manager, not just a paired till', () => {
    const write = (headers: Record<string, string>, payload: Record<string, unknown> = {}) =>
      h.app.inject({
        method: 'POST',
        url: '/fiscal/profiles',
        headers,
        payload: {
          id: 'profile-a',
          provider: 'mock',
          stornoApprovalThresholdMinor: 999999,
          ...payload,
        },
      });

    it('refuses a till with no employee assertion and writes nothing', async () => {
      const res = await write(deviceA.headers);
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('EMPLOYEE_REQUIRED');
      expect(countRows(h.db, 'fiscal_profiles')).toBe(0);
    });

    it('refuses a cashier (refund and copy keys, no settings.manage) and writes nothing', async () => {
      const cashier = withEmployee(
        h.keys,
        deviceA.headers,
        TENANT_A,
        ['pos.payments.refund', 'pos.fiscal.copy'],
        'cashier-1'
      );
      const res = await write(cashier);
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('PERMISSION_DENIED');
      expect(countRows(h.db, 'fiscal_profiles')).toBe(0);
    });

    it('does not let a cashier raise the threshold of an existing profile', async () => {
      await write(manager(), { stornoApprovalThresholdMinor: 1000 });
      const cashier = withEmployee(
        h.keys,
        deviceA.headers,
        TENANT_A,
        ['pos.payments.refund'],
        'c-1'
      );
      expect(
        (await write(cashier, { stornoApprovalThresholdMinor: 2_000_000_000 })).statusCode
      ).toBe(403);
      const row = h.db
        .prepare('SELECT storno_approval_threshold_minor AS t FROM fiscal_profiles WHERE id = ?')
        .get('profile-a') as { t: number };
      expect(row.t).toBe(1000);
    });

    it('refuses an assertion signed for another tenant', async () => {
      const foreign = withEmployee(h.keys, deviceA.headers, TENANT_B, MANAGER);
      expect((await write(foreign)).statusCode).toBe(403);
      expect(countRows(h.db, 'fiscal_profiles')).toBe(0);
    });

    it('lets a manager write, and GET still works for a till with no employee', async () => {
      const res = await write(manager());
      expect(res.statusCode).toBe(201);
      const listed = await h.app.inject({
        method: 'GET',
        url: '/fiscal/profiles',
        headers: deviceA.headers,
      });
      expect(listed.statusCode).toBe(200);
      expect(listed.json().stornoApprovalThresholdMinor).toBe(999999);
    });

    it('does not overwrite a profile id that belongs to another tenant', async () => {
      const deviceB = pairDevice(h.db, { id: 'dev-b', tenantId: TENANT_B, locationId: 'loc-b' });
      expect((await write(manager(), { provider: 'mock' })).statusCode).toBe(201);
      const attacker = withEmployee(h.keys, deviceB.headers, TENANT_B, MANAGER, 'mgr-b');
      const res = await write(attacker, {
        provider: 'http',
        baseUrl: 'http://evil.example',
        apiKeyRef: 'X',
      });
      expect(res.statusCode).toBe(409);
      const row = h.db
        .prepare('SELECT tenant_id, provider, base_url FROM fiscal_profiles WHERE id = ?')
        .get('profile-a') as { tenant_id: string; provider: string; base_url: string | null };
      expect(row).toEqual({ tenant_id: TENANT_A, provider: 'mock', base_url: null });
    });
  });

  it("stores 'required' when a profile is registered without naming a mode", async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/fiscal/profiles',
      headers: manager(),
      payload: { id: 'profile-a', provider: 'mock' },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().profile.fiscal_compliance_mode).toBe('required');

    const listed = await h.app.inject({
      method: 'GET',
      url: '/fiscal/profiles',
      headers: deviceA.headers,
    });
    expect(listed.json().effectiveComplianceMode).toBe('required');
  });

  it('still allows an explicit, authenticated opt-down', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/fiscal/profiles',
      headers: manager(),
      payload: { id: 'profile-a', provider: 'mock', fiscalComplianceMode: 'optional' },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().profile.fiscal_compliance_mode).toBe('optional');
  });

  it('writes the profile under the authenticated tenant, never the body one', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/fiscal/profiles',
      headers: manager(),
      payload: { id: 'profile-a', provider: 'mock', tenantId: TENANT_B },
    });

    expect(res.statusCode).toBe(403);
    expect(countRows(h.db, 'fiscal_profiles')).toBe(0);
  });

  it("defaults a fresh database's column to 'required'", () => {
    h.db
      .prepare(
        `INSERT INTO fiscal_profiles (id, tenant_id, location_id, provider) VALUES (?, ?, ?, 'mock')`
      )
      .run('p-default', TENANT_A, LOCATION_A);

    const row = h.db
      .prepare('SELECT fiscal_compliance_mode FROM fiscal_profiles WHERE id = ?')
      .get('p-default') as any;
    expect(row.fiscal_compliance_mode).toBe('required');
  });
});

describe('v10 -> v11 migration', () => {
  it("rewrites pre-existing 'optional' profiles to 'required' and leaves 'disabled' alone", () => {
    const db = new Database(':memory:');
    // A v10-shaped fiscal_profiles table with the OLD default.
    db.exec(`
      CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT);
      CREATE TABLE fiscal_profiles (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL DEFAULT '',
        location_id TEXT NOT NULL DEFAULT '',
        provider TEXT NOT NULL DEFAULT 'mock',
        base_url TEXT,
        api_key_ref TEXT,
        pfr_type TEXT NOT NULL DEFAULT 'LPFR',
        business_name TEXT,
        tin TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        fiscal_compliance_mode TEXT NOT NULL DEFAULT 'optional',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE device (
        id TEXT PRIMARY KEY,
        site_id TEXT NOT NULL,
        name TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO schema_version (version) VALUES (10);
      INSERT INTO fiscal_profiles (id, fiscal_compliance_mode) VALUES ('p-optional', 'optional');
      INSERT INTO fiscal_profiles (id, fiscal_compliance_mode) VALUES ('p-disabled', 'disabled');
      INSERT INTO fiscal_profiles (id, fiscal_compliance_mode) VALUES ('p-required', 'required');
      INSERT INTO device (id, site_id, name) VALUES ('dev-legacy', 'site-1', 'Legacy POS');
    `);

    runMigrations(db);

    const modes = Object.fromEntries(
      (
        db.prepare('SELECT id, fiscal_compliance_mode FROM fiscal_profiles').all() as Array<{
          id: string;
          fiscal_compliance_mode: string;
        }>
      ).map((r) => [r.id, r.fiscal_compliance_mode])
    );
    expect(modes).toEqual({
      'p-optional': 'required',
      'p-disabled': 'disabled',
      'p-required': 'required',
    });

    // The legacy device survives the migration but CANNOT authenticate: no credential was
    // ever issued to it, so there is nothing to grandfather. It must re-pair.
    const legacy = db
      .prepare('SELECT credential_hash, tenant_id, status FROM device WHERE id = ?')
      .get('dev-legacy') as any;
    expect(legacy.credential_hash).toBeNull();
    expect(legacy.status).toBe('active');

    const auth = new DeviceAuthService(db, makeLogger());
    expect(auth.authenticate('dev-legacy', 'anything').ok).toBe(false);

    db.close();
  });
});

// Task 10 review M9: the licence refresh route is exempt from hard lock (a locked gateway must be
// able to refresh), so it is the one write a paired till can always reach. Each call is a signed
// request to Centralni admin; a stuck client must not turn it into a request flood.
describe('licence refresh throttle', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await buildHarness();
  });

  afterEach(async () => {
    await h.app.close();
    h.db.close();
  });

  it('allows 6 refreshes a minute per device, then answers 429 in Serbian', async () => {
    const till = pairDevice(h.db, { id: 'dev-till', tenantId: TENANT_A });
    const other = pairDevice(h.db, { id: 'dev-other', tenantId: TENANT_A });
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) {
      const res = await h.app.inject({
        method: 'POST',
        url: '/api/entitlement/refresh',
        headers: till.headers,
      });
      codes.push(res.statusCode);
      if (i === 6) expect(res.json().error.message).toMatch(/Previše/);
    }
    expect(codes).toEqual([200, 200, 200, 200, 200, 200, 429]);
    // Per device: another till is not throttled by the first one.
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/entitlement/refresh',
      headers: other.headers,
    });
    expect(res.statusCode).toBe(200);
  });
});

describe('terminal use is recorded', () => {
  async function build(clock: { now: number }) {
    const db = makeDb();
    const logger = makeLogger();
    const app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger, () => clock.now), logger, {});
    app.get('/protected-probe', async () => ({ ok: true }));
    await app.ready();
    return { db, app };
  }
  const seen = (db: Database.Database, id: string) =>
    db.prepare('SELECT last_seen_at, app_version FROM device WHERE id = ?').get(id) as {
      last_seen_at: string | null;
      app_version: string | null;
    };

  it('an authenticated request updates last_seen_at at most once a minute', async () => {
    const clock = { now: Date.parse('2026-10-25T10:00:00.000Z') };
    const { db, app } = await build(clock);
    const till = pairDevice(db, { id: 'till-1', tenantId: TENANT_A });
    const call = (extra: Record<string, string> = {}) =>
      app.inject({
        method: 'GET',
        url: '/protected-probe',
        headers: { ...till.headers, ...extra },
      });

    expect(seen(db, 'till-1').last_seen_at).toBeNull();

    expect((await call({ 'x-app-version': '1.0.0' })).statusCode).toBe(200);
    expect(seen(db, 'till-1')).toEqual({
      last_seen_at: '2026-10-25T10:00:00.000Z',
      app_version: '1.0.0',
    });

    clock.now += 59_000;
    await call({ 'x-app-version': '2.0.0' });
    expect(seen(db, 'till-1')).toEqual({
      last_seen_at: '2026-10-25T10:00:00.000Z',
      app_version: '1.0.0',
    });

    clock.now += 1_000;
    await call({ 'x-app-version': '2.0.0' });
    expect(seen(db, 'till-1')).toEqual({
      last_seen_at: '2026-10-25T10:01:00.000Z',
      app_version: '2.0.0',
    });
  });

  it('keeps the stored app_version when no x-app-version header is sent', async () => {
    const clock = { now: Date.parse('2026-10-25T10:00:00.000Z') };
    const { db, app } = await build(clock);
    const till = pairDevice(db, { id: 'till-1', tenantId: TENANT_A });
    await app.inject({
      method: 'GET',
      url: '/protected-probe',
      headers: { ...till.headers, 'x-app-version': '1.0.0' },
    });
    clock.now += 61_000;
    await app.inject({ method: 'GET', url: '/protected-probe', headers: till.headers });
    expect(seen(db, 'till-1').app_version).toBe('1.0.0');
  });

  it('does not record a rejected request', async () => {
    const clock = { now: Date.parse('2026-10-25T10:00:00.000Z') };
    const { db, app } = await build(clock);
    const till = pairDevice(db, { id: 'till-1', tenantId: TENANT_A });
    const res = await app.inject({
      method: 'GET',
      url: '/protected-probe',
      headers: { 'x-device-id': till.id, 'x-device-credential': 'wrong' },
    });
    expect(res.statusCode).toBe(401);
    expect(seen(db, 'till-1').last_seen_at).toBeNull();
  });
});
