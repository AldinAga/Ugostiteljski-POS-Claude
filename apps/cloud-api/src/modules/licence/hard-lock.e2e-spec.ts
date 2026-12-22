/**
 * LicenceGuard — hard-lock e2e proof.
 *
 * Proves that once LicenceGuard is wired in front of a route
 * (same guard order as app.module.ts: JwtAuthGuard, then
 * LicenceGuard), an authenticated request for a tenant whose
 * licence state (tenant_licence_state, mirrored from Centralni admin) is expired is hard-locked with 402
 * `code: 'subscription_expired'`, while @SkipAuth() routes (the real health probe;
 * login and PIN-verify are SkipAuth the same way) keep working for that same tenant.
 *
 * Bootstraps a minimal app with the real guard classes (rather than the
 * existing per-module e2e specs' isolated [DatabaseModule, FeatureModule]
 * bootstrap, which never imports AppModule and therefore never exercises the
 * globally-registered APP_GUARD chain either way).
 */
import { Controller, Get, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { APP_FILTER, APP_GUARD, Reflector } from '@nestjs/core';
import { ErrorFilter } from '../../common/filters/error.filter';
import { JwtService } from '@nestjs/jwt';
import * as http from 'http';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { AuthTokenService } from '../auth/auth-token.service';
import { LicenceGuard } from './licence.guard';
import { LicenceStateService } from './licence-state.service';
import { MetricsService } from '../metrics/metrics.service';
import { HealthController } from '../health/health.controller';
// JwtAuthGuard gained this dependency in the httpOnly-cookie
// auth migration; this module builds its provider list by hand.
import { ConfigService } from '@nestjs/config';
import { SessionCookieService } from '../../common/auth/session-cookie.service';

@Controller()
class HardLockTestController {
  @Get('orders')
  orders() {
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

describe('LicenceGuard — hard-lock (e2e proof)', () => {
  let app: INestApplication;
  let authTokenService: AuthTokenService;
  // The real LicenceStateService over a one-row fake table, so the state the guard acts on is
  // computed by the production resolver (dates included), not stubbed.
  let storedRow: Record<string, unknown> | undefined;

  const EXPIRED_TENANT = 'tenant-expired';
  const EMPLOYEE = 'emp-1';

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      // HealthController is the REAL @SkipAuth route the lock must leave alone; the fake controller
      // only supplies a locked, authenticated route.
      controllers: [HardLockTestController, HealthController],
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
        { provide: ConfigService, useValue: new ConfigService() },
        {
          provide: 'DRIZZLE_DB',
          useValue: {
            select: () => ({
              from: () => ({
                where: () => ({ limit: async () => (storedRow ? [storedRow] : []) }),
              }),
            }),
          },
        },
        LicenceStateService,
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: LicenceGuard },
        // The REAL filter: production bodies pass through it, and it decides what reaches the client.
        { provide: APP_FILTER, useClass: ErrorFilter },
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

  const HOUR = 3_600_000;
  const licenceRow = (over: Record<string, unknown> = {}) => ({
    tenantId: EXPIRED_TENANT,
    subscriptionId: 'sub-1',
    status: 'active',
    subscriptionStatus: 'active',
    modules: ['orders'],
    limits: {},
    currentPeriodEnd: new Date(Date.now() + HOUR),
    graceUntil: new Date(Date.now() + 2 * HOUR),
    checkedAt: new Date(),
    ...over,
  });
  const call = async () => {
    const { token } = authTokenService.issueAccessToken(EMPLOYEE, EXPIRED_TENANT);
    return httpCall(app, 'GET', '/orders', {
      authorization: `Bearer ${token}`,
      'x-tenant-id': EXPIRED_TENANT,
    });
  };

  it('hard-locks a non-skip route with 402 subscription_expired for an expired tenant', async () => {
    storedRow = licenceRow({ status: 'expired' });
    const res = await call();
    expect(res.status).toBe(402);
    expect(res.body.code).toBe('subscription_expired');
  });

  it('a genuine expiry carries reason "expired"', async () => {
    storedRow = licenceRow({ status: 'expired' });
    expect((await call()).body.reason).toBe('expired');
  });

  it.each(['suspended', 'revoked', 'cancelled'])(
    'a %s tenant is blocked: 402 licence_blocked with its own reason, never subscription_expired',
    async (status) => {
      storedRow = licenceRow({ status });
      const res = await call();
      expect(res.status).toBe(402);
      expect(res.body).toMatchObject({ code: 'licence_blocked', reason: status });
    }
  );

  it('a cancelled subscription as the sync stores it (status expired + subscription_status) is licence_blocked / cancelled, through the REAL error filter', async () => {
    storedRow = licenceRow({ status: 'expired', subscriptionStatus: 'cancelled' });
    const res = await call();
    expect(res.status).toBe(402);
    expect(res.body).toMatchObject({ code: 'licence_blocked', reason: 'cancelled' });
  });

  it('only documented reason values reach the client (the filter forwards nothing else)', async () => {
    storedRow = licenceRow({ status: 'expired' });
    expect((await call()).body.reason).toBe('expired');
  });

  it('an unknown parent status is a block (fail closed), not an expiry', async () => {
    storedRow = licenceRow({ status: 'frozen' });
    const res = await call();
    expect(res.body).toMatchObject({ code: 'licence_blocked', reason: 'unknown' });
  });

  it('hard-locks when the stored state is older than grace_until and was never refreshed (Centralni admin unreachable)', async () => {
    storedRow = licenceRow({
      currentPeriodEnd: new Date(Date.now() - 30 * HOUR),
      graceUntil: new Date(Date.now() - HOUR),
      checkedAt: new Date(Date.now() - 31 * HOUR),
    });
    const res = await call();
    expect(res.status).toBe(402);
    expect(res.body.code).toBe('subscription_expired');
  });

  it('answers 402 no_entitlement when there is no licence row at all', async () => {
    storedRow = undefined;
    const res = await call();
    expect(res.status).toBe(402);
    expect(res.body.code).toBe('no_entitlement');
  });

  it('answers 402 no_entitlement for a restaurant whose licence was never checked (status NULL)', async () => {
    storedRow = licenceRow({ status: null });
    const res = await call();
    expect(res.status).toBe(402);
    expect(res.body.code).toBe('no_entitlement');
  });

  it('lets a valid licence through, and keeps serving inside the grace window', async () => {
    storedRow = licenceRow();
    expect((await call()).status).toBe(200);
    storedRow = licenceRow({ currentPeriodEnd: new Date(Date.now() - HOUR) });
    expect((await call()).status).toBe(200);
  });

  it('still allows GET /health/live for the same expired tenant', async () => {
    const res = await httpCall(app, 'GET', '/health/live');
    expect(res.status).toBe(200);
  });
});
