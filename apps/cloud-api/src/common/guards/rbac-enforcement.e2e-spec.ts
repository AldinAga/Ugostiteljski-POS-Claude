/**
 * RBAC enforcement — end-to-end proof.
 *
 * Proves that JwtAuthGuard + PermissionGuard, wired together the same way
 * app.module.ts wires them globally (JwtAuthGuard first, PermissionGuard
 * second), actually enforce:
 *   - no/invalid token -> 401 (JwtAuthGuard)
 *   - valid token but RbacService denies the permission -> 403 (PermissionGuard)
 *   - valid token and RbacService grants the permission -> 200 (allowed through)
 *
 * This does NOT reuse the existing per-module e2e specs (catalog/orders/kds/
 * payments), because those bootstrap an isolated `Test.createTestingModule`
 * with only [DatabaseModule, <FeatureModule>] — they never import AppModule,
 * so the globally-registered APP_GUARD providers (TenancyGuard, JwtAuthGuard,
 * PermissionGuard, SubscriptionSnapshotGuard) never run in those tests either
 * way. This spec instead builds a minimal app with the real guard classes
 * applied explicitly, against a throwaway controller, to prove the guard
 * chain's wiring/order/behavior directly.
 */
import { Controller, Get, INestApplication, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import * as http from 'http';
import { JwtAuthGuard } from './jwt-auth.guard';
import { RequirePermission } from './permissions.decorator';
import { AuthTokenService } from '../../modules/auth/auth-token.service';
import { MetricsService } from '../../modules/metrics/metrics.service';
import { PermissionGuard } from './permission.guard';
import { RbacService } from '../../modules/auth/rbac.service';
// JwtAuthGuard/CentralAuthGuard gained this dependency in the httpOnly-cookie
// auth migration; this module builds its provider list by hand.
import { ConfigService } from '@nestjs/config';
import { SessionCookieService } from '../auth/session-cookie.service';

@Controller('rbac-test')
class RbacTestController {
  @Get('open')
  open() {
    return { ok: true };
  }

  @Post('protected')
  @RequirePermission('test.permission')
  protectedRoute() {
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

describe('RBAC enforcement — JwtAuthGuard + PermissionGuard (e2e proof)', () => {
  let app: INestApplication;
  let authTokenService: AuthTokenService;
  let canAccessMock: jest.Mock;

  const TENANT = 't-1';
  const EMPLOYEE = 'emp-1';

  beforeAll(async () => {
    canAccessMock = jest.fn();

    const moduleRef = await Test.createTestingModule({
      controllers: [RbacTestController],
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
        { provide: RbacService, useValue: { canAccess: canAccessMock } },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: PermissionGuard },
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

  it('rejects an unauthenticated request with 401 before RBAC is even checked', async () => {
    const res = await httpCall(app, 'POST', '/rbac-test/protected');
    expect(res.status).toBe(401);
    expect(canAccessMock).not.toHaveBeenCalled();
  });

  it('rejects an authenticated request lacking the required permission with 403', async () => {
    canAccessMock.mockResolvedValueOnce(false);
    const { token } = authTokenService.issueAccessToken(EMPLOYEE, TENANT);
    const res = await httpCall(app, 'POST', '/rbac-test/protected', {
      authorization: `Bearer ${token}`,
      'x-tenant-id': TENANT,
    });
    expect(res.status).toBe(403);
    expect(canAccessMock).toHaveBeenCalledWith(TENANT, EMPLOYEE, 'test.permission');
  });

  it('allows an authenticated request that has the required permission (200)', async () => {
    canAccessMock.mockResolvedValueOnce(true);
    const { token } = authTokenService.issueAccessToken(EMPLOYEE, TENANT);
    const res = await httpCall(app, 'POST', '/rbac-test/protected', {
      authorization: `Bearer ${token}`,
      'x-tenant-id': TENANT,
    });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ ok: true });
  });

  it('allows a route with no @RequirePermission() through without touching RbacService', async () => {
    const { token } = authTokenService.issueAccessToken(EMPLOYEE, TENANT);
    const res = await httpCall(app, 'GET', '/rbac-test/open', {
      authorization: `Bearer ${token}`,
      'x-tenant-id': TENANT,
    });
    expect(res.status).toBe(200);
  });
});
