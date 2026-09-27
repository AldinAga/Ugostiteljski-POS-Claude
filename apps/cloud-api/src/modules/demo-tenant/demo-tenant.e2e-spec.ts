/**
 * `/central/demo-tenants` through a real HTTP server, the REAL CentralAuthGuard and
 * the REAL CentralAuthService token check. The service is a stub: this file is
 * about who can reach the route, not what it does (Postgres tier covers that).
 */
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as http from 'http';
import { SessionCookieService } from '../../common/auth/session-cookie.service';
import { AuditService } from '../audit/audit.service';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { CentralAuthService } from '../central-auth/central-auth.service';
import { MetricsService } from '../metrics/metrics.service';
import { DemoTenantController } from './demo-tenant.controller';
import { DemoTenantService } from './demo-tenant.service';

const CENTRAL_SECRET = 'central-secret-for-e2e';
const TENANT_SECRET = 'tenant-secret-for-e2e';

function get(app: INestApplication, path: string, token?: string): Promise<number> {
  const address = (app.getHttpServer() as http.Server).address() as any;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: address.port,
        path,
        method: 'GET',
        headers: token ? { authorization: `Bearer ${token}` } : {},
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('GET /central/demo-tenants authentication (e2e)', () => {
  let app: INestApplication;
  const list = jest.fn().mockResolvedValue([]);
  const centralJwt = new JwtService({ secret: CENTRAL_SECRET });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [DemoTenantController],
      providers: [
        { provide: DemoTenantService, useValue: { list } },
        { provide: AuditService, useValue: { log: jest.fn() } },
        CentralAuthGuard,
        {
          provide: CentralAuthService,
          useValue: new CentralAuthService({}, centralJwt, {} as any, {} as any, {} as any),
        },
        {
          provide: SessionCookieService,
          useValue: new SessionCookieService(new ConfigService()),
        },
        { provide: MetricsService, useValue: { recordAuthFailure: jest.fn() } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0, '127.0.0.1');
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => list.mockClear());

  const staffClaims = {
    sub: 'emp-1',
    employeeId: 'emp-1',
    tenantId: '22222222-2222-4222-8222-222222222222',
    type: 'access',
  };

  it('rejects a tenant staff token with 401', async () => {
    const token = new JwtService({ secret: TENANT_SECRET }).sign(staffClaims);
    expect(await get(app, '/central/demo-tenants', token)).toBe(401);
    expect(list).not.toHaveBeenCalled();
  });

  it('rejects staff claims even when signed with the central secret (no central scope)', async () => {
    expect(await get(app, '/central/demo-tenants', centralJwt.sign(staffClaims))).toBe(401);
    expect(list).not.toHaveBeenCalled();
  });

  it('rejects a request with no token', async () => {
    expect(await get(app, '/central/demo-tenants')).toBe(401);
  });

  it('accepts a central-admin access token', async () => {
    const token = centralJwt.sign({
      centralAdminId: 'ca-1',
      scope: 'central_admin',
      tokenType: 'access',
      jti: 'j-1',
    });
    expect(await get(app, '/central/demo-tenants', token)).toBe(200);
    expect(list).toHaveBeenCalled();
  });
});
