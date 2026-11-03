/**
 * Devices — e2e (integration) spec: pairing code generate -> redeem -> revoke.
 *
 * Exercises the real DevicesModule + DeviceController through a real NestJS app
 * with a real ValidationPipe (same config as main.ts), but with an in-memory
 * store standing in for Drizzle (DRIZZLE_DB / DATABASE_CONNECTION) so no real
 * PostgreSQL is required. Only DatabaseModule + DevicesModule are imported (not
 * the full AppModule), so the global auth/RBAC/subscription guards are not
 * active here — this spec exercises DeviceController/DeviceService routing and
 * business logic (code expiry, single-use, credential issuance), not RBAC
 * enforcement (covered separately by rbac-enforcement.e2e-spec.ts's pattern).
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import * as http from 'http';
import * as crypto from 'node:crypto';
import * as schema from '../../database/schema';
import { DevicesModule } from './devices.module';
import { DatabaseModule, DRIZZLE_DB, DATABASE_CONNECTION } from '../../database/database.module';

type Row = Record<string, any>;
type HTTPRes = { status: number; body: any };

const TENANT = '11111111-1111-4111-8111-111111111111';
const LOCATION = '22222222-2222-4222-8222-222222222222';

// ---------------------------------------------------------------------------
// Drizzle SQL predicate parser (eq / and) — same approach as catalog.e2e-spec.ts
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
  /** True for drizzle's ne(): the row must differ from the bound value. */
  ne?: boolean;
  /** True for drizzle's gt(): the row's value must be later/greater than the bound value. */
  gt?: boolean;
}

function collectConstraints(cond: any): Constraint[] {
  const out: Constraint[] = [];
  walk(cond);
  return out;

  function walk(node: any): void {
    if (!node || !Array.isArray(node.queryChunks)) return;
    let col: string | null = null;
    const values: any[] = [];
    let ne = false;
    let gt = false;
    for (const chunk of node.queryChunks) {
      if (
        chunk?.constructor?.name === 'StringChunk' &&
        Array.isArray(chunk.value) &&
        chunk.value.some((v: string) => v.includes('<>'))
      ) {
        ne = true;
      } else if (
        chunk?.constructor?.name === 'StringChunk' &&
        Array.isArray(chunk.value) &&
        chunk.value.some((v: string) => v.trim() === '>')
      ) {
        // The pairing claim's `expires_at > now`: compared, not read as equality.
        gt = true;
      } else if (isColumnChunk(chunk)) {
        col = jsColumnName(chunk);
      } else if (isParamChunk(chunk)) {
        values.push(chunk.value);
      } else if (chunk && typeof chunk.getSQL === 'function' && chunk.constructor?.name === 'SQL') {
        walk(chunk);
      }
    }
    if (col !== null) out.push({ col, values, ne, gt });
  }
}

function matchRow(row: Row, c: Constraint): boolean {
  // A constraint with no captured Param value corresponds to a value-less
  // predicate like `isNull(col)` (`sql`${col} is null``) — there's no bound
  // parameter to compare, so treat it as an IS NULL check. This is needed for
  // the atomic pairing-code redemption claim (`WHERE id = ? AND redeemedAt IS
  // NULL`) exercised by the TOCTOU race test below.
  if (c.values.length === 0) return row[c.col] === null || row[c.col] === undefined;
  if (c.gt) {
    const value = (v: any) => (v instanceof Date ? v.getTime() : v);
    return value(row[c.col]) > value(c.values[0]);
  }
  return c.ne ? c.values[0] !== row[c.col] : c.values[0] === row[c.col];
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

    // Snapshot/rollback so a thrown error inside the callback (e.g. the pairing-code
    // redemption's lost-the-race rejection) undoes any inserts/updates made earlier
    // in that same "transaction" — mirrors real Postgres ROLLBACK semantics closely
    // enough to let the concurrent-redemption test below assert exactly one device
    // is left standing.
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
          ...headers,
          ...(payload !== undefined ? { 'content-length': Buffer.byteLength(payload) } : {}),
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
describe('Devices — e2e (real app + in-memory store)', () => {
  let app: INestApplication;
  let store: any;

  const BASE = '/api/v1/devices';

  beforeAll(async () => {
    store = createStore();
    store._seed(schema.locations, [{ id: LOCATION, tenantId: TENANT }]);
    store._seed(schema.devices, []);
    store._seed(schema.devicePairingCodes, []);

    const moduleRef = await Test.createTestingModule({
      imports: [
        // DeviceController reads employeeAssertion.* through ConfigService; no env file, so the
        // harness stays hermetic and trust-keys answers 503 (not configured) as in a bare install.
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        DatabaseModule,
        DevicesModule,
      ],
    })
      .overrideProvider(DRIZZLE_DB)
      .useValue(store)
      .overrideProvider(DATABASE_CONNECTION)
      .useValue(store)
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    // TenancyGuard (which normally populates `request.tenantId` from the JWT) is
    // not active in this spec — only DevicesModule + DatabaseModule are imported
    // (see file header). DeviceController now relies on `request.tenantId` for
    // its tenant-scoping fixes (generatePairingCode's body-tenantId override,
    // revoke/findById's tenant filter), so this stand-in middleware supplies the
    // same authenticated-tenant context TenancyGuard would in the real app.
    app.use((req: any, _res: any, next: any) => {
      req.tenantId = TENANT;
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
  });

  afterAll(async () => {
    await app.close();
  });

  it('POST /pairing-codes -> redeem -> device is created and active', async () => {
    const genRes = await httpCall(app, 'POST', `${BASE}/pairing-codes`, {
      tenantId: TENANT,
      locationId: LOCATION,
      deviceType: 'backoffice_terminal',
    });
    expect(genRes.status).toBe(201);
    expect(typeof genRes.body.code).toBe('string');
    const code = genRes.body.code;

    const redeemRes = await httpCall(app, 'POST', `${BASE}/pairing-codes/redeem`, {
      code,
      name: 'POS 1 - Bar',
      platform: 'windows',
    });
    expect(redeemRes.status).toBe(201);
    expect(redeemRes.body.deviceId).toBeDefined();
    expect(typeof redeemRes.body.credential).toBe('string');
    expect(redeemRes.body.device.credentialHash).toBeUndefined();
    expect(redeemRes.body.device.status).toBe('active');

    const getRes = await httpCall(app, 'GET', `${BASE}/${redeemRes.body.deviceId}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.status).toBe('active');
    expect(getRes.body.name).toBe('POS 1 - Bar');
    expect(getRes.body.credentialHash).toBeUndefined();
  });

  it('POST /:id/heartbeat — accepted with the real credential, rejected with a wrong one', async () => {
    const genRes = await httpCall(app, 'POST', `${BASE}/pairing-codes`, {
      tenantId: TENANT,
      deviceType: 'site_gateway',
    });
    const redeemRes = await httpCall(app, 'POST', `${BASE}/pairing-codes/redeem`, {
      code: genRes.body.code,
      name: 'Gateway 1',
    });
    const deviceId = redeemRes.body.deviceId;
    const credential = redeemRes.body.credential;

    const wrong = await httpCall(app, 'POST', `${BASE}/${deviceId}/heartbeat`, {
      credential: 'not-the-real-credential',
    });
    expect(wrong.status).toBe(401);

    const ok = await httpCall(app, 'POST', `${BASE}/${deviceId}/heartbeat`, { credential });
    expect(ok.status).toBe(200);
    expect(ok.body.deviceId).toBe(deviceId);
    expect(ok.body.lastSeenAt).toBeDefined();
  });

  it('POST /pairing-codes/redeem — reusing an already-redeemed code fails', async () => {
    const genRes = await httpCall(app, 'POST', `${BASE}/pairing-codes`, {
      tenantId: TENANT,
      deviceType: 'backoffice_terminal',
    });
    const code = genRes.body.code;

    const first = await httpCall(app, 'POST', `${BASE}/pairing-codes/redeem`, {
      code,
      name: 'KDS 1',
    });
    expect(first.status).toBe(201);

    const second = await httpCall(app, 'POST', `${BASE}/pairing-codes/redeem`, {
      code,
      name: 'KDS 1 retry',
    });
    expect(second.status).toBe(400);
  });

  it('POST /pairing-codes/redeem — an expired code is rejected', async () => {
    // Seed an already-expired pairing code directly (bypassing the 10-minute TTL).
    const expiredCodeHash = crypto.createHash('sha256').update('EXPIREDCODE').digest('hex');
    store._table(schema.devicePairingCodes).push({
      id: 'expired-pc',
      tenantId: TENANT,
      locationId: null,
      deviceType: 'pos',
      codeHash: expiredCodeHash,
      createdByEmployeeId: null,
      expiresAt: new Date(Date.now() - 1000),
      redeemedAt: null,
      redeemedDeviceId: null,
      createdAt: new Date(),
    });

    const res = await httpCall(app, 'POST', `${BASE}/pairing-codes/redeem`, {
      code: 'EXPIREDCODE',
      name: 'Late device',
    });
    expect(res.status).toBe(400);
  });

  it('POST /pairing-codes/redeem — concurrent double-redemption of the same code creates exactly ONE device', async () => {
    const genRes = await httpCall(app, 'POST', `${BASE}/pairing-codes`, {
      tenantId: TENANT,
      deviceType: 'backoffice_terminal',
    });
    const code = genRes.body.code;

    const [first, second] = await Promise.all([
      httpCall(app, 'POST', `${BASE}/pairing-codes/redeem`, { code, name: 'Race A' }),
      httpCall(app, 'POST', `${BASE}/pairing-codes/redeem`, { code, name: 'Race B' }),
    ]);

    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([201, 400]);

    const devicesForThisCode = store
      ._table(schema.devices)
      .filter((d: Row) => d.name === 'Race A' || d.name === 'Race B');
    expect(devicesForThisCode).toHaveLength(1);
  });

  it('POST /pairing-codes/redeem — an unknown code is rejected', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/pairing-codes/redeem`, {
      code: 'DOESNOTEXIST',
      name: 'Ghost device',
    });
    expect(res.status).toBe(400);
  });

  // Tills and kitchen screens are added by approving their request; a code for one is refused
  // with a code the admin page can recognise, even when an older page still names a gateway.
  it.each(['pos', 'kds'])(
    'POST /pairing-codes — a %s code is 400 USE_DEVICE_APPROVAL and stores nothing',
    async (deviceType) => {
      const before = store._table(schema.devicePairingCodes).length;
      const res = await httpCall(app, 'POST', `${BASE}/pairing-codes`, {
        locationId: LOCATION,
        deviceType,
        gatewayDeviceId: '33333333-3333-4333-8333-333333333333',
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('USE_DEVICE_APPROVAL');
      expect(store._table(schema.devicePairingCodes)).toHaveLength(before);
    }
  );

  it('POST /pairing-codes — rejects a locationId from another tenant', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/pairing-codes`, {
      tenantId: TENANT,
      locationId: '99999999-9999-4999-8999-999999999999',
      deviceType: 'backoffice_terminal',
    });
    expect(res.status).toBe(400);
  });

  it('POST /:id/revoke — revokes an active device and is idempotent', async () => {
    const genRes = await httpCall(app, 'POST', `${BASE}/pairing-codes`, {
      tenantId: TENANT,
      deviceType: 'owner_mobile',
    });
    const redeemRes = await httpCall(app, 'POST', `${BASE}/pairing-codes/redeem`, {
      code: genRes.body.code,
      name: 'Owner phone',
    });
    const deviceId = redeemRes.body.deviceId;

    const revokeRes = await httpCall(app, 'POST', `${BASE}/${deviceId}/revoke`);
    expect(revokeRes.status).toBe(201);
    expect(revokeRes.body.status).toBe('revoked');

    const revokeAgain = await httpCall(app, 'POST', `${BASE}/${deviceId}/revoke`);
    expect(revokeAgain.status).toBe(201);
    expect(revokeAgain.body.status).toBe('revoked');
  });

  it('POST /:id/revoke — 404 for an unknown device', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/99999999-9999-4999-8999-999999999999/revoke`);
    expect(res.status).toBe(404);
  });
});

describe('heartbeat rate limits and credential order (e2e)', () => {
  let app: INestApplication;
  const GW_A = '77777777-7777-4777-8777-777777777777';
  const GW_B = '88888888-8888-4888-8888-888888888888';
  const GW_REVOKED = '99999999-9999-4999-8999-999999999999';
  const SECRET = 'heartbeat-gateway-secret';
  const sha = (v: string) => crypto.createHash('sha256').update(v).digest('hex');
  const beat = (id: string, credential: string) =>
    httpCall(app, 'POST', `/api/v1/devices/${id}/heartbeat`, { credential });

  beforeAll(async () => {
    const store = createStore();
    const base = { tenantId: TENANT, locationId: LOCATION, deviceType: 'site_gateway', name: 'GW' };
    store._seed(schema.locations, [{ id: LOCATION, tenantId: TENANT }]);
    store._seed(schema.devicePairingCodes, []);
    store._seed(schema.devices, [
      { ...base, id: GW_A, status: 'active', credentialHash: sha(SECRET) },
      { ...base, id: GW_B, status: 'active', credentialHash: sha(SECRET) },
      { ...base, id: GW_REVOKED, status: 'revoked', credentialHash: sha(SECRET) },
    ]);
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 1000 }]),
        DatabaseModule,
        DevicesModule,
      ],
      providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
    })
      .overrideProvider(DRIZZLE_DB)
      .useValue(store)
      .overrideProvider(DATABASE_CONNECTION)
      .useValue(store)
      .compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })
    );
    await app.init();
    await app.listen(0);
  });

  afterAll(async () => {
    await app.close();
  });

  it('old gateways that send only a credential still get 200 with the new fields', async () => {
    const res = await beat(GW_B, SECRET);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      deviceId: GW_B,
      nextHeartbeatSec: 45,
      revokedTerminalIds: [],
    });
  });

  it('a revoked device with a valid credential gets DEVICE_REVOKED; a wrong one gets the plain 401', async () => {
    const revoked = await beat(GW_REVOKED, SECRET);
    expect(revoked.status).toBe(401);
    expect(revoked.body).toEqual({ code: 'DEVICE_REVOKED', message: 'Device is revoked' });

    const wrong = await beat(GW_REVOKED, 'not-the-secret');
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBeUndefined();
    expect(wrong.body.message).toBe('Invalid device credential');
  });

  it('heartbeat allows 30 per minute per device id and answers 429 with Retry-After on the 31st', async () => {
    for (let i = 0; i < 30; i++) {
      expect((await beat(GW_A, SECRET)).status).toBe(200);
    }
    const port = (app.getHttpServer().address() as any).port;
    const limited = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const payload = JSON.stringify({ credential: SECRET });
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/api/v1/devices/' + GW_A + '/heartbeat',
          headers: { 'content-type': 'application/json', 'content-length': payload.length },
        },
        (res) => {
          res.resume();
          resolve(res);
        }
      );
      req.on('error', reject);
      req.end(payload);
    });
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);

    // Another device behind the same IP is unaffected.
    expect((await beat(GW_B, SECRET)).status).toBe(200);
  });

  it('junk credentials for a device do not consume its bucket', async () => {
    // GW_B has used 2 of its 30 above (plus the revoked-order test does not touch it).
    for (let i = 0; i < 40; i++) expect((await beat(GW_B, 'junk-' + i)).status).toBe(401);
    for (let i = 0; i < 28; i++) expect((await beat(GW_B, SECRET)).status).toBe(200);
    expect((await beat(GW_B, SECRET)).status).toBe(429);
  });
});
