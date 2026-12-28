/**
 * GET /licence/status — guard-chain proof (same order as app.module.ts: JwtAuthGuard,
 * TenancyGuard, LicenceGuard). The route must answer for a locked tenant, yet stay behind
 * authentication and tenancy. Counting and tenant scoping of the numbers are proven against real
 * SQL in test/postgres/licence-status.postgres.spec.ts.
 */
import {
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  INestApplication,
  Injectable,
} from '@nestjs/common';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RbacService } from '../auth/rbac.service';
import { Test } from '@nestjs/testing';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as http from 'http';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { TenancyGuard } from '../../common/guards/tenancy.guard';
import { SessionCookieService } from '../../common/auth/session-cookie.service';
import { AuthTokenService } from '../auth/auth-token.service';
import { MetricsService } from '../metrics/metrics.service';
import { LicenceGuard } from './licence.guard';
import { LicenceStateService } from './licence-state.service';
import { LicenceStatusController } from './licence-status.controller';
import { LicenceStatusService } from './licence-status.service';

// Stands in for GatewayTerminalGuard: the header value is the tenant the gateway belongs to.
@Injectable()
class FakeGatewayTerminalGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const tenant = request.headers['x-test-kds-terminal'];
    if (tenant) {
      request.gatewayTerminal = { terminalType: 'kds', terminalId: 'kds-1', tenantId: tenant };
      request.tenantId = tenant;
    }
    return true;
  }
}

@Controller()
class LockedController {
  @Get('orders')
  orders() {
    return { ok: true };
  }
}

function httpCall(
  app: INestApplication,
  path: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: any }> {
  const addr = app.getHttpServer().address();
  const port = typeof addr === 'object' && addr ? addr.port : 3000;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path, headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        let body: any = data;
        try {
          body = data ? JSON.parse(data) : undefined;
        } catch {
          /* raw text */
        }
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('GET /licence/status (guard chain)', () => {
  let app: INestApplication;
  let tokens: AuthTokenService;
  let statusService: LicenceStatusService;
  let storedRow: Record<string, unknown> | undefined;

  const TENANT = 'tenant-a';
  const OTHER = 'tenant-b';
  const HOUR = 3_600_000;
  const row = (over: Record<string, unknown> = {}) => ({
    tenantId: TENANT,
    subscriptionId: 'sub-1',
    status: 'active',
    modules: ['orders'],
    limits: { maxLocations: 2 },
    currentPeriodEnd: new Date(Date.now() + HOUR),
    graceUntil: new Date(Date.now() + 2 * HOUR),
    ...over,
  });

  // Licence row via select().from().where().limit(); counts via select({n}).from().where().
  const fakeDb = {
    select: () => ({
      from: () => ({
        where: () => {
          const rows = [{ n: 7 }];
          return Object.assign(Promise.resolve(rows), {
            limit: async () => (storedRow ? [storedRow] : []),
          });
        },
      }),
    }),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [LockedController, LicenceStatusController],
      providers: [
        { provide: SessionCookieService, useValue: new SessionCookieService(new ConfigService()) },
        Reflector,
        {
          provide: JwtService,
          useValue: new JwtService({ secret: 'test-secret-do-not-use-in-prod' }),
        },
        AuthTokenService,
        MetricsService,
        { provide: 'DRIZZLE_DB', useValue: fakeDb },
        LicenceStateService,
        LicenceStatusService,
        { provide: RbacService, useValue: { canAccess: async () => true } },
        { provide: APP_GUARD, useClass: FakeGatewayTerminalGuard },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: TenancyGuard },
        { provide: APP_GUARD, useClass: PermissionGuard },
        { provide: APP_GUARD, useClass: LicenceGuard },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await app.listen(0);
    tokens = moduleRef.get(AuthTokenService);
    statusService = moduleRef.get(LicenceStatusService);
  });

  afterAll(async () => {
    await app.close();
  });

  const auth = (tenant = TENANT, selector = tenant) => ({
    authorization: `Bearer ${tokens.issueAccessToken('emp-1', tenant).token}`,
    'x-tenant-id': selector,
  });

  it('answers 200 with state EXPIRED while an ordinary route is locked with 402', async () => {
    storedRow = row({ status: 'expired' });
    const locked = await httpCall(app, '/orders', auth());
    expect(locked.status).toBe(402);
    const res = await httpCall(app, '/licence/status', auth());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      state: 'EXPIRED',
      modules: [],
      usage: { locations: 7, devices: 7, users: 7 },
    });
  });

  it('answers 200 for a hard-locked tenant (grace_until long past)', async () => {
    storedRow = row({
      currentPeriodEnd: new Date(Date.now() - 30 * HOUR),
      graceUntil: new Date(Date.now() - HOUR),
    });
    expect((await httpCall(app, '/orders', auth())).status).toBe(402);
    const res = await httpCall(app, '/licence/status', auth());
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('EXPIRED');
  });

  it('answers NONE with null dates when the tenant has no licence', async () => {
    storedRow = undefined;
    const res = await httpCall(app, '/licence/status', auth());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ state: 'NONE', currentPeriodEnd: null, graceUntil: null });
  });

  it('passes the licence through for a valid tenant', async () => {
    storedRow = row();
    const res = await httpCall(app, '/licence/status', auth());
    expect(res.body).toMatchObject({
      state: 'VALID',
      modules: ['orders'],
      limits: { maxLocations: 2 },
    });
  });

  it.each([
    ['trial', true],
    ['trialing', true],
    [' Trial ', true],
    ['active', false],
    [null, false],
  ])('subscription_status %j is trial=%s on a valid licence', async (subscriptionStatus, trial) => {
    storedRow = row({ subscriptionStatus });
    const res = await httpCall(app, '/licence/status', auth());
    expect(res.body).toMatchObject({ state: 'VALID', trial });
  });

  it('a trial row the parent marks none is not a running trial', async () => {
    storedRow = row({ status: 'none', subscriptionStatus: 'trial' });
    const res = await httpCall(app, '/licence/status', auth());
    expect(res.body).toMatchObject({ state: 'NONE', trial: false });
  });

  it('an expired trial is not reported as a running trial', async () => {
    storedRow = row({
      subscriptionStatus: 'trial',
      currentPeriodEnd: new Date(Date.now() - 10 * 24 * HOUR),
      graceUntil: new Date(Date.now() - 9 * 24 * HOUR),
    });
    const res = await httpCall(app, '/licence/status', auth());
    expect(res.body).toMatchObject({ state: 'EXPIRED', trial: false });
  });

  it.each(['suspended', 'revoked', 'cancelled'])(
    'keeps %s as state EXPIRED (four-state contract) and says why: reason, and no dates',
    async (status) => {
      storedRow = row({ status });
      const res = await httpCall(app, '/licence/status', auth());
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        state: 'EXPIRED',
        reason: status,
        currentPeriodEnd: null,
        graceUntil: null,
      });
      expect((await httpCall(app, '/orders', auth())).status).toBe(402);
    }
  );

  it('a parent verdict of expired + cancelled/revoked subscription_status (defensive: Central Admin sends cancelled as none)', async () => {
    for (const [sub, reason] of [
      ['cancelled', 'cancelled'],
      ['canceled', 'cancelled'],
      ['revoked', 'revoked'],
    ]) {
      storedRow = row({ status: 'expired', subscriptionStatus: sub });
      const res = await httpCall(app, '/licence/status', auth());
      expect(res.body).toMatchObject({
        state: 'EXPIRED',
        reason,
        currentPeriodEnd: null,
        graceUntil: null,
      });
    }
  });

  it('a tenant inside its grace window is GRACE with no reason', async () => {
    storedRow = row({ currentPeriodEnd: new Date(Date.now() - HOUR) });
    const res = await httpCall(app, '/licence/status', auth());
    expect(res.body).toMatchObject({ state: 'GRACE', reason: null });
  });

  it('a genuine expiry reports reason "expired" and keeps its dates; a valid tenant has no reason', async () => {
    storedRow = row({ status: 'expired' });
    const expired = await httpCall(app, '/licence/status', auth());
    expect(expired.body.reason).toBe('expired');
    expect(expired.body.graceUntil).not.toBeNull();
    storedRow = row();
    expect((await httpCall(app, '/licence/status', auth())).body.reason).toBeNull();
    storedRow = undefined;
    expect((await httpCall(app, '/licence/status', auth())).body.reason).toBeNull();
  });

  it('lets a kitchen screen (gateway credential, no employee) read it, with PermissionGuard in the chain', async () => {
    storedRow = row({ status: 'expired' });
    const res = await httpCall(app, '/licence/status', {
      'x-test-kds-terminal': TENANT,
      'x-tenant-id': TENANT,
    });
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('EXPIRED');
    // The same screen is still refused on a route that did not opt in (default closed).
    expect(
      (await httpCall(app, '/orders', { 'x-test-kds-terminal': TENANT, 'x-tenant-id': TENANT }))
        .status
    ).toBe(403);
  });

  it('is still behind authentication: no token is 401, not bypassed', async () => {
    expect((await httpCall(app, '/licence/status')).status).toBe(401);
  });

  it('takes the tenant from the token only: a foreign tenant selector is refused', async () => {
    storedRow = row();
    const spy = jest.spyOn(statusService, 'getStatus');
    const res = await httpCall(app, '/licence/status', auth(TENANT, OTHER));
    expect(res.status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
    await httpCall(app, '/licence/status', auth(OTHER));
    expect(spy).toHaveBeenCalledWith(OTHER);
    spy.mockRestore();
  });
});
