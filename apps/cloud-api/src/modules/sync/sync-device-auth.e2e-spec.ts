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
import * as http from 'http';
import * as schema from '../../database/schema';
import { DevicesModule } from '../devices/devices.module';
import { DatabaseModule, DRIZZLE_DB, DATABASE_CONNECTION } from '../../database/database.module';
import { SyncController } from './sync.controller';
import { SyncService } from './sync.service';
import { SyncDeviceAuthGuard } from './sync-device-auth.guard';
import { OrderService } from '../orders/order.service';
import { PaymentService } from '../payments/payment.service';
import { RbacService } from '../auth/rbac.service';

type Row = Record<string, any>;
type HTTPRes = { status: number; body: any };

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '99999999-9999-4999-8999-999999999999';
const LOCATION_A = '22222222-2222-4222-8222-222222222222';

// ---------------------------------------------------------------------------
// Drizzle SQL predicate parser (eq / and) — same approach as device.e2e-spec.ts
// ---------------------------------------------------------------------------
function isColumnChunk(c: any): boolean {
  return (
    !!c &&
    typeof c === 'object' &&
    typeof c.name === 'string' &&
    !!c.table &&
    !('value' in c) &&
    !Array.isArray(c.queryChunks)
  );
}
function isParamChunk(c: any): boolean {
  return !!c && typeof c === 'object' && c.constructor?.name === 'Param';
}
function jsColumnName(col: any): string {
  const table = col?.table;
  if (table && typeof table === 'object') {
    for (const key of Object.keys(table)) {
      if (table[key] === col) return key;
    }
  }
  return col?.name;
}

interface Constraint {
  col: string;
  values: any[];
}

function collectConstraints(cond: any): Constraint[] {
  const out: Constraint[] = [];
  walk(cond);
  return out;

  function walk(node: any): void {
    if (!node || !Array.isArray(node.queryChunks)) return;
    let col: string | null = null;
    const values: any[] = [];
    for (const chunk of node.queryChunks) {
      if (isColumnChunk(chunk)) {
        col = jsColumnName(chunk);
      } else if (isParamChunk(chunk)) {
        values.push(chunk.value);
      } else if (chunk && typeof chunk.getSQL === 'function' && chunk.constructor?.name === 'SQL') {
        walk(chunk);
      }
    }
    if (col !== null) out.push({ col, values });
  }
}

function matchRow(row: Row, c: Constraint): boolean {
  if (c.values.length === 0) return row[c.col] === null || row[c.col] === undefined;
  return c.values[0] === row[c.col];
}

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
  let orderService: { create: jest.Mock };
  let paymentService: { capturePayment: jest.Mock };

  const SYNC = '/api/v1/sync/events';
  const DEVICES = '/api/v1/devices';

  /** A real device paired against tenant A, holding a real issued credential. */
  let deviceA: { id: string; credential: string };
  /** A real device paired against tenant B (a different, legitimate business). */
  let deviceB: { id: string; credential: string };

  const orderEvent = (eventId: string, overrides: Record<string, unknown> = {}) => ({
    eventId,
    gatewayId: 'gw-1',
    aggregateType: 'order',
    aggregateId: `client-order-${eventId}`,
    eventType: 'order.created.offline',
    occurredAt: '2026-08-18T10:30:00.000Z',
    payload: { clientOrderId: `client-order-${eventId}`, locationId: LOCATION_A },
    ...overrides,
  });

  async function pairDevice(tenantId: string, locationId?: string) {
    // Pairing codes are minted against `request.tenantId` (the stand-in middleware
    // below), so switch the acting tenant for the duration of this call.
    actingTenantId = tenantId;
    const gen = await httpCall(app, 'POST', `${DEVICES}/pairing-codes`, {
      tenantId,
      ...(locationId ? { locationId } : {}),
      deviceType: 'site_gateway',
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
      { id: '33333333-3333-4333-8333-333333333333', tenantId: TENANT_B },
    ]);
    store._seed(schema.devices, []);
    store._seed(schema.devicePairingCodes, []);
    store._seed(schema.syncInboxEvents, []);

    orderService = { create: jest.fn().mockResolvedValue({ id: 'order-1' }) };
    paymentService = { capturePayment: jest.fn().mockResolvedValue({ id: 'payment-1' }) };

    const moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule, DevicesModule],
      controllers: [SyncController],
      providers: [
        SyncService,
        SyncDeviceAuthGuard,
        { provide: OrderService, useValue: orderService },
        { provide: PaymentService, useValue: paymentService },
        // Void re-checks are covered in sync.service.spec.ts and the Postgres tier; deny here.
        { provide: RbacService, useValue: { canAccess: jest.fn().mockResolvedValue(false) } },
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
    deviceB = await pairDevice(TENANT_B);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    orderService.create.mockClear();
    paymentService.capturePayment.mockClear();
  });

  function inboxRows(): Row[] {
    return store._table(schema.syncInboxEvents);
  }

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
    expect(res.body).toEqual({ status: 'accepted', eventId: 'evt-valid' });
    expect(orderService.create).toHaveBeenCalledTimes(1);
    expect(orderService.create).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_A })
    );
    expect(inboxRows().some((r) => r.eventId === 'evt-valid' && r.tenantId === TENANT_A)).toBe(
      true
    );
  });

  it('still acks a replayed delivery as a duplicate (idempotency survives the auth change)', async () => {
    const res = await httpCall(app, 'POST', SYNC, orderEvent('evt-valid'), {
      'x-device-id': deviceA.id,
      'x-device-credential': deviceA.credential,
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'duplicate', eventId: 'evt-valid' });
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
      eventId: 'evt-revoked-payment',
      gatewayId: 'gw-1',
      aggregateType: 'order',
      aggregateId: 'client-order-rev',
      eventType: 'order.payment_recorded.offline',
      occurredAt: '2026-08-18T10:30:00.000Z',
      payload: {
        clientOrderId: 'client-order-rev',
        clientPaymentId: 'client-payment-rev',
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
      { ...paymentEvent, eventId: 'evt-revoked-payment-2' },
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
        eventId: 'evt-void-malformed',
        gatewayId: 'forged-gateway-id',
        aggregateType: 'order',
        aggregateId: 'client-order-void',
        eventType: 'order.payment_voided.offline',
        occurredAt: '2026-09-30T10:30:00.000Z',
        payload: { clientOrderId: 'client-order-void', clientPaymentId: 'not-a-uuid' },
      },
      { 'x-device-id': deviceA.id, 'x-device-credential': deviceA.credential }
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'rejected', eventId: 'evt-void-malformed' });
    const audits = store
      ._table(schema.auditLogs)
      .filter((a: Row) => a.resourceId === 'evt-void-malformed');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      tenantId: TENANT_A,
      actorType: 'device',
      actorId: deviceA.id,
      action: 'sync.event_rejected',
      metadata: expect.objectContaining({ claimedGatewayId: 'forged-gateway-id' }),
    });
  });
});
