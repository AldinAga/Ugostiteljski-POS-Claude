/**
 * Central-admin MFA — e2e (integration) spec.
 *
 * Exercises the real CentralAuthModule (controller + service + guard) through
 * a real NestJS app with a real ValidationPipe/global prefix (matching
 * main.ts), but with an in-memory store standing in for Drizzle (DRIZZLE_DB)
 * so no real PostgreSQL is required — same approach as devices/catalog e2e
 * specs. Covers the full Phase 8 MFA lifecycle: setup -> confirm -> enabled
 * login gate -> verify -> disable, plus the rate limit on mfa/verify.
 *
 * Each test gets its own app instance (fresh store + fresh ThrottlerModule
 * counters) rather than sharing one across the whole file — mfa/verify is
 * itself rate-limited, so sharing throttle state across tests would make
 * later tests' results depend on how many verify attempts earlier tests
 * happened to make.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import * as http from 'http';
import { authenticator } from 'otplib';
import * as argon2 from 'argon2';
import * as schema from '../../database/schema';
import { ConfigModule } from '@nestjs/config';
import { CentralAuthModule } from './central-auth.module';
import { MetricsModule } from '../metrics/metrics.module';
import { StorageModule } from '../storage/storage.module';
import { DatabaseModule, DRIZZLE_DB, DATABASE_CONNECTION } from '../../database/database.module';

type Row = Record<string, any>;
type HTTPRes = { status: number; body: any };

const ADMIN_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_EMAIL = 'central-admin@ugostiteljski-pos.local';
const ADMIN_PASSWORD = 'CentralAdmin!1234';

let cachedPasswordHash: string | null = null;
async function adminPasswordHash(): Promise<string> {
  if (!cachedPasswordHash) {
    cachedPasswordHash = await argon2.hash(ADMIN_PASSWORD, {
      type: argon2.argon2id,
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
    });
  }
  return cachedPasswordHash;
}

// ---------------------------------------------------------------------------
// Drizzle SQL predicate parser (eq) — same approach as devices/catalog e2e specs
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
      if (isColumnChunk(chunk)) col = jsColumnName(chunk);
      else if (isParamChunk(chunk)) values.push(chunk.value);
      else if (chunk && typeof chunk.getSQL === 'function' && chunk.constructor?.name === 'SQL')
        walk(chunk);
    }
    if (col !== null) out.push({ col, values });
  }
}
function matchRow(row: Row, c: Constraint): boolean {
  return c.values.length > 0 && c.values[0] === row[c.col];
}

// ---------------------------------------------------------------------------
// In-memory Drizzle-like store (select/limit, update/set/where, insert)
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

    transaction: async (cb: (tx: any) => any) => cb(store),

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
  headers?: Record<string, string>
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
            /* raw text */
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

async function buildApp(): Promise<{ app: INestApplication; store: any }> {
  const store = createStore();
  store._seed(schema.centralAdminUsers, [
    {
      id: ADMIN_ID,
      email: ADMIN_EMAIL,
      passwordHash: await adminPasswordHash(),
      displayName: 'Central Admin (e2e)',
      role: 'super_admin',
      isActive: true,
      mfaEnabled: false,
      mfaSecret: null,
    },
  ]);

  const moduleRef = await Test.createTestingModule({
    imports: [
      DatabaseModule,
      ConfigModule.forRoot({ isGlobal: true }),
      MetricsModule,
      StorageModule,
      CentralAuthModule,
      // Real ThrottlerModule + guard, same shape as app.module.ts, so
      // @Throttle() on mfa/verify (and login) is actually enforced here.
      ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 100 }]),
    ],
    providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
  })
    .overrideProvider(DRIZZLE_DB)
    .useValue(store)
    .overrideProvider(DATABASE_CONNECTION)
    .useValue(store)
    .compile();

  const app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.init();
  await app.listen(0);
  return { app, store };
}

// ---------------------------------------------------------------------------
// Spec
// ---------------------------------------------------------------------------
describe('Central-admin MFA — e2e (real app + in-memory store)', () => {
  const BASE = '/api/v1/central/auth';
  let app: INestApplication;
  let store: any;

  beforeAll(() => {
    process.env.CENTRAL_JWT_SECRET = 'e2e-central-jwt-secret';
    process.env.CENTRAL_MFA_ENCRYPTION_KEY = 'c'.repeat(64);
  });

  beforeEach(async () => {
    ({ app, store } = await buildApp());
  });

  afterEach(async () => {
    await app.close();
  });

  it('logs in without MFA (baseline — MFA not yet set up)', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/login`, {
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
    });
    expect(res.status).toBe(201);
    expect(typeof res.body.token).toBe('string');
    expect(res.body.mfaRequired).toBeFalsy();
  });

  it('rejects login with the wrong password regardless of MFA state', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/login`, {
      email: ADMIN_EMAIL,
      password: 'wrong-password',
    });
    expect(res.status).toBe(401);
  });

  it('setup does not enable MFA until confirm() is called with a valid code', async () => {
    const loginRes = await httpCall(app, 'POST', `${BASE}/login`, {
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
    });
    const bearer = { Authorization: `Bearer ${loginRes.body.token}` };

    const setupRes = await httpCall(app, 'POST', `${BASE}/mfa/setup`, {}, bearer);
    expect(setupRes.status).toBe(201);
    expect(typeof setupRes.body.secret).toBe('string');
    expect(setupRes.body.otpauthUri).toMatch(/^otpauth:\/\/totp\//);

    const row = store._table(schema.centralAdminUsers).find((u: Row) => u.id === ADMIN_ID);
    expect(row.mfaEnabled).toBe(false);
    expect(row.mfaSecret).not.toBeNull();
    expect(row.mfaSecret).not.toBe(setupRes.body.secret); // stored encrypted, not plaintext

    // A typo'd code during setup does not enable MFA and does not lock anyone out.
    const badConfirm = await httpCall(
      app,
      'POST',
      `${BASE}/mfa/confirm`,
      { code: '000000' },
      bearer
    );
    expect(badConfirm.status).toBe(401);
    expect(
      store._table(schema.centralAdminUsers).find((u: Row) => u.id === ADMIN_ID).mfaEnabled
    ).toBe(false);

    // Normal login still works while MFA is still unconfirmed.
    const stillNormalLogin = await httpCall(app, 'POST', `${BASE}/login`, {
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
    });
    expect(stillNormalLogin.body.mfaRequired).toBeFalsy();

    // Confirm with the right code enables it for real.
    const code = authenticator.generate(setupRes.body.secret);
    const confirmRes = await httpCall(app, 'POST', `${BASE}/mfa/confirm`, { code }, bearer);
    expect(confirmRes.status).toBe(201);
    expect(confirmRes.body).toEqual({ enabled: true });
    expect(
      store._table(schema.centralAdminUsers).find((u: Row) => u.id === ADMIN_ID).mfaEnabled
    ).toBe(true);
  });

  it('once enabled, login returns a pending token (not a real access token) that only works against mfa/verify', async () => {
    // Enable MFA first.
    const loginRes = await httpCall(app, 'POST', `${BASE}/login`, {
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
    });
    const bearer = { Authorization: `Bearer ${loginRes.body.token}` };
    const setupRes = await httpCall(app, 'POST', `${BASE}/mfa/setup`, {}, bearer);
    const secret = setupRes.body.secret;
    await httpCall(
      app,
      'POST',
      `${BASE}/mfa/confirm`,
      { code: authenticator.generate(secret) },
      bearer
    );

    const gatedLogin = await httpCall(app, 'POST', `${BASE}/login`, {
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
    });
    expect(gatedLogin.status).toBe(201);
    expect(gatedLogin.body.mfaRequired).toBe(true);
    expect(typeof gatedLogin.body.pendingToken).toBe('string');
    expect(gatedLogin.body.token).toBeUndefined();

    // The pending token cannot be used against a real guarded route.
    const rejectedSetup = await httpCall(
      app,
      'POST',
      `${BASE}/mfa/setup`,
      {},
      {
        Authorization: `Bearer ${gatedLogin.body.pendingToken}`,
      }
    );
    expect(rejectedSetup.status).toBe(401);

    // A real access token cannot be used in place of a pending token either.
    const rejectedVerify = await httpCall(app, 'POST', `${BASE}/mfa/verify`, {
      pendingToken: loginRes.body.token, // a REAL token, wrong scope for this endpoint
      code: authenticator.generate(secret),
    });
    expect(rejectedVerify.status).toBe(401);

    // Wrong code on the real pending token is rejected.
    const wrongVerify = await httpCall(app, 'POST', `${BASE}/mfa/verify`, {
      pendingToken: gatedLogin.body.pendingToken,
      code: '000000',
    });
    expect(wrongVerify.status).toBe(401);

    // Correct code exchanges the pending token for a real access token.
    const verifyRes = await httpCall(app, 'POST', `${BASE}/mfa/verify`, {
      pendingToken: gatedLogin.body.pendingToken,
      code: authenticator.generate(secret),
    });
    expect(verifyRes.status).toBe(201);
    expect(typeof verifyRes.body.token).toBe('string');

    // And the resulting token DOES work against a real guarded route. mfa/setup on an
    // already-enabled account now requires the CURRENT code (see setupMfa's doc comment —
    // otherwise a leaked/stolen access token alone could silently replace the MFA secret),
    // so this also doubles as a check that the current code is still accepted post-verify.
    const worksNow = await httpCall(
      app,
      'POST',
      `${BASE}/mfa/setup`,
      { code: authenticator.generate(secret) },
      {
        Authorization: `Bearer ${verifyRes.body.token}`,
      }
    );
    expect(worksNow.status).toBe(201);
  });

  it('mfa/setup on an already-enabled account requires the current code and rejects a bearer token alone', async () => {
    const loginRes = await httpCall(app, 'POST', `${BASE}/login`, {
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
    });
    const bearer = { Authorization: `Bearer ${loginRes.body.token}` };
    const setupRes = await httpCall(app, 'POST', `${BASE}/mfa/setup`, {}, bearer);
    const secret = setupRes.body.secret;
    await httpCall(
      app,
      'POST',
      `${BASE}/mfa/confirm`,
      { code: authenticator.generate(secret) },
      bearer
    );

    // A fresh normal (non-MFA-gated) login no longer exists once MFA is enabled, but the
    // account's OWN already-issued token before enabling still authenticates fine — what
    // must fail now is calling mfa/setup again with no code, or the wrong code.
    const noCode = await httpCall(app, 'POST', `${BASE}/mfa/setup`, {}, bearer);
    expect(noCode.status).toBe(401);

    const wrongCode = await httpCall(app, 'POST', `${BASE}/mfa/setup`, { code: '000000' }, bearer);
    expect(wrongCode.status).toBe(401);

    // The rejected (no-code / wrong-code) attempts must not have overwritten the stored
    // secret — only a call with the correct current code rotates it.
    const rowBeforeGoodCall = store
      ._table(schema.centralAdminUsers)
      .find((u: Row) => u.id === ADMIN_ID).mfaSecret;
    const goodCode = await httpCall(
      app,
      'POST',
      `${BASE}/mfa/setup`,
      { code: authenticator.generate(secret) },
      bearer
    );
    expect(goodCode.status).toBe(201);
    const rowAfterGoodCall = store
      ._table(schema.centralAdminUsers)
      .find((u: Row) => u.id === ADMIN_ID).mfaSecret;
    expect(rowAfterGoodCall).not.toBe(rowBeforeGoodCall);
  });

  it('disable requires the current TOTP code, not just a bearer token', async () => {
    const loginRes = await httpCall(app, 'POST', `${BASE}/login`, {
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
    });
    const bearer = { Authorization: `Bearer ${loginRes.body.token}` };
    const setupRes = await httpCall(app, 'POST', `${BASE}/mfa/setup`, {}, bearer);
    const secret = setupRes.body.secret;
    await httpCall(
      app,
      'POST',
      `${BASE}/mfa/confirm`,
      { code: authenticator.generate(secret) },
      bearer
    );

    // Get a fresh, real access token via the MFA flow, mirroring a real client.
    const gatedLogin = await httpCall(app, 'POST', `${BASE}/login`, {
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
    });
    const verifyRes = await httpCall(app, 'POST', `${BASE}/mfa/verify`, {
      pendingToken: gatedLogin.body.pendingToken,
      code: authenticator.generate(secret),
    });
    const realBearer = { Authorization: `Bearer ${verifyRes.body.token}` };

    const disableWrong = await httpCall(
      app,
      'POST',
      `${BASE}/mfa/disable`,
      { code: '000000' },
      realBearer
    );
    expect(disableWrong.status).toBe(401);
    expect(
      store._table(schema.centralAdminUsers).find((u: Row) => u.id === ADMIN_ID).mfaEnabled
    ).toBe(true);

    const disableRight = await httpCall(
      app,
      'POST',
      `${BASE}/mfa/disable`,
      { code: authenticator.generate(secret) },
      realBearer
    );
    expect(disableRight.status).toBe(201);
    expect(disableRight.body).toEqual({ enabled: false });

    const row = store._table(schema.centralAdminUsers).find((u: Row) => u.id === ADMIN_ID);
    expect(row.mfaEnabled).toBe(false);
    expect(row.mfaSecret).toBeNull();

    const backToNormal = await httpCall(app, 'POST', `${BASE}/login`, {
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
    });
    expect(backToNormal.body.mfaRequired).toBeFalsy();
  });

  it('rate-limits POST /mfa/verify (the real brute-force target once password alone is not enough)', async () => {
    const loginRes = await httpCall(app, 'POST', `${BASE}/login`, {
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
    });
    const bearer = { Authorization: `Bearer ${loginRes.body.token}` };
    const setupRes = await httpCall(app, 'POST', `${BASE}/mfa/setup`, {}, bearer);
    await httpCall(
      app,
      'POST',
      `${BASE}/mfa/confirm`,
      { code: authenticator.generate(setupRes.body.secret) },
      bearer
    );

    const gatedLogin = await httpCall(app, 'POST', `${BASE}/login`, {
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
    });
    const pendingToken = gatedLogin.body.pendingToken;

    // This app instance is fresh for this test, so mfa/verify hasn't been
    // called yet — the route's own @Throttle({ limit: 5, ttl: 60_000 })
    // should allow exactly 5 attempts and reject the 6th with 429.
    const results: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await httpCall(app, 'POST', `${BASE}/mfa/verify`, {
        pendingToken,
        code: '000000',
      });
      results.push(res.status);
    }
    expect(results.slice(0, 5).every((s) => s === 401)).toBe(true);
    expect(results[5]).toBe(429);
  });
});
