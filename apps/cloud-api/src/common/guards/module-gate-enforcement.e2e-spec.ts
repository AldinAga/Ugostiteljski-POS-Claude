/**
 * Module-entitlement enforcement — end-to-end proof.
 *
 * Proves that JwtAuthGuard + a licence-attaching stub (standing in for
 * LicenceGuard, which attaches `request.licence`)
 * + ModuleGuard, wired together the same way app.module.ts wires them
 * globally (JwtAuthGuard, then LicenceGuard, then ModuleGuard,
 * then PermissionGuard), actually enforce:
 *   - no token -> 401 (JwtAuthGuard), ModuleGuard never reached
 *   - authenticated, but the target module isn't in the licence -> 403
 *   - authenticated, target module entitled but a dependency isn't -> 403 naming the dependency
 *   - authenticated, target module + full dependency chain entitled -> 200
 *   - a route with no @RequireModule() is allowed through untouched
 *   - a route with @SkipAuth() bypasses the module check even with no licence
 *
 * This does NOT reuse the existing per-module e2e specs, because those
 * bootstrap an isolated `Test.createTestingModule` with only
 * [DatabaseModule, <FeatureModule>] — they never import AppModule, so the
 * globally-registered APP_GUARD chain never runs either way. This spec
 * instead builds a minimal app with the real guard classes applied
 * explicitly, against a throwaway controller, following the same pattern as
 * rbac-enforcement.e2e-spec.ts and hard-lock.e2e-spec.ts.
 */
import {
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  INestApplication,
  Injectable,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import * as http from 'http';
import { JwtAuthGuard } from './jwt-auth.guard';
import { SkipAuth } from './jwt-auth.decorator';
import { RequireModule } from './module.decorator';
import { ModuleGuard } from './module.guard';
import { AuthTokenService } from '../../modules/auth/auth-token.service';
import { MetricsService } from '../../modules/metrics/metrics.service';
// JwtAuthGuard gained this dependency in the httpOnly-cookie
// auth migration; this module builds its provider list by hand.
import { ConfigService } from '@nestjs/config';
import { SessionCookieService } from '../auth/session-cookie.service';
import { InventoryController } from '../../modules/inventory/inventory.controller';
import { InventoryService } from '../../modules/inventory/inventory.service';
import { PaymentController } from '../../modules/payments/payment.controller';
import { PaymentService } from '../../modules/payments/payment.service';

/**
 * Stand-in for LicenceGuard: attaches a fixed
 * `request.licence` (or none, for the "no licence" tenant) so
 * this spec can exercise ModuleGuard in isolation without needing a real DB
 * / LicenceStateService.
 */
@Injectable()
class FakeLicenceAttachGuard implements CanActivate {
  static licencesByTenant: Record<string, any> = {};

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const tenantId = request.tenantId;
    const licence = FakeLicenceAttachGuard.licencesByTenant[tenantId];
    if (licence) request.licence = licence;
    return true;
  }
}

@Controller('module-gate-test')
class ModuleGateTestController {
  @Get('open')
  open() {
    return { ok: true };
  }

  @Get('catalog-only')
  @RequireModule('catalog')
  catalogOnly() {
    return { ok: true };
  }

  @Get('orders-chain')
  @RequireModule('orders')
  ordersChain() {
    return { ok: true };
  }

  @Get('skip-auth')
  @SkipAuth()
  @RequireModule('catalog')
  skipAuthRoute() {
    return { ok: true };
  }
}

function httpCall(
  app: INestApplication,
  method: string,
  path: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: any }> {
  const server = app.getHttpServer();
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 3000;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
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
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Module-entitlement enforcement — ModuleGuard (e2e proof)', () => {
  let app: INestApplication;
  let authTokenService: AuthTokenService;

  const NO_LICENCE_TENANT = 'tenant-no-licence';
  const CATALOG_ONLY_TENANT = 'tenant-catalog-only';
  const ORDERS_OFF_TENANT = 'tenant-orders-off';
  const FULL_CHAIN_TENANT = 'tenant-full-chain';
  const INVENTORY_OFF_TENANT = 'tenant-inventory-off';
  const PROCUREMENT_OFF_TENANT = 'tenant-procurement-off';
  const CASH_OFF_TENANT = 'tenant-cash-off';
  const CASH_ON_TENANT = 'tenant-cash-on';
  const EMPLOYEE = 'emp-1';

  beforeAll(async () => {
    FakeLicenceAttachGuard.licencesByTenant = {
      [CATALOG_ONLY_TENANT]: {
        state: 'VALID',
        modules: new Set(['orders', 'catalog']),
        limits: {},
      },
      // Centralni admin switched orders off; everything else stays on.
      [ORDERS_OFF_TENANT]: {
        state: 'VALID',
        modules: new Set(['catalog', 'identity', 'tenancy']),
        limits: {},
      },
      [FULL_CHAIN_TENANT]: {
        state: 'VALID',
        modules: new Set(['orders', 'catalog', 'identity', 'tenancy']),
        limits: {},
      },
      // Inventory switched off: the final review found InventoryController had no marker at
      // all, so these routes kept answering after the switch was flipped.
      [INVENTORY_OFF_TENANT]: {
        state: 'VALID',
        modules: new Set(['catalog', 'identity', 'tenancy', 'procurement']),
        limits: {},
      },
      // Inventory on, procurement off: stock routes work, purchase orders do not.
      [PROCUREMENT_OFF_TENANT]: {
        state: 'VALID',
        modules: new Set(['catalog', 'identity', 'tenancy', 'inventory']),
        limits: {},
      },
      // The cash drawer switched off ('Kasa i gotovina'); payments stay on.
      [CASH_OFF_TENANT]: {
        state: 'VALID',
        modules: new Set(['identity', 'tenancy', 'catalog', 'orders', 'payments']),
        limits: {},
      },
      [CASH_ON_TENANT]: {
        state: 'VALID',
        modules: new Set(['identity', 'tenancy', 'catalog', 'orders', 'payments', 'cash']),
        limits: {},
      },
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [ModuleGateTestController, InventoryController, PaymentController],
      providers: [
        // The real controller, a service that answers every call with an empty list: this spec
        // proves the guard chain in front of the REAL route, not the inventory logic.
        {
          provide: PaymentService,
          useValue: new Proxy(
            {},
            {
              get: (_t, prop) =>
                typeof prop === 'string' && prop !== 'then' ? async () => [] : undefined,
            }
          ),
        },
        {
          provide: InventoryService,
          // 'then' must stay undefined or Nest awaits the provider as a thenable forever.
          useValue: new Proxy(
            {},
            {
              get: (_t, prop) =>
                typeof prop === 'string' && prop !== 'then' ? async () => [] : undefined,
            }
          ),
        },
        {
          provide: SessionCookieService,
          useValue: new SessionCookieService(new ConfigService()),
        },
        Reflector,
        {
          provide: JwtService,
          useValue: new JwtService({ secret: 'test-secret-do-not-use-in-prod' }),
        },
        AuthTokenService,
        MetricsService,
        // ModuleGuard reads the local-tenant-disable
        // / location-disable tiers from the database (see module.guard.ts).
        //
        // This stub used to be a bare `{}`, on the stated grounds that "this
        // spec never sets request.tenantId, so those tiers are always skipped
        // and the DB is never actually queried". That stopped being true with
        // the httpOnly-cookie auth migration: establishing the tenant moved
        // INTO JwtAuthGuard, which is in this chain, so the tiers now do run
        // and `{}` failed with "this.db.select is not a function" — but only on
        // the one test that gets far enough to reach them.
        //
        // It returns no rows, which is the state this spec wants: no override
        // and no disable anywhere, so entitlement is decided by the licence
        // alone, exactly as the assertions below assume.
        {
          provide: 'DRIZZLE_DB',
          useValue: {
            select: () => ({ from: () => ({ where: () => Promise.resolve([]) }) }),
          },
        },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: FakeLicenceAttachGuard },
        { provide: APP_GUARD, useClass: ModuleGuard },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
    await app.listen(0);

    authTokenService = moduleRef.get(AuthTokenService);
  });

  afterAll(async () => {
    await app.close();
  });

  it('rejects an unauthenticated request with 401 before the module check runs', async () => {
    const res = await httpCall(app, 'GET', '/module-gate-test/catalog-only');
    expect(res.status).toBe(401);
  });

  it('denies with 403 when the tenant has no licence on the request at all (fail closed)', async () => {
    const { token } = authTokenService.issueAccessToken(EMPLOYEE, NO_LICENCE_TENANT);
    const res = await httpCall(app, 'GET', '/module-gate-test/catalog-only', {
      authorization: `Bearer ${token}`,
      'x-tenant-id': NO_LICENCE_TENANT,
    });
    expect(res.status).toBe(403);
  });

  it('allows a route with no @RequireModule() through without a snapshot', async () => {
    const { token } = authTokenService.issueAccessToken(EMPLOYEE, NO_LICENCE_TENANT);
    const res = await httpCall(app, 'GET', '/module-gate-test/open', {
      authorization: `Bearer ${token}`,
      'x-tenant-id': NO_LICENCE_TENANT,
    });
    expect(res.status).toBe(200);
  });

  it('allows a @SkipAuth() + @RequireModule() route through even with no licence', async () => {
    const res = await httpCall(app, 'GET', '/module-gate-test/skip-auth');
    expect(res.status).toBe(200);
  });

  it('denies 403 naming the missing dependency when the target module is entitled but a dependency chain member is not', async () => {
    // CATALOG_ONLY_TENANT has orders + catalog entitled but not identity/tenancy,
    // which 'orders' transitively depends on.
    const { token } = authTokenService.issueAccessToken(EMPLOYEE, CATALOG_ONLY_TENANT);
    const res = await httpCall(app, 'GET', '/module-gate-test/orders-chain', {
      authorization: `Bearer ${token}`,
      'x-tenant-id': CATALOG_ONLY_TENANT,
    });
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/dependency/);
  });

  it('names the switched-off module in the 403, while the tenant keeps reading through another module', async () => {
    const { token } = authTokenService.issueAccessToken(EMPLOYEE, ORDERS_OFF_TENANT);
    const headers = { authorization: `Bearer ${token}`, 'x-tenant-id': ORDERS_OFF_TENANT };
    const off = await httpCall(app, 'GET', '/module-gate-test/orders-chain', headers);
    expect(off.status).toBe(403);
    expect(off.body.message).toMatch(/'orders'/);
    // Switching a module off must never lock the rest of the restaurant out of its own data.
    const other = await httpCall(app, 'GET', '/module-gate-test/catalog-only', headers);
    expect(other.status).toBe(200);
  });

  it('refuses a REAL inventory route when the inventory module is switched off', async () => {
    const { token } = authTokenService.issueAccessToken(EMPLOYEE, INVENTORY_OFF_TENANT);
    const headers = { authorization: `Bearer ${token}`, 'x-tenant-id': INVENTORY_OFF_TENANT };
    const stock = await httpCall(app, 'GET', '/inventory/warehouses', headers);
    expect(stock.status).toBe(403);
    expect(stock.body.message).toMatch(/'inventory'/);
    // Procurement depends on inventory, so a purchase order is refused for the same reason.
    const po = await httpCall(app, 'GET', '/inventory/purchase-orders', headers);
    expect(po.status).toBe(403);
    expect(po.body.message).toMatch(/inventory/);
  });

  it('lets stock routes through but refuses purchase orders when only procurement is off', async () => {
    const { token } = authTokenService.issueAccessToken(EMPLOYEE, PROCUREMENT_OFF_TENANT);
    const headers = { authorization: `Bearer ${token}`, 'x-tenant-id': PROCUREMENT_OFF_TENANT };
    expect((await httpCall(app, 'GET', '/inventory/warehouses', headers)).status).toBe(200);
    const po = await httpCall(app, 'GET', '/inventory/purchase-orders', headers);
    expect(po.status).toBe(403);
    expect(po.body.message).toMatch(/'procurement'/);
    expect((await httpCall(app, 'GET', '/inventory/suppliers', headers)).status).toBe(403);
  });

  it('with cash switched off, opening a cash session is refused while a card payment still works', async () => {
    const { token } = authTokenService.issueAccessToken(EMPLOYEE, CASH_OFF_TENANT);
    const headers = { authorization: `Bearer ${token}`, 'x-tenant-id': CASH_OFF_TENANT };
    const open = await httpCall(app, 'POST', '/payments/cash-sessions', headers);
    expect(open.status).toBe(403);
    expect(open.body.message).toMatch(/'cash'/);
    // Every cash-drawer route is behind the same switch, not only the opening one.
    for (const [method, path] of [
      ['GET', '/payments/cash-sessions'],
      ['POST', '/payments/cash-sessions/s-1/close'],
      ['POST', '/payments/cash-sessions/s-1/movements'],
      ['GET', '/payments/cash-sessions/s-1/summary'],
    ]) {
      expect((await httpCall(app, method, path, headers)).status).toBe(403);
    }
    // Capturing a (card) payment is the payments module and must keep working.
    expect((await httpCall(app, 'POST', '/payments', headers)).status).toBe(201);
    expect((await httpCall(app, 'GET', '/payments/methods', headers)).status).toBe(200);
  });

  it('with cash and payments both on, opening a cash session is allowed', async () => {
    const { token } = authTokenService.issueAccessToken(EMPLOYEE, CASH_ON_TENANT);
    const headers = { authorization: `Bearer ${token}`, 'x-tenant-id': CASH_ON_TENANT };
    expect((await httpCall(app, 'POST', '/payments/cash-sessions', headers)).status).toBe(201);
  });

  it('allows through when the module and its full dependency chain are entitled', async () => {
    const { token } = authTokenService.issueAccessToken(EMPLOYEE, FULL_CHAIN_TENANT);
    const res = await httpCall(app, 'GET', '/module-gate-test/orders-chain', {
      authorization: `Bearer ${token}`,
      'x-tenant-id': FULL_CHAIN_TENANT,
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });
});
