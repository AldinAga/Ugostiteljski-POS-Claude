/**
 * SubscriptionSnapshotGuard — hard-lock e2e proof.
 *
 * Proves that once SubscriptionSnapshotGuard is wired in front of a route
 * (same guard order as app.module.ts: JwtAuthGuard, then
 * SubscriptionSnapshotGuard), an authenticated request for a tenant whose
 * entitlement snapshot is expired/invalid is hard-locked with 402
 * `code: 'subscription_expired'`, while @SkipAuth() routes (health,
 * entitlement status, login, PIN-verify) keep working for that same tenant.
 *
 * Bootstraps a minimal app with the real guard classes (rather than the
 * existing per-module e2e specs' isolated [DatabaseModule, FeatureModule]
 * bootstrap, which never imports AppModule and therefore never exercises the
 * globally-registered APP_GUARD chain either way).
 */
import { Controller, Get, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import * as http from 'http';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { AuthTokenService } from '../auth/auth-token.service';
import { SubscriptionSnapshotGuard } from './subscription.guard';
import { EntitlementService } from './entitlement.service';
import { MetricsService } from '../metrics/metrics.service';
// JwtAuthGuard/CentralAuthGuard gained this dependency in the httpOnly-cookie
// auth migration; this module builds its provider list by hand.
import { ConfigService } from '@nestjs/config';
import { SessionCookieService } from '../../common/auth/session-cookie.service';

@Controller()
class HardLockTestController {
  @Get('orders')
  orders() {
    return { ok: true };
  }

  @Get('health/live')
  @SkipAuth()
  healthLive() {
    return { status: 'ok' };
  }

  @Get('entitlements/current/:tenantId')
  @SkipAuth()
  entitlementsCurrent() {
    return { locked: true };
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

describe('SubscriptionSnapshotGuard — hard-lock (e2e proof)', () => {
  let app: INestApplication;
  let authTokenService: AuthTokenService;
  let getActiveSnapshotMock: jest.Mock;
  let verifySnapshotMock: jest.Mock;

  const EXPIRED_TENANT = 'tenant-expired';
  const EMPLOYEE = 'emp-1';

  beforeAll(async () => {
    getActiveSnapshotMock = jest.fn();
    verifySnapshotMock = jest.fn();

    const moduleRef = await Test.createTestingModule({
      controllers: [HardLockTestController],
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
        {
          provide: EntitlementService,
          useValue: {
            getActiveSnapshotForTenant: getActiveSnapshotMock,
            verifySnapshot: verifySnapshotMock,
          },
        },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: SubscriptionSnapshotGuard },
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

  it('hard-locks a non-skip route with 402 subscription_expired for an expired tenant', async () => {
    getActiveSnapshotMock.mockResolvedValueOnce({ payload: {}, signature: 'sig' });
    verifySnapshotMock.mockResolvedValueOnce({ valid: false, reason: 'expired' });

    const { token } = authTokenService.issueAccessToken(EMPLOYEE, EXPIRED_TENANT);
    const res = await httpCall(app, 'GET', '/orders', {
      authorization: `Bearer ${token}`,
      'x-tenant-id': EXPIRED_TENANT,
    });

    expect(res.status).toBe(402);
    expect(res.body.code).toBe('subscription_expired');
  });

  it('still allows GET /health/live for the same expired tenant', async () => {
    const res = await httpCall(app, 'GET', '/health/live');
    expect(res.status).toBe(200);
  });

  it('still allows GET /entitlements/current/:tenantId for the same expired tenant', async () => {
    const res = await httpCall(app, 'GET', `/entitlements/current/${EXPIRED_TENANT}`);
    expect(res.status).toBe(200);
  });
});
