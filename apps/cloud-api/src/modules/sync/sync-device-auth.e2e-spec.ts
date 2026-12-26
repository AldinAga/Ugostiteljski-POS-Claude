/**
 * Sync ingest authentication — e2e (integration) spec.
 *
 * Exercises `POST /sync/events` through a REAL NestJS app over REAL HTTP: the real
 * SyncController + SyncDeviceAuthGuard + SyncService + the real DeviceService the
 * credential is issued by, with an in-memory store standing in for Drizzle (same
 * approach and store implementation style as device.e2e-spec.ts, so no PostgreSQL is
 * required). OrderService/PaymentService are the only test doubles — they are the
 * "did a real business effect happen?" probes these tests assert on.
 *
 * What this pins down (the fix for the unauthenticated-ingest hole): an event only
 * applies an effect if it arrives with a valid, non-revoked device credential, and it
 * always applies under the AUTHENTICATED device's tenant — never a tenant named in
 * the request body or the x-tenant-id header.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import * as http from 'http';
import { randomUUID } from 'crypto';
import * as schema from '../../database/schema';
import { DevicesModule } from '../devices/devices.module';
import { DatabaseModule, DRIZZLE_DB, DATABASE_CONNECTION } from '../../database/database.module';
import { SyncController } from './sync.controller';
import { SyncService } from './sync.service';
import { SyncDeviceAuthGuard } from './sync-device-auth.guard';
import { OrderService } from '../orders/order.service';
import { PaymentService } from '../payments/payment.service';
import { OrderAdoptionService } from './order-adoption.service';
import { FiscalMirrorService } from '../fiscal/fiscal-mirror.service';
import { EmployeeAssertionService } from '../auth/employee-assertion.service';
import { KdsOfflineSyncService } from './kds-offline-sync.service';
import { APP_FILTER } from '@nestjs/core';
import { ErrorFilter } from '../../common/filters/error.filter';
import {
  collectConstraints,
  jsColumnName,
  matchRow,
  type Row,
} from '../../../test/helpers/drizzle-predicate';

type HTTPRes = { status: number; body: any };

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '99999999-9999-4999-8999-999999999999';
const LOCATION_A = '22222222-2222-4222-8222-222222222222';
const LOCATION_B = '33333333-3333-4333-8333-333333333333';
const LOCATION_A2 = '88888888-8888-4888-8888-888888888888'; // same tenant, sibling location
const ORDER_OWN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORDER_SIBLING = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SESSION_SIBLING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

// ---------------------------------------------------------------------------
// In-memory Drizzle-like store
// ---------------------------------------------------------------------------
function createStore() {
  const data = new Map<any, Row[]>();

  const matching = (table: any, cond: any): Row[] => {
    const rows = data.get(table) ?? [];
    if (cond === undefined) return rows.slice();
    const cs = collectConstraints(cond);
    return rows.filter((r) => cs.every((c) => matchRow(r, c)));
  };

  const thenable = (rows: Row[]): any => {
    const p = Promise.resolve(rows);
    return {
      then: p.then.bind(p),
      catch: p.catch.bind(p),
      finally: p.finally.bind(p),
      returning: () => Promise.resolve(rows),
    };
  };

  const selectResult = (table: any, cond: any): any => {
    const rows = matching(table, cond);
    let limited = rows;
    const p = Promise.resolve().then(() => limited);
    const q: any = { then: p.then.bind(p), catch: p.catch.bind(p), finally: p.finally.bind(p) };
    q.limit = (n: number) => {
      limited = rows.slice(0, n);
      return Promise.resolve(limited);
    };
    return q;
  };

  const store: any = {
    _seed: (table: any, rows: Row[]) => data.set(table, rows.slice()),
    _table: (table: any) => data.get(table) ?? [],

    transaction: async (cb: (tx: any) => any) => {
      const snapshot = new Map<any, Row[]>();
      for (const [table, rows] of data.entries())
        snapshot.set(
          table,
          rows.map((r) => ({ ...r }))
        );
      try {
        return await cb(store);
      } catch (err) {
        data.clear();
        for (const [table, rows] of snapshot.entries()) data.set(table, rows);
        throw err;
      }
    },

    insert: (table: any) => ({
      values: (payload: any) => {
        const rows = Array.isArray(payload) ? payload : [payload];
        const doInsert = () => {
          for (const r of rows) {
            const list = data.get(table) ?? [];
            list.push({ ...r });
            data.set(table, list);
          }
          return rows;
        };
        return {
          then: (onFulfilled?: any, onRejected?: any) =>
            thenable(doInsert()).then(onFulfilled, onRejected),
          returning: () => Promise.resolve(doInsert()),
          // Real dedup on the conflict target columns, so a replayed sync event
          // resolves as a `duplicate` ack exactly as the unique index would make it.
          onConflictDoNothing: (opts: any) => {
            const targetCols: string[] = (opts?.target ?? []).map((c: any) => jsColumnName(c));
            const list = data.get(table) ?? [];
            const inserted = rows.filter(
              (r) => !list.some((existing) => targetCols.every((col) => existing[col] === r[col]))
            );
            for (const r of inserted) list.push({ ...r });
            data.set(table, list);
            return { returning: () => Promise.resolve(inserted) };
          },
        };
      },
    }),

    update: (table: any) => ({
      set: (fields: Record<string, any>) => ({
        where: (cond: any) => {
          const list = data.get(table) ?? [];
          const matched = list.filter((r) => collectConstraints(cond).every((c) => matchRow(r, c)));
          for (const r of matched) Object.assign(r, fields);
          return thenable(matched);
        },
      }),
    }),

    select: (_projection?: any) => ({
      from: (table: any) => ({
        where: (cond: any) => selectResult(table, cond),
      }),
    }),
  };

  return store;
}

// ---------------------------------------------------------------------------
// HTTP helper (no supertest dependency)
// ---------------------------------------------------------------------------
function httpCall(
  app: INestApplication,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<HTTPRes> {
  const server = app.getHttpServer();
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 3000;
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          'content-type': 'application/json',
          ...(payload !== undefined ? { 'content-length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          let parsed: any = data;
          try {
            parsed = data ? JSON.parse(data) : undefined;
          } catch {
            /* leave as raw text */
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Spec
// ---------------------------------------------------------------------------
describe('POST /sync/events — device-credential authentication (real app + in-memory store)', () => {
  let app: INestApplication;
  let store: any;
  let orderService: { create: jest.Mock; addItem: jest.Mock; sendItemsToKitchen: jest.Mock };
  let paymentService: { capturePayment: jest.Mock };
  let orderAdoption: {
    adoptForDevice: jest.Mock;
    getSnapshot: jest.Mock;
    releaseForDevice: jest.Mock;
  };

  const SYNC = '/api/v1/sync/events';
  const DEVICES = '/api/v1/devices';

  /** A real device paired against tenant A, holding a real issued credential. */
  let deviceA: { id: string; credential: string };
  /** A real device paired against tenant B (a different, legitimate business). */
  let deviceB: { id: string; credential: string };

  /**
   * The Site Gateway mints every eventId and client id with randomUUID(), and the DTO now
   * refuses anything else (see sync.dto.ts), so tests name their ids by label and get a
   * stable UUID per label.
   */
  const uuids = new Map<string, string>();
  const U = (label: string): string => {
    if (!uuids.has(label)) uuids.set(label, randomUUID());
    return uuids.get(label)!;
  };

  const orderEvent = (label: string, overrides: Record<string, unknown> = {}) => ({
    eventId: U(label),
    gatewayId: 'gw-1',
    aggregateType: 'order',
    aggregateId: U(`order:${label}`),
    eventType: 'order.created.offline',
    occurredAt: '2026-08-18T10:30:00.000Z',
    payload: { clientOrderId: U(`order:${label}`), locationId: LOCATION_A },
    ...overrides,
  });

  async function pairDevice(tenantId: string, locationId?: string, deviceType = 'site_gateway') {
    // Pairing codes are minted against `request.tenantId` (the stand-in middleware
    // below), so switch the acting tenant for the duration of this call.
    actingTenantId = tenantId;
    const gen = await httpCall(app, 'POST', `${DEVICES}/pairing-codes`, {
      tenantId,
      ...(locationId ? { locationId } : {}),
      deviceType,
    });
    expect(gen.status).toBe(201);
    const redeem = await httpCall(app, 'POST', `${DEVICES}/pairing-codes/redeem`, {
      code: gen.body.code,
      name: `Gateway ${tenantId.slice(0, 4)}`,
    });
    expect(redeem.status).toBe(201);
    return { id: redeem.body.deviceId as string, credential: redeem.body.credential as string };
  }

  let actingTenantId = TENANT_A;

  beforeAll(async () => {
    store = createStore();
    store._seed(schema.locations, [
      { id: LOCATION_A, tenantId: TENANT_A },
      { id: LOCATION_B, tenantId: TENANT_B },
    ]);
    store._seed(schema.devices, []);
    store._seed(schema.devicePairingCodes, []);
    store._seed(schema.syncInboxEvents, []);
    store._seed(schema.orders, [
      { id: ORDER_OWN, tenantId: TENANT_A, locationId: LOCATION_A },
      { id: ORDER_SIBLING, tenantId: TENANT_A, locationId: LOCATION_A2 },
    ]);
    store._seed(schema.cashSessions, [
      { id: SESSION_SIBLING, tenantId: TENANT_A, locationId: LOCATION_A2 },
    ]);

    orderService = {
      create: jest.fn().mockResolvedValue({ id: 'order-1' }),
      addItem: jest.fn().mockResolvedValue({}),
      sendItemsToKitchen: jest.fn().mockResolvedValue({}),
    };
    paymentService = { capturePayment: jest.fn().mockResolvedValue({ id: 'payment-1' }) };
    orderAdoption = {
      adoptForDevice: jest.fn().mockResolvedValue({ id: 'adopted' }),
      getSnapshot: jest.fn().mockResolvedValue({ id: 'snap' }),
      releaseForDevice: jest.fn().mockResolvedValue({ released: true }),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [
        // DeviceController reads employeeAssertion.* through ConfigService; no env file, so the
        // harness stays hermetic and trust-keys answers 503 (not configured) as in a bare install.
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        DatabaseModule,
        DevicesModule,
      ],
      controllers: [SyncController],
      providers: [
        SyncService,
        SyncDeviceAuthGuard,
        { provide: OrderService, useValue: orderService },
        { provide: PaymentService, useValue: paymentService },
        { provide: OrderAdoptionService, useValue: orderAdoption },
        // Fiscal events are covered in sync.service.spec.ts and the Postgres tier.
        { provide: FiscalMirrorService, useValue: { apply: jest.fn() } },
        // The KDS mirror routes are covered in kds-sync-mirror.postgres.spec.ts.
        { provide: KdsOfflineSyncService, useValue: {} },
        // The production error envelope (AppModule registers it the same way), so the wire shape
        // of a refusal is what the gateway's outbox actually classifies.
        { provide: APP_FILTER, useClass: ErrorFilter },
        // Void authorization is covered in sync.service.spec.ts and the Postgres tier; refuse here.
        {
          provide: EmployeeAssertionService,
          useValue: {
            verify: jest.fn().mockReturnValue({ ok: false, reason: 'TEST' }),
            findActiveEmployee: jest.fn().mockResolvedValue(null),
          },
        },
      ],
    })
      .overrideProvider(DRIZZLE_DB)
      .useValue(store)
      .overrideProvider(DATABASE_CONNECTION)
      .useValue(store)
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    // Stand-in for TenancyGuard, which is not active in this spec (only
    // DatabaseModule + DevicesModule + the sync pieces are imported). It supplies
    // DeviceController's authenticated-tenant context for pairing-code minting.
    // NOTE: it deliberately does NOT touch /sync/events' tenancy — that route's
    // tenant is resolved by SyncDeviceAuthGuard from the device credential alone,
    // which is exactly what these tests exercise.
    app.use((req: any, _res: any, next: any) => {
      if (!req.url.includes('/sync/')) req.tenantId = actingTenantId;
      next();
    });
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      })
    );
    await app.init();
    await app.listen(0);

    deviceA = await pairDevice(TENANT_A, LOCATION_A);
    // A gateway code needs a location now (device.service generatePairingCode).
    deviceB = await pairDevice(TENANT_B, LOCATION_B);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    orderService.create.mockClear();
    orderService.addItem.mockClear();
    orderService.sendItemsToKitchen.mockClear();
    paymentService.capturePayment.mockClear();
  });

  function inboxRows(): Row[] {
    return store._table(schema.syncInboxEvents);
  }

  describe('order adoption routes (/sync/orders/:id/adopt, /snapshot)', () => {
    const ORDER = '44444444-4444-4444-8444-444444444444';
    const auth = () => ({
      'x-device-id': deviceA.id,
      'x-device-credential': deviceA.credential,
    });

    beforeEach(() => {
      orderAdoption.adoptForDevice.mockClear();
      orderAdoption.getSnapshot.mockClear();
    });

    it('refuses an unauthenticated adopt (401) and claims nothing', async () => {
      const res = await httpCall(app, 'POST', `/api/v1/sync/orders/${ORDER}/adopt`);
      expect(res.status).toBe(401);
      expect(orderAdoption.adoptForDevice).not.toHaveBeenCalled();
    });

    it("scopes the adopt to the AUTHENTICATED device's tenant, location and id -- headers can't widen it", async () => {
      const expected = {
        tableId: '55555555-5555-4555-8555-555555555555',
        version: '3@2026-10-02T10:00:00.000Z',
      };
      const res = await httpCall(app, 'POST', `/api/v1/sync/orders/${ORDER}/adopt`, expected, {
        ...auth(),
        'x-location-id': '33333333-3333-4333-8333-333333333333',
      });
      expect(res.status).toBe(200);
      expect(orderAdoption.adoptForDevice).toHaveBeenCalledWith(
        { tenantId: TENANT_A, locationId: LOCATION_A, deviceId: deviceA.id },
        ORDER,
        expected
      );
    });

    it('refuses an adopt that does not name the table and version it validated (400)', async () => {
      const res = await httpCall(app, 'POST', `/api/v1/sync/orders/${ORDER}/adopt`, {}, auth());
      expect(res.status).toBe(400);
      expect(orderAdoption.adoptForDevice).not.toHaveBeenCalled();
    });

    it("release goes to the authenticated device's own scope", async () => {
      orderAdoption.releaseForDevice.mockResolvedValue({ released: true });
      const res = await httpCall(
        app,
        'POST',
        `/api/v1/sync/orders/${ORDER}/release`,
        undefined,
        auth()
      );
      expect(res.status).toBe(200);
      expect(orderAdoption.releaseForDevice).toHaveBeenCalledWith(
        { tenantId: TENANT_A, locationId: LOCATION_A, deviceId: deviceA.id },
        ORDER
      );
    });

    it('refuses a device bound to no location (403): there is nothing to scope to', async () => {
      // A code can no longer mint such a gateway; one registered before that rule (or by hand in
      // the database) can still exist, so the route's refusal is still owed.
      const row = store._table(schema.devices).find((d: any) => d.id === deviceB.id);
      const bound = row.locationId;
      row.locationId = null;
      try {
        const res = await httpCall(app, 'GET', `/api/v1/sync/orders/${ORDER}/snapshot`, undefined, {
          'x-device-id': deviceB.id,
          'x-device-credential': deviceB.credential,
        });
        expect(res.status).toBe(403);
        expect(orderAdoption.getSnapshot).not.toHaveBeenCalled();
      } finally {
        row.locationId = bound;
      }
    });

    it('refuses (422, cloud envelope) a location-A device creating an order at location B, and creates nothing', async () => {
      const event = orderEvent('wrong-location', {
        payload: {
          clientOrderId: U('order:wrong-location'),
          locationId: '66666666-6666-4666-8666-666666666666',
          tableId: '77777777-7777-4777-8777-777777777777',
        },
      });
      const res = await httpCall(app, 'POST', SYNC, event, auth());
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).toContain('SYNC_EVENT_LOCATION_MISMATCH');
      expect(orderService.create).not.toHaveBeenCalled();
    });

    it('marks a matching-location table bill as managed by the delivering device', async () => {
      const event = orderEvent('right-location', {
        payload: {
          clientOrderId: U('order:right-location'),
          locationId: LOCATION_A,
          tableId: '77777777-7777-4777-8777-777777777777',
        },
      });
      const res = await httpCall(app, 'POST', SYNC, event, auth());
      expect(res.status).toBe(200);
      expect(orderService.create).toHaveBeenCalledWith(
        expect.objectContaining({ locationId: LOCATION_A, adoptedByDeviceId: deviceA.id })
      );
    });

    it('rejects a malformed order id with 400', async () => {
      const res = await httpCall(
        app,
        'GET',
        `/api/v1/sync/orders/not-a-uuid/snapshot`,
        undefined,
        auth()
      );
      expect(res.status).toBe(400);
      expect(orderAdoption.getSnapshot).not.toHaveBeenCalled();
    });
  });

  // A till or kitchen screen no longer gets a typed pairing code (it pairs through its gateway), so
  // the non-gateway device that still holds a cloud credential here is a print agent.
  it('refuses a non-gateway device (print_agent) on its own valid credential with 403 and applies NO business effect', async () => {
    const till = await pairDevice(TENANT_A, LOCATION_A, 'print_agent');
    const res = await httpCall(app, 'POST', SYNC, orderEvent('evt-till'), {
      'x-device-id': till.id,
      'x-device-credential': till.credential,
    });
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).toContain('SYNC_DEVICE_GATEWAY_ONLY');
    expect(orderService.create).not.toHaveBeenCalled();

    // The same till cannot read another till's bill, take over a QR bill, or read the KDS mirror.
    const tillAuth = { 'x-device-id': till.id, 'x-device-credential': till.credential };
    const ORDER = '44444444-4444-4444-8444-444444444444';
    orderAdoption.adoptForDevice.mockClear();
    for (const [method, path, body] of [
      ['GET', `/api/v1/sync/orders/${ORDER}/snapshot`, undefined],
      ['POST', `/api/v1/sync/orders/${ORDER}/adopt`, { tableId: U('t'), version: '1@x' }],
      ['POST', `/api/v1/sync/orders/${ORDER}/release`, undefined],
      ['GET', '/api/v1/sync/kds/mirror', undefined],
      ['GET', '/api/v1/sync/kds/boards', undefined],
    ] as const) {
      const r = await httpCall(app, method, path, body, tillAuth);
      expect([method, path, r.status]).toEqual([method, path, 403]);
    }
    expect(orderAdoption.adoptForDevice).not.toHaveBeenCalled();
    // Control: the same event from the gateway of the same tenant is applied.
    const ok = await httpCall(app, 'POST', SYNC, orderEvent('evt-till'), {
      'x-device-id': deviceA.id,
      'x-device-credential': deviceA.credential,
    });
    expect(ok.status).toBe(200);
  });

  it('rejects an unauthenticated delivery with 401 and applies NO business effect', async () => {
    const before = inboxRows().length;

    const res = await httpCall(app, 'POST', SYNC, orderEvent('evt-anon', { tenantId: TENANT_A }));

    expect(res.status).toBe(401);
    // The whole vulnerability, pinned: an anonymous caller who knows a real
    // tenantId + locationId creates nothing.
    expect(orderService.create).not.toHaveBeenCalled();
    expect(inboxRows()).toHaveLength(before);
  });

  it('rejects a delivery whose credential is wrong for a real device id', async () => {
    const res = await httpCall(app, 'POST', SYNC, orderEvent('evt-wrong-cred'), {
      'x-device-id': deviceA.id,
      'x-device-credential': 'f'.repeat(64),
    });

    expect(res.status).toBe(401);
    expect(orderService.create).not.toHaveBeenCalled();
  });

  it('rejects a delivery for an unknown device id', async () => {
    const res = await httpCall(app, 'POST', SYNC, orderEvent('evt-unknown-device'), {
      'x-device-id': 'not-a-real-device',
      'x-device-credential': deviceA.credential,
    });

    expect(res.status).toBe(401);
    expect(orderService.create).not.toHaveBeenCalled();
  });

  it("rejects device B's real credential presented under device A's id (credentials are not interchangeable)", async () => {
    const res = await httpCall(app, 'POST', SYNC, orderEvent('evt-mismatched-pair'), {
      'x-device-id': deviceA.id,
      'x-device-credential': deviceB.credential,
    });

    expect(res.status).toBe(401);
    expect(orderService.create).not.toHaveBeenCalled();
  });

  it('accepts a valid credential and applies the effect under the DEVICE tenant', async () => {
    const res = await httpCall(app, 'POST', SYNC, orderEvent('evt-valid'), {
      'x-device-id': deviceA.id,
      'x-device-credential': deviceA.credential,
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'accepted', eventId: U('evt-valid') });
    expect(orderService.create).toHaveBeenCalledTimes(1);
    expect(orderService.create).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_A })
    );
    expect(inboxRows().some((r) => r.eventId === U('evt-valid') && r.tenantId === TENANT_A)).toBe(
      true
    );
  });

  it('still acks a replayed delivery as a duplicate (idempotency survives the auth change)', async () => {
    const res = await httpCall(app, 'POST', SYNC, orderEvent('evt-valid'), {
      'x-device-id': deviceA.id,
      'x-device-credential': deviceA.credential,
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'duplicate', eventId: U('evt-valid') });
  });

  it('applies the effect under the device tenant when the body omits tenantId entirely', async () => {
    const res = await httpCall(app, 'POST', SYNC, orderEvent('evt-no-body-tenant'), {
      'x-device-id': deviceA.id,
      'x-device-credential': deviceA.credential,
    });

    expect(res.status).toBe(200);
    expect(orderService.create).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_A })
    );
  });

  it("rejects a valid tenant-A device delivering an event labelled with tenant B's tenantId — and applies NO effect", async () => {
    const before = inboxRows().length;

    const res = await httpCall(
      app,
      'POST',
      SYNC,
      orderEvent('evt-cross-tenant', { tenantId: TENANT_B }),
      {
        'x-device-id': deviceA.id,
        'x-device-credential': deviceA.credential,
      }
    );

    expect(res.status).toBe(403);
    // Rejected outright rather than silently re-labelled to tenant A.
    expect(orderService.create).not.toHaveBeenCalled();
    expect(inboxRows()).toHaveLength(before);
  });

  it('rejects a valid tenant-A device sending an x-tenant-id header for tenant B', async () => {
    const res = await httpCall(app, 'POST', SYNC, orderEvent('evt-cross-tenant-header'), {
      'x-device-id': deviceA.id,
      'x-device-credential': deviceA.credential,
      'x-tenant-id': TENANT_B,
    });

    expect(res.status).toBe(403);
    expect(orderService.create).not.toHaveBeenCalled();
  });

  it('rejects a revoked device, even presenting its real credential, and applies NO cash payment', async () => {
    const doomed = await pairDevice(TENANT_A, LOCATION_A);

    const paymentEvent = {
      eventId: U('evt-revoked-payment'),
      gatewayId: 'gw-1',
      aggregateType: 'order',
      aggregateId: U('order-rev'),
      eventType: 'order.payment_recorded.offline',
      occurredAt: '2026-08-18T10:30:00.000Z',
      payload: {
        clientOrderId: U('order-rev'),
        clientPaymentId: U('payment-rev'),
        locationId: LOCATION_A,
        methodType: 'cash',
        amountMinor: 150000,
      },
    };

    // Sanity: while active, this device CAN record a payment.
    const okRes = await httpCall(app, 'POST', SYNC, paymentEvent, {
      'x-device-id': doomed.id,
      'x-device-credential': doomed.credential,
    });
    expect(okRes.status).toBe(200);
    expect(paymentService.capturePayment).toHaveBeenCalledTimes(1);
    paymentService.capturePayment.mockClear();

    actingTenantId = TENANT_A;
    const revokeRes = await httpCall(app, 'POST', `${DEVICES}/${doomed.id}/revoke`, {});
    expect(revokeRes.status).toBe(201);

    const res = await httpCall(
      app,
      'POST',
      SYNC,
      { ...paymentEvent, eventId: U('evt-revoked-payment-2') },
      {
        'x-device-id': doomed.id,
        'x-device-credential': doomed.credential,
      }
    );

    expect(res.status).toBe(401);
    expect(paymentService.capturePayment).not.toHaveBeenCalled();
  });

  it('never echoes the credential back in a response body', async () => {
    const res = await httpCall(app, 'POST', SYNC, orderEvent('evt-echo'), {
      'x-device-id': deviceA.id,
      'x-device-credential': 'e'.repeat(64),
    });

    expect(res.status).toBe(401);
    expect(JSON.stringify(res.body)).not.toContain('e'.repeat(64));
  });

  // N1 at the boundary that DECIDES the actor: the controller must hand the guard's
  // authenticated device to the service. A service-level test cannot see this wiring.
  it('audits a rejected event under the AUTHENTICATED device, never the body gatewayId, and says rejected', async () => {
    const res = await httpCall(
      app,
      'POST',
      SYNC,
      {
        eventId: U('evt-void-malformed'),
        gatewayId: 'forged-gateway-id',
        aggregateType: 'order',
        aggregateId: U('order-void'),
        eventType: 'order.payment_voided.offline',
        occurredAt: '2026-09-30T10:30:00.000Z',
        // clientPaymentId of a void is deliberately left to the service's own audited
        // `rejected` path (sync.dto.ts explains why), so this still reaches it.
        payload: { clientOrderId: U('order-void'), clientPaymentId: 'not-a-uuid' },
      },
      { 'x-device-id': deviceA.id, 'x-device-credential': deviceA.credential }
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'rejected', eventId: U('evt-void-malformed') });
    const audits = store
      ._table(schema.auditLogs)
      .filter((a: Row) => a.resourceId === U('evt-void-malformed'));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      tenantId: TENANT_A,
      actorType: 'device',
      actorId: deviceA.id,
      action: 'sync.event_rejected',
      metadata: expect.objectContaining({ claimedGatewayId: 'forged-gateway-id' }),
    });
  });

  /**
   * Malformed ids used to reach PostgreSQL (`invalid input syntax for type uuid`) and come
   * back as 500 — which the gateway's outbox must treat as transient and retry forever. A 400
   * here is what lets it dead-letter the event instead, visibly, for a person to look at.
   */
  describe('malformed ids are a 400, before any effect', () => {
    const auth = () => ({ 'x-device-id': deviceA.id, 'x-device-credential': deviceA.credential });

    const event = (eventType: string, payload: Record<string, unknown>) => ({
      eventId: randomUUID(),
      gatewayId: 'gw-1',
      aggregateType: 'order',
      aggregateId: randomUUID(),
      eventType,
      occurredAt: '2026-10-01T10:30:00.000Z',
      payload,
    });

    it('rejects a non-UUID eventId with 400 and applies NO effect', async () => {
      const before = inboxRows().length;

      const res = await httpCall(
        app,
        'POST',
        SYNC,
        orderEvent('evt-bad-id', { eventId: 'evt-1' }),
        auth()
      );

      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('eventId');
      expect(orderService.create).not.toHaveBeenCalled();
      expect(inboxRows()).toHaveLength(before);
    });

    const order = () => randomUUID();
    const cases: Array<[string, string, Record<string, unknown>]> = [
      ['order.created.offline', 'clientOrderId', { clientOrderId: 'x-1', locationId: LOCATION_A }],
      ['order.created.offline', 'locationId', { clientOrderId: order(), locationId: 'loc-1' }],
      [
        'order.created.offline',
        'employeeId',
        { clientOrderId: order(), locationId: LOCATION_A, employeeId: '' },
      ],
      [
        'order.created.offline',
        'tableId',
        { clientOrderId: order(), locationId: LOCATION_A, tableId: 'T5' },
      ],
      [
        'order.item_added.offline',
        'clientItemId',
        { clientOrderId: order(), clientItemId: 'item-1', productName: 'Kafa', quantity: 1 },
      ],
      [
        'order.item_added.offline',
        'productId',
        {
          clientOrderId: order(),
          clientItemId: randomUUID(),
          productId: 'espresso',
          productName: 'Kafa',
          quantity: 1,
        },
      ],
      [
        'order.item_added.offline',
        'modifiers[0].modifierId',
        {
          clientOrderId: order(),
          clientItemId: randomUUID(),
          productName: 'Kafa',
          quantity: 1,
          modifiers: [{ modifierId: 'mleko', name: 'Mleko' }],
        },
      ],
      [
        'order.sent_to_kitchen.offline',
        'itemIds[1]',
        { clientOrderId: order(), itemIds: [randomUUID(), 'item-2'] },
      ],
      [
        'order.payment_recorded.offline',
        'clientPaymentId',
        {
          clientOrderId: order(),
          clientPaymentId: 'pay-1',
          locationId: LOCATION_A,
          amountMinor: 1,
        },
      ],
      [
        'order.payment_recorded.offline',
        'cashSessionId',
        {
          clientOrderId: order(),
          clientPaymentId: randomUUID(),
          locationId: LOCATION_A,
          amountMinor: 1,
          cashSessionId: 'kasa-1',
        },
      ],
      [
        'order.payment_voided.offline',
        'clientOrderId',
        { clientOrderId: 'order-1', clientPaymentId: randomUUID() },
      ],
      [
        'order.item_voided.offline',
        'employeeId',
        { clientOrderId: order(), clientItemId: randomUUID(), employeeId: 'konobar-1' },
      ],
    ];

    it.each(cases)(
      'rejects %s with a malformed payload.%s with 400 and applies NO effect',
      async (eventType, field, payload) => {
        const before = inboxRows().length;

        const res = await httpCall(app, 'POST', SYNC, event(eventType, payload), auth());

        expect(res.status).toBe(400);
        // The reason names the offending field, so a dead-lettered row on the gateway says why.
        expect(JSON.stringify(res.body)).toContain(`payload.${field}`);
        expect(orderService.create).not.toHaveBeenCalled();
        expect(paymentService.capturePayment).not.toHaveBeenCalled();
        expect(inboxRows()).toHaveLength(before);
      }
    );

    it('still accepts a fully-UUID event with every optional id present (positive control)', async () => {
      const res = await httpCall(
        app,
        'POST',
        SYNC,
        event('order.created.offline', {
          clientOrderId: randomUUID(),
          locationId: LOCATION_A,
          tableId: randomUUID(),
          areaId: randomUUID(),
          employeeId: randomUUID(),
        }),
        auth()
      );

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('accepted');
      expect(orderService.create).toHaveBeenCalledTimes(1);
    });

    it('treats null optional ids as absent, as the gateway sends them', async () => {
      const res = await httpCall(
        app,
        'POST',
        SYNC,
        event('order.created.offline', {
          clientOrderId: randomUUID(),
          locationId: LOCATION_A,
          tableId: null,
          areaId: null,
          employeeId: null,
        }),
        auth()
      );

      expect(res.status).toBe(200);
    });
  });

  /**
   * Review N5: an authorization refusal of a void must reach the gateway as a 422 in cloud-api's
   * own error envelope -- that exact shape (statusCode equal to the HTTP status, plus message) is
   * what master's outbox (isCloudErrorEnvelope) counts toward dead-lettering. A 2xx would be
   * marked delivered and a bare 422 from a proxy would be retried forever.
   */
  it('refuses an unauthorised void with a 422 cloud error envelope on the wire, and audits it', async () => {
    const VOID_EVENT_ID = '3c3c3c3c-3c3c-4c3c-8c3c-3c3c3c3c3c3c';
    const res = await httpCall(
      app,
      'POST',
      SYNC,
      {
        eventId: VOID_EVENT_ID,
        gatewayId: 'gw-a',
        aggregateType: 'order',
        aggregateId: '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f',
        eventType: 'order.payment_voided.offline',
        occurredAt: new Date().toISOString(),
        payload: {
          clientOrderId: '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f',
          clientPaymentId: '1e1e1e1e-1e1e-4e1e-8e1e-1e1e1e1e1e1e',
          employeeId: '2d2d2d2d-2d2d-4d2d-8d2d-2d2d2d2d2d2d',
          employeeAssertion: 'not-a-valid-assertion',
        },
      },
      { 'x-device-id': deviceA.id, 'x-device-credential': deviceA.credential }
    );

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      statusCode: 422,
      message: expect.stringContaining('employee_assertion_invalid'),
    });
    // Same predicate the gateway outbox uses to tell a cloud verdict from a proxy's 4xx.
    expect(res.body.statusCode).toBe(res.status);
    expect(JSON.stringify(res.body)).not.toContain('not-a-valid-assertion');
    const audits = store
      ._table(schema.auditLogs)
      .filter((a: Row) => a.resourceId === VOID_EVENT_ID);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorId: deviceA.id,
      action: 'sync.event_rejected',
      metadata: expect.objectContaining({ reason: 'employee_assertion_invalid' }),
    });
    expect(JSON.stringify(audits[0].metadata)).not.toContain('not-a-valid-assertion');
  });

  /**
   * A device bound to location A (tenant A) must not change a bill of sibling location A2 of the
   * same tenant by naming its order id. Refused with the audited 422, applied nowhere.
   */
  describe('offline events are scoped to the device location', () => {
    const auth = () => ({ 'x-device-id': deviceA.id, 'x-device-credential': deviceA.credential });
    const ev = (eventType: string, payload: Record<string, unknown>) => ({
      eventId: randomUUID(),
      gatewayId: 'gw-1',
      aggregateType: 'order',
      aggregateId: randomUUID(),
      eventType,
      occurredAt: '2026-12-14T10:30:00.000Z',
      payload,
    });
    const item = (orderId: string) => ({
      clientOrderId: orderId,
      clientItemId: randomUUID(),
      productName: 'Kafa',
      quantity: 1,
      unitPriceMinor: 100,
    });
    const pay = (orderId: string, extra: Record<string, unknown> = {}) => ({
      clientOrderId: orderId,
      clientPaymentId: randomUUID(),
      locationId: LOCATION_A,
      amountMinor: 100,
      ...extra,
    });

    it.each([
      [
        'item_added on a sibling-location order',
        'order.item_added.offline',
        () => item(ORDER_SIBLING),
      ],
      [
        'sent_to_kitchen on a sibling-location order',
        'order.sent_to_kitchen.offline',
        () => ({ clientOrderId: ORDER_SIBLING, itemIds: [randomUUID()] }),
      ],
      [
        'payment on a sibling-location order',
        'order.payment_recorded.offline',
        () => pay(ORDER_SIBLING),
      ],
      [
        'payment claiming a sibling locationId',
        'order.payment_recorded.offline',
        () => pay(ORDER_OWN, { locationId: LOCATION_A2 }),
      ],
      [
        'payment into a sibling-location cash session',
        'order.payment_recorded.offline',
        () => pay(ORDER_OWN, { cashSessionId: SESSION_SIBLING }),
      ],
    ])('refuses %s (422), audits it and applies nothing', async (_n, type, payload) => {
      const e = ev(type, payload());
      const res = await httpCall(app, 'POST', SYNC, e, auth());
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).toContain('SYNC_EVENT_LOCATION_MISMATCH');
      expect(orderService.addItem).not.toHaveBeenCalled();
      expect(orderService.sendItemsToKitchen).not.toHaveBeenCalled();
      expect(paymentService.capturePayment).not.toHaveBeenCalled();
      expect(inboxRows().some((r) => r.eventId === e.eventId)).toBe(false);
      expect(
        store
          ._table(schema.auditLogs)
          .some((a: Row) => a.resourceId === e.eventId && a.action === 'sync.event_rejected')
      ).toBe(true);
    });

    it('still applies the same events on the device own location (positive control)', async () => {
      const a = await httpCall(
        app,
        'POST',
        SYNC,
        ev('order.item_added.offline', item(ORDER_OWN)),
        auth()
      );
      const b = await httpCall(
        app,
        'POST',
        SYNC,
        ev('order.payment_recorded.offline', pay(ORDER_OWN)),
        auth()
      );
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      expect(orderService.addItem).toHaveBeenCalledTimes(1);
      expect(paymentService.capturePayment).toHaveBeenCalledTimes(1);
    });
  });
});
