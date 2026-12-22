/**
 * @AllowLapsedLicence through the real global chain (JwtAuth, Tenancy, Permission, Licence):
 * an EXPIRED tenant can still READ what the marker allows, nothing else, and a tenant that never
 * had a licence (NONE) gets nothing. Stub controllers carry the real decorators; which real
 * routes carry the marker is pinned in common/guards/lapsed-licence-routes.spec.ts.
 */
import { Controller, Get, INestApplication, Patch, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as http from 'http';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { TenancyGuard } from '../../common/guards/tenancy.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { AllowLapsedLicence } from '../../common/guards/lapsed-licence.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { SessionCookieService } from '../../common/auth/session-cookie.service';
import { AuthTokenService } from '../auth/auth-token.service';
import { RbacService } from '../auth/rbac.service';
import { MetricsService } from '../metrics/metrics.service';
import { LicenceGuard } from './licence.guard';
import { LicenceStateService } from './licence-state.service';

@Controller('t')
class StubController {
  @Get('read')
  @AllowLapsedLicence()
  @RequirePermission('orders.read')
  read() {
    return { ok: 'read' };
  }

  @Get('unmarked-read')
  @RequirePermission('orders.read')
  unmarkedRead() {
    return { ok: 'unmarked' };
  }

  @Post('create')
  @RequirePermission('orders.create')
  create() {
    return { ok: 'create' };
  }

  @Patch('edit')
  @RequirePermission('orders.add_item')
  edit() {
    return { ok: 'edit' };
  }
}

function call(
  app: INestApplication,
  method: string,
  path: string,
  headers: Record<string, string>
): Promise<{ status: number; body: any }> {
  const addr = app.getHttpServer().address();
  const port = typeof addr === 'object' && addr ? addr.port : 3000;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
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

describe('@AllowLapsedLicence (guard chain)', () => {
  let app: INestApplication;
  let tokens: AuthTokenService;
  let storedRow: Record<string, unknown> | undefined;
  let allowRbac = true;
  const HOUR = 3_600_000;
  const TENANT = 'tenant-a';
  const row = (over: Record<string, unknown> = {}) => ({
    tenantId: TENANT,
    subscriptionId: 'sub-1',
    status: 'active',
    modules: ['orders'],
    limits: {},
    currentPeriodEnd: new Date(Date.now() + HOUR),
    graceUntil: new Date(Date.now() + 2 * HOUR),
    ...over,
  });
  const fakeDb = {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => (storedRow ? [storedRow] : []) }),
      }),
    }),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [StubController],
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
        { provide: RbacService, useValue: { canAccess: async () => allowRbac } },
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
  });

  afterAll(async () => {
    await app.close();
  });

  const auth = () => ({
    authorization: `Bearer ${tokens.issueAccessToken('emp-1', TENANT).token}`,
    'x-tenant-id': TENANT,
  });

  it('EXPIRED: the marked read answers 200, every other route stays 402', async () => {
    storedRow = row({ status: 'expired' });
    expect((await call(app, 'GET', '/t/read', auth())).status).toBe(200);
    expect((await call(app, 'GET', '/t/unmarked-read', auth())).status).toBe(402);
    expect((await call(app, 'POST', '/t/create', auth())).status).toBe(402);
    const edit = await call(app, 'PATCH', '/t/edit', auth());
    expect(edit.status).toBe(402);
    expect(edit.body).toMatchObject({ code: 'subscription_expired' });
  });

  it('a grace_until long past is EXPIRED too, and the read still works', async () => {
    storedRow = row({
      currentPeriodEnd: new Date(Date.now() - 30 * HOUR),
      graceUntil: new Date(Date.now() - HOUR),
    });
    expect((await call(app, 'GET', '/t/read', auth())).status).toBe(200);
    expect((await call(app, 'POST', '/t/create', auth())).status).toBe(402);
  });

  it('NONE (never licensed): nothing is readable, marker or not', async () => {
    storedRow = undefined;
    const res = await call(app, 'GET', '/t/read', auth());
    expect(res.status).toBe(402);
    expect(res.body).toMatchObject({ code: 'no_entitlement' });
  });

  it('VALID: everything answers as before', async () => {
    storedRow = row();
    expect((await call(app, 'GET', '/t/read', auth())).status).toBe(200);
    expect((await call(app, 'POST', '/t/create', auth())).status).toBe(201);
  });

  it.each(['suspended', 'revoked', 'cancelled'])(
    "a '%s' licence is NOT an expiry: the marked read stays 402",
    async (status) => {
      storedRow = row({ status });
      const res = await call(app, 'GET', '/t/read', auth());
      expect(res.status).toBe(402);
      expect(res.body).toMatchObject({ code: 'licence_blocked', reason: status });
    }
  );

  it('an active row without grace_until (cannot tell it expired) stays 402', async () => {
    storedRow = row({ graceUntil: null });
    expect((await call(app, 'GET', '/t/read', auth())).status).toBe(402);
  });

  it('permissions still apply under an expired licence: canAccess=false is 403', async () => {
    storedRow = row({ status: 'expired' });
    allowRbac = false;
    try {
      expect((await call(app, 'GET', '/t/read', auth())).status).toBe(403);
    } finally {
      allowRbac = true;
    }
  });

  it("a token of tenant A with tenant B's selector is refused, expired licence or not", async () => {
    storedRow = row({ status: 'expired' });
    const res = await call(app, 'GET', '/t/read', {
      authorization: `Bearer ${tokens.issueAccessToken('emp-1', TENANT).token}`,
      'x-tenant-id': 'tenant-b',
    });
    expect(res.status).toBe(403);
  });

  it('is still behind authentication: no token is 401', async () => {
    storedRow = row({ status: 'expired' });
    expect((await call(app, 'GET', '/t/read', {})).status).toBe(401);
  });
});
