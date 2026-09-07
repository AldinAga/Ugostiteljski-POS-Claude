/**
 * Module-entitlement enforcement — end-to-end proof.
 *
 * Proves that JwtAuthGuard + a snapshot-attaching stub (standing in for
 * SubscriptionSnapshotGuard, which attaches `request.entitlementSnapshot`)
 * + ModuleGuard, wired together the same way app.module.ts wires them
 * globally (JwtAuthGuard, then SubscriptionSnapshotGuard, then ModuleGuard,
 * then PermissionGuard), actually enforce:
 *   - no token -> 401 (JwtAuthGuard), ModuleGuard never reached
 *   - authenticated, but the target module isn't in the entitlement snapshot -> 403
 *   - authenticated, target module entitled but a dependency isn't -> 403 naming the dependency
 *   - authenticated, target module + full dependency chain entitled -> 200
 *   - a route with no @RequireModule() is allowed through untouched
 *   - a route with @SkipAuth() bypasses the module check even with no snapshot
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
// JwtAuthGuard/CentralAuthGuard gained this dependency in the httpOnly-cookie
// auth migration; this module builds its provider list by hand.
import { ConfigService } from '@nestjs/config';
import { SessionCookieService } from '../auth/session-cookie.service';

/**
 * Stand-in for SubscriptionSnapshotGuard: attaches a fixed
 * `request.entitlementSnapshot` (or none, for the "no snapshot" tenant) so
 * this spec can exercise ModuleGuard in isolation without needing a real DB
 * / EntitlementService.
 */
@Injectable()
class FakeSnapshotAttachGuard implements CanActivate {
  static snapshotsByTenant: Record<string, any> = {};

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const tenantId = request.tenantId ?? request.headers['x-tenant-id'];
    const snapshot = FakeSnapshotAttachGuard.snapshotsByTenant[tenantId];
    if (snapshot) request.entitlementSnapshot = snapshot;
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

  const NO_SNAPSHOT_TENANT = 'tenant-no-snapshot';
  const CATALOG_ONLY_TENANT = 'tenant-catalog-only';
  const FULL_CHAIN_TENANT = 'tenant-full-chain';
  const EMPLOYEE = 'emp-1';

  beforeAll(async () => {
    FakeSnapshotAttachGuard.snapshotsByTenant = {
      [CATALOG_ONLY_TENANT]: {
        payload: {
          // 'orders' itself and 'catalog' are entitled, but 'identity'
          // (and its own dependency 'tenancy') are not — exercises the
          // "target entitled, dependency missing" branch.
          module_entitlements: [
            { moduleId: 'orders', entitled: true },
            { moduleId: 'catalog', entitled: true },
          ],
          features: [],
        },
      },
      [FULL_CHAIN_TENANT]: {
        payload: {
          module_entitlements: [
            { moduleId: 'orders', entitled: true },
            { moduleId: 'catalog', entitled: true },
            { moduleId: 'identity', entitled: true },
            { moduleId: 'tenancy', entitled: true },
          ],
          features: [],
        },
      },
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [ModuleGateTestController],
      providers: [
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
        // ModuleGuard reads the central-tenant-override / local-tenant-disable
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
        // and no disable anywhere, so entitlement is decided by the snapshot
        // alone, exactly as the assertions below assume.
        {
          provide: 'DRIZZLE_DB',
          useValue: {
            select: () => ({ from: () => ({ where: () => Promise.resolve([]) }) }),
          },
        },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: FakeSnapshotAttachGuard },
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

  it('denies with 403 when the tenant has no entitlement snapshot at all (fail closed)', async () => {
    const { token } = authTokenService.issueAccessToken(EMPLOYEE, NO_SNAPSHOT_TENANT);
    const res = await httpCall(app, 'GET', '/module-gate-test/catalog-only', {
      authorization: `Bearer ${token}`,
      'x-tenant-id': NO_SNAPSHOT_TENANT,
    });
    expect(res.status).toBe(403);
  });

  it('allows a route with no @RequireModule() through without a snapshot', async () => {
    const { token } = authTokenService.issueAccessToken(EMPLOYEE, NO_SNAPSHOT_TENANT);
    const res = await httpCall(app, 'GET', '/module-gate-test/open', {
      authorization: `Bearer ${token}`,
      'x-tenant-id': NO_SNAPSHOT_TENANT,
    });
    expect(res.status).toBe(200);
  });

  it('allows a @SkipAuth() + @RequireModule() route through even with no snapshot', async () => {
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
