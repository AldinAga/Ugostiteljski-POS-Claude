import { CanActivate, INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as http from 'http';
import { SessionCookieService } from '../auth';
import { AuditController } from '../../modules/audit/audit.controller';
import { AuditService } from '../../modules/audit/audit.service';
import { AuthTokenService } from '../../modules/auth/auth-token.service';
import { RbacService } from '../../modules/auth/rbac.service';
import { CatalogController } from '../../modules/catalog/catalog.controller';
import { CatalogService } from '../../modules/catalog/catalog.service';
import { GuestRequestThrottleGuard } from '../../modules/guest-requests/guest-request-throttle.guard';
import { GuestRequestsGuestController } from '../../modules/guest-requests/guest-requests-guest.controller';
import { GuestRequestsService } from '../../modules/guest-requests/guest-requests.service';
import { MetricsService } from '../../modules/metrics/metrics.service';
import { OrderController } from '../../modules/orders/order.controller';
import { OrderService } from '../../modules/orders/order.service';
import { ObjectStorageService } from '../../modules/storage/object-storage.service';
import { GuestTokenGuard } from './guest-token.guard';
import { JwtAuthGuard } from './jwt-auth.guard';
import { PermissionGuard } from './permission.guard';
import { TenancyGuard } from './tenancy.guard';

/**
 * The real controllers behind guest-web's calls and two staff routes, behind the
 * real JwtAuthGuard -> GuestTokenGuard -> TenancyGuard -> PermissionGuard chain
 * (the app.module.ts order). Services are in-memory stubs; no database.
 *
 * RbacService grants EVERY permission, so a 403 here cannot come from RBAC: it
 * isolates GuestTokenGuard as the only thing standing between a guest token and
 * a staff route, which is the defect being fixed (a guest employee whose role
 * lacks a permission is not what made GET /audit/logs reachable).
 */

const TENANT = 'tenant-A';
const ORDER_ID = '11111111-1111-4111-8111-111111111111';

const stubService = () =>
  new Proxy(
    {},
    {
      get: (_target, key) =>
        key === 'then' ? undefined : async () => ({ stub: String(key), items: [] }),
    }
  );

// attachModifierGroups returns the product list itself (an array); the generic stub answers an
// object, which the products controller now maps over to drop staff-only fields for guests. The
// containment assertions here are about the route being reachable, not about its payload.
const catalogStub = () => {
  const stub: any = stubService();
  return new Proxy(stub, {
    get: (target, key) => (key === 'attachModifierGroups' ? async () => [] : target[key]),
  });
};

function call(
  app: INestApplication,
  method: string,
  path: string,
  token: string,
  body?: unknown
): Promise<{ status: number; body: any }> {
  const address = app.getHttpServer().address();
  const port = typeof address === 'object' && address ? address.port : 3000;
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(payload ? { 'content-type': 'application/json' } : {}),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => {
          let parsed: unknown = raw;
          try {
            parsed = raw ? JSON.parse(raw) : undefined;
          } catch {
            /* non-JSON body */
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('QR-guest token containment (real guard chain)', () => {
  let app: INestApplication;
  let guestToken: string;
  let staffToken: string;

  beforeAll(async () => {
    const allowAll: CanActivate = { canActivate: () => true };
    const moduleRef = await Test.createTestingModule({
      imports: [JwtModule.register({ secret: 'guest-containment-test-secret' })],
      controllers: [
        OrderController,
        CatalogController,
        GuestRequestsGuestController,
        AuditController,
      ],
      providers: [
        AuthTokenService,
        SessionCookieService,
        { provide: ConfigService, useValue: new ConfigService({ appEnv: 'test' }) },
        { provide: MetricsService, useValue: { recordAuthFailure: jest.fn() } },
        { provide: RbacService, useValue: { canAccess: jest.fn(async () => true) } },
        { provide: OrderService, useValue: stubService() },
        { provide: CatalogService, useValue: catalogStub() },
        { provide: ObjectStorageService, useValue: stubService() },
        { provide: AuditService, useValue: stubService() },
        {
          provide: GuestRequestsService,
          useValue: {
            createForTable: jest.fn(async (args: { tableId: string }) => ({
              created: true,
              request: { id: 'req-1', tableId: args.tableId },
            })),
            listForTable: jest.fn(async (_tenant: string, tableId: string) => [{ tableId }]),
          },
        },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: GuestTokenGuard },
        { provide: APP_GUARD, useClass: TenancyGuard },
        { provide: APP_GUARD, useClass: PermissionGuard },
      ],
    })
      // The per-table limiter needs a store; it is not what this spec is about.
      .overrideGuard(GuestRequestThrottleGuard)
      .useValue(allowAll)
      .compile();

    app = moduleRef.createNestApplication();
    await app.listen(0);
    const tokens = app.get(AuthTokenService);
    guestToken = tokens.issueAccessToken('qr-guest-employee', TENANT, undefined, {
      guestTableId: 'table-7',
    }).token;
    staffToken = tokens.issueAccessToken('waiter-1', TENANT).token;
  });

  afterAll(async () => app.close());

  describe('guest token is refused on staff routes', () => {
    it.each([
      ['GET', '/orders'],
      ['GET', '/audit/logs'],
      ['GET', `/orders/${ORDER_ID}`],
      ['POST', `/orders/${ORDER_ID}/close`],
    ])('%s %s -> 403 from GuestTokenGuard', async (method, path) => {
      const res = await call(app, method, path, guestToken, method === 'POST' ? {} : undefined);
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('Gost nema pristup ovoj ruti.');
    });
  });

  describe('guest token still works on every guest-web route', () => {
    it('GET /catalog/categories', async () => {
      const res = await call(app, 'GET', '/catalog/categories?activeOnly=true', guestToken);
      expect(res.status).toBe(200);
    });

    it('GET /catalog/products', async () => {
      const res = await call(app, 'GET', '/catalog/products?activeOnly=true&limit=500', guestToken);
      expect(res.status).toBe(200);
    });

    it('POST /orders, /orders/:id/items, /orders/:id/send-to-kitchen', async () => {
      expect((await call(app, 'POST', '/orders', guestToken, { tableId: 'table-7' })).status).toBe(
        201
      );
      expect(
        (await call(app, 'POST', `/orders/${ORDER_ID}/items`, guestToken, { productId: 'p1' }))
          .status
      ).toBe(201);
      expect(
        (
          await call(app, 'POST', `/orders/${ORDER_ID}/send-to-kitchen`, guestToken, {
            itemIds: [],
          })
        ).status
      ).toBe(201);
    });

    it('POST and GET /guest/requests reach the table from the token claim', async () => {
      const created = await call(app, 'POST', '/guest/requests', guestToken, {
        type: 'call_waiter',
      });
      expect(created.status).toBe(201);
      expect(created.body.tableId).toBe('table-7');
      const listed = await call(app, 'GET', '/guest/requests', guestToken);
      expect(listed).toEqual({ status: 200, body: [{ tableId: 'table-7' }] });
    });
  });

  describe('staff token is unaffected', () => {
    it.each([
      ['GET', '/orders'],
      ['GET', '/audit/logs'],
      ['GET', `/orders/${ORDER_ID}`],
      ['GET', '/catalog/products'],
    ])('%s %s -> 200', async (method, path) => {
      expect((await call(app, method, path, staffToken)).status).toBe(200);
    });
  });
});
