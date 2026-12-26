/**
 * /analytics/fiscal/* behind the real JwtAuthGuard -> TenancyGuard -> PermissionGuard chain,
 * with the service stubbed. Proves what the HTTP layer owns: the permission gate, the
 * authenticated tenant (never a query/body value) reaching the service, DTO validation, and
 * the module gate metadata. What the service does with the tenant is proven against real SQL
 * in test/postgres/fiscal-analytics.postgres.spec.ts.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as http from 'http';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { TenancyGuard } from '../../common/guards/tenancy.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { MODULE_KEY } from '../../common/guards/module.decorator';
import { SessionCookieService } from '../../common/auth/session-cookie.service';
import { AuthTokenService } from '../auth/auth-token.service';
import { MetricsService } from '../metrics/metrics.service';
import { RbacService } from '../auth/rbac.service';
import { AnalyticsController } from './analytics.controller';
import { AnalyticsService } from './analytics.service';
import { FiscalAnalyticsService } from './fiscal-analytics.service';
import { CogsMarginService } from './cogs-margin.service';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = '99999999-9999-4999-8999-999999999999';
const LOCATION = '22222222-2222-4222-8222-222222222222';

const GRANTS: Record<string, string[] | '*'> = {
  owner: '*',
  reports: ['analytics.reports.view'],
  waiter: ['orders.create', 'orders.read'],
};

function get(app: INestApplication, path: string, token: string) {
  const addr = app.getHttpServer().address();
  const port = typeof addr === 'object' && addr ? addr.port : 3000;
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    http
      .get(
        { host: '127.0.0.1', port, path, headers: { authorization: `Bearer ${token}` } },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            let body: any = data;
            try {
              body = data ? JSON.parse(data) : undefined;
            } catch {
              /* raw */
            }
            resolve({ status: res.statusCode ?? 0, body });
          });
        }
      )
      .on('error', reject);
  });
}

describe('GET /analytics/fiscal/* (e2e)', () => {
  let app: INestApplication;
  let tokens: Record<string, string>;
  let otherTenantToken: string;
  const fiscal = {
    listDocuments: jest.fn().mockResolvedValue({ rows: [], nextCursor: null }),
    summary: jest
      .fn()
      .mockResolvedValue({ rows: [], tax: [], refundTotalMinor: 0, failedCount: 0 }),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AnalyticsController],
      providers: [
        Reflector,
        { provide: SessionCookieService, useValue: new SessionCookieService(new ConfigService()) },
        { provide: JwtService, useValue: new JwtService({ secret: 'test-secret-do-not-use' }) },
        AuthTokenService,
        MetricsService,
        {
          provide: RbacService,
          useValue: {
            canAccess: jest.fn(async (tenantId: string, employeeId: string, key: string) => {
              const grants = GRANTS[employeeId];
              return grants === '*' || (grants ?? []).includes(key);
            }),
          },
        },
        { provide: AnalyticsService, useValue: {} },
        { provide: FiscalAnalyticsService, useValue: fiscal },
        { provide: CogsMarginService, useValue: { report: jest.fn() } },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: TenancyGuard },
        { provide: APP_GUARD, useClass: PermissionGuard },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      })
    );
    await app.init();
    await app.listen(0);
    const auth = moduleRef.get(AuthTokenService);
    tokens = Object.fromEntries(
      Object.keys(GRANTS).map((r) => [r, auth.issueAccessToken(r, TENANT).token])
    );
    otherTenantToken = auth.issueAccessToken('reports', OTHER_TENANT).token;
  });

  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => jest.clearAllMocks());

  const docs = `/analytics/fiscal/documents?locationId=${LOCATION}`;
  const summary = `/analytics/fiscal/summary?locationId=${LOCATION}&from=2026-12-01&to=2026-12-07`;

  it.each([docs, summary])(
    'a waiter without analytics.reports.view gets 403 on %s',
    async (path) => {
      const res = await get(app, path, tokens.waiter);
      expect(res.status).toBe(403);
      expect(String(res.body?.message)).toMatch(/analytics\.reports\.view/);
      expect(fiscal.listDocuments).not.toHaveBeenCalled();
      expect(fiscal.summary).not.toHaveBeenCalled();
    }
  );

  it('the controller is behind the analytics module gate', () => {
    expect(Reflect.getMetadata(MODULE_KEY, AnalyticsController)).toBe('analytics');
  });

  it('passes the AUTHENTICATED tenant to the list; a tenant in the query is refused', async () => {
    const res = await get(
      app,
      `${docs}&type=Normal&limit=10&tenantId=${OTHER_TENANT}`,
      tokens.reports
    );
    // TenancyGuard refuses a tenant in the query that is not the token's tenant
    expect(res.status).toBe(403);
    expect(fiscal.listDocuments).not.toHaveBeenCalled();

    const ok = await get(app, `${docs}&type=Normal&limit=10`, tokens.reports);
    expect(ok.status).toBe(200);
    expect(fiscal.listDocuments).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        locationId: LOCATION,
        invoiceType: 'Normal',
        limit: 10,
      })
    );
  });

  it("another tenant's token reaches the service with ITS tenant, not the first one's", async () => {
    await get(app, docs, otherTenantToken);
    expect(fiscal.listDocuments).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: OTHER_TENANT, locationId: LOCATION })
    );
  });

  it('summary echoes the window and the service result', async () => {
    const res = await get(app, summary, tokens.owner);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ locationId: LOCATION, from: '2026-12-01', to: '2026-12-07' });
    expect(fiscal.summary).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT }));
  });

  it.each([
    ['a non-uuid location', '/analytics/fiscal/documents?locationId=nope'],
    ['an impossible date', `${docs}&from=2026-02-30`],
    ['an unknown status', `${docs}&status=pending`],
    ['limit above 200', `${docs}&limit=201`],
    ['a summary without a range', `/analytics/fiscal/summary?locationId=${LOCATION}`],
    [
      'a summary over 92 days',
      `/analytics/fiscal/summary?locationId=${LOCATION}&from=2026-01-01&to=2026-12-01`,
    ],
  ])('refuses %s with 400', async (_n, path) => {
    const res = await get(app, path, tokens.reports);
    expect(res.status).toBe(400);
    expect(fiscal.listDocuments).not.toHaveBeenCalled();
    expect(fiscal.summary).not.toHaveBeenCalled();
  });
});
