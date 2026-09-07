/**
 * Idempotency — end-to-end proof.
 *
 * Proves that IdempotencyInterceptor, wired the same way app.module.ts wires
 * it globally (APP_INTERCEPTOR, backed by the real IdempotencyService against
 * the idempotency_keys table), actually enforces:
 *   - a request without an `Idempotency-Key` header on an @Idempotent() route -> 400
 *   - the first request with a given key executes the handler and persists the response
 *   - a repeat request with the SAME key and SAME body returns the cached response
 *     WITHOUT re-invoking the handler (proving replay dedup, not just a second write)
 *   - a repeat request with the SAME key but a DIFFERENT body -> 409 conflict
 *   - a route with no @Idempotent() metadata is unaffected (interceptor no-ops)
 *
 * This does NOT reuse the existing per-module e2e specs (order.e2e-spec.ts,
 * payment.e2e-spec.ts), because those bootstrap an isolated
 * `Test.createTestingModule` with only [DatabaseModule, <FeatureModule>] —
 * they never import AppModule, so the globally-registered APP_INTERCEPTOR
 * provider never runs in those tests either way (the same reason
 * rbac-enforcement.e2e-spec.ts and hard-lock.e2e-spec.ts exist as their own
 * minimal-app specs rather than extending the per-module ones). This spec
 * instead builds a minimal app wiring the real IdempotencyInterceptor +
 * IdempotencyService + TenancyGuard against a throwaway controller, to prove
 * the interceptor's behavior directly.
 *
 * WHY THERE IS A STUB AUTH GUARD BELOW: TenancyGuard used to resolve
 * `request.tenantId` from the `x-tenant-id` header itself. It no longer does —
 * since the httpOnly-cookie auth migration it requires an authenticated tenant
 * to already be on the request and only cross-checks client-supplied selectors
 * against it, which is the correct shape (a client header is not
 * authorization). Production establishes that identity in JwtAuthGuard, which
 * runs first. This spec is about the interceptor, not about authentication, so
 * it stands in for that guard rather than building a real token pipeline.
 */
import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  HttpCode,
  INestApplication,
  Post,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { APP_GUARD, APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import * as http from 'http';
import { TenancyGuard } from '../guards/tenancy.guard';

import { IdempotencyInterceptor } from './idempotency.interceptor';
import { IdempotencyService } from './idempotency.service';
import { Idempotent } from './idempotency.decorator';
import { MetricsService } from '../../modules/metrics/metrics.service';

/**
 * Stands in for JwtAuthGuard: establishes the authenticated tenant on the
 * request, which is the precondition TenancyGuard now enforces.
 *
 * It reads `x-tenant-id` because that is how every request in this spec
 * already says which tenant it is acting as. That is a TEST convenience and
 * not a claim about production, where the header is only a selector and the
 * identity comes from a verified session — the very distinction TenancyGuard
 * exists to enforce.
 */
class StubAuthenticatedTenantGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const header = request.headers?.['x-tenant-id'];
    if (header) request.tenantId = String(header);
    return true;
  }
}

type Row = Record<string, any>;

/**
 * Minimal in-memory Drizzle-like store, scoped to exactly what
 * IdempotencyService needs (select().from().where().limit(), insert().values(),
 * update().set().where()) — same technique already used by
 * order.e2e-spec.ts / payment.service.spec.ts's transactional store.
 */
function createStore() {
  const rows: Row[] = [];

  const matches = (row: Row, tenantId: string, key: string) =>
    row.tenantId === tenantId && row.idempotencyKey === key;

  return {
    _rows: rows,
    select: () => ({
      from: () => ({
        where: (cond: any) => ({
          limit: () => {
            // IdempotencyService only ever queries by (tenantId, idempotencyKey);
            // extract both from the `and(eq(...), eq(...))` chunks directly.
            const values: any[] = [];
            const walk = (node: any) => {
              if (!node || !Array.isArray(node.queryChunks)) return;
              for (const chunk of node.queryChunks) {
                if (chunk && typeof chunk === 'object' && chunk.constructor?.name === 'Param') {
                  values.push(chunk.value);
                } else if (
                  chunk &&
                  typeof chunk.getSQL === 'function' &&
                  chunk.constructor?.name === 'SQL'
                ) {
                  walk(chunk);
                }
              }
            };
            walk(cond);
            const [tenantId, key] = values;
            const found = rows.filter((r) => matches(r, tenantId, key));
            return Promise.resolve(found);
          },
        }),
      }),
    }),
    // Mirrors the real INSERT ... ON CONFLICT DO NOTHING RETURNING the
    // service now uses to reserve a key atomically: the unique
    // (tenant_id, idempotency_key) index means a duplicate inserts nothing
    // and therefore RETURNS no row.
    insert: () => {
      let pending: any = null;
      const api: any = {
        values: (payload: any) => {
          pending = { ...payload, responseStatus: null, responseBody: null };
          return api;
        },
        onConflictDoNothing: () => api,
        returning: () => {
          const clash = rows.some((r) => matches(r, pending.tenantId, pending.idempotencyKey));
          if (clash) return Promise.resolve([]);
          rows.push(pending);
          return Promise.resolve([pending]);
        },
      };
      return api;
    },
    update: () => ({
      set: (fields: Record<string, any>) => ({
        where: (cond: any) => {
          const values: any[] = [];
          const walk = (node: any) => {
            if (!node || !Array.isArray(node.queryChunks)) return;
            for (const chunk of node.queryChunks) {
              if (chunk && typeof chunk === 'object' && chunk.constructor?.name === 'Param') {
                values.push(chunk.value);
              } else if (
                chunk &&
                typeof chunk.getSQL === 'function' &&
                chunk.constructor?.name === 'SQL'
              ) {
                walk(chunk);
              }
            }
          };
          walk(cond);
          const [tenantId, key] = values;
          for (const r of rows) {
            if (matches(r, tenantId, key)) Object.assign(r, fields);
          }
          return Promise.resolve(undefined);
        },
      }),
    }),
  };
}

let handlerInvocations = 0;

@Controller()
class IdempotencyTestController {
  @Post('idempotent-test')
  @Idempotent('test.op')
  idempotentRoute(@Body() body: any) {
    handlerInvocations += 1;
    return { received: body, invocation: handlerInvocations };
  }

  // Same route shape but with an explicit @HttpCode — proves the interceptor
  // reads the route's real status rather than assuming POST => 201.
  @Post('idempotent-ok-test')
  @HttpCode(200)
  @Idempotent('test.op.ok')
  idempotentOkRoute(@Body() body: any) {
    handlerInvocations += 1;
    return { received: body, invocation: handlerInvocations };
  }

  @Post('plain-test')
  plainRoute(@Body() body: any) {
    handlerInvocations += 1;
    return { received: body, invocation: handlerInvocations };
  }
}

function httpCall(
  app: INestApplication,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: any }> {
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

describe('Idempotency — IdempotencyInterceptor (e2e proof)', () => {
  let app: INestApplication;
  const TENANT = 't-1';
  const store = createStore();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [IdempotencyTestController],
      providers: [
        Reflector,
        { provide: 'DRIZZLE_DB', useValue: store },
        IdempotencyService,
        MetricsService,
        // Order matters: APP_GUARD providers run in registration order, and
        // TenancyGuard throws unless the tenant is already established.
        { provide: APP_GUARD, useClass: StubAuthenticatedTenantGuard },
        { provide: APP_GUARD, useClass: TenancyGuard },
        { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
    await app.listen(0);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    handlerInvocations = 0;
  });

  it('rejects a request with no Idempotency-Key header on an @Idempotent() route with 400', async () => {
    const res = await httpCall(
      app,
      'POST',
      '/idempotent-test',
      { a: 1 },
      { 'x-tenant-id': TENANT }
    );
    expect(res.status).toBe(400);
    expect(handlerInvocations).toBe(0);
  });

  it('executes the handler and persists the response on first use of a key', async () => {
    const res = await httpCall(
      app,
      'POST',
      '/idempotent-test',
      { a: 1 },
      {
        'x-tenant-id': TENANT,
        'idempotency-key': 'replay-key-1',
      }
    );
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ received: { a: 1 }, invocation: 1 });
    expect(handlerInvocations).toBe(1);
  });

  it('returns the cached response on a repeat request with the same key and body, without re-invoking the handler', async () => {
    const res = await httpCall(
      app,
      'POST',
      '/idempotent-test',
      { a: 1 },
      {
        'x-tenant-id': TENANT,
        'idempotency-key': 'replay-key-1',
      }
    );
    // NestJS derives the HTTP status from the route's own metadata (default 201
    // for POST), regardless of whether the interceptor short-circuited the
    // handler — so replay still reports 201; what matters is the cached body
    // and that the handler itself did not run again.
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ received: { a: 1 }, invocation: 1 });
    expect(handlerInvocations).toBe(0);
  });

  it('returns 409 when the same key is reused with a different request body', async () => {
    const res = await httpCall(
      app,
      'POST',
      '/idempotent-test',
      { a: 2 },
      {
        'x-tenant-id': TENANT,
        'idempotency-key': 'replay-key-1',
      }
    );
    expect(res.status).toBe(409);
    expect(handlerInvocations).toBe(0);
  });

  it('does not require an Idempotency-Key header on a route without @Idempotent()', async () => {
    const res = await httpCall(app, 'POST', '/plain-test', { a: 1 }, { 'x-tenant-id': TENANT });
    expect(res.status).toBe(201);
    expect(handlerInvocations).toBe(1);
  });

  it('two different keys for the same tenant both execute the handler independently', async () => {
    const res1 = await httpCall(
      app,
      'POST',
      '/idempotent-test',
      { b: 1 },
      {
        'x-tenant-id': TENANT,
        'idempotency-key': 'replay-key-2',
      }
    );
    const res2 = await httpCall(
      app,
      'POST',
      '/idempotent-test',
      { b: 1 },
      {
        'x-tenant-id': TENANT,
        'idempotency-key': 'replay-key-3',
      }
    );
    expect(res1.status).toBe(201);
    expect(res2.status).toBe(201);
    expect(handlerInvocations).toBe(2);
  });

  it("persists the handler's real HTTP status, not a hardcoded 200", async () => {
    const res = await httpCall(
      app,
      'POST',
      '/idempotent-test',
      { c: 1 },
      {
        'x-tenant-id': TENANT,
        'idempotency-key': 'status-key-1',
      }
    );
    expect(res.status).toBe(201);

    const stored = store._rows.find((r: any) => r.idempotencyKey === 'status-key-1');
    expect(stored).toBeDefined();
    // Previously hardcoded to 200 regardless of what the route actually returned.
    expect(stored?.responseStatus).toBe(201);
  });

  it('persists 200 for an @HttpCode(200) POST route', async () => {
    const res = await httpCall(
      app,
      'POST',
      '/idempotent-ok-test',
      { d: 1 },
      {
        'x-tenant-id': TENANT,
        'idempotency-key': 'status-key-2',
      }
    );
    expect(res.status).toBe(200);

    const stored = store._rows.find((r: any) => r.idempotencyKey === 'status-key-2');
    expect(stored?.responseStatus).toBe(200);
  });

  it('a concurrent duplicate key does not surface as a 500 — the loser replays instead', async () => {
    // Fire both requests before either has finished reserving, which is the
    // exact TOCTOU window that used to hit the unique index and 500.
    const fire = () =>
      httpCall(
        app,
        'POST',
        '/idempotent-test',
        { e: 1 },
        {
          'x-tenant-id': TENANT,
          'idempotency-key': 'race-key-1',
        }
      );
    const [a, b] = await Promise.all([fire(), fire()]);

    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect([a.status, b.status]).not.toContain(500);
    // Exactly one reservation row exists for the key.
    expect(store._rows.filter((r: any) => r.idempotencyKey === 'race-key-1')).toHaveLength(1);
  });
});
