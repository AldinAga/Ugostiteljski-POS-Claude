/**
 * Fail-closed route permissions — end-to-end by role.
 *
 * The real AuditController, LegalEntityController, OrderController and
 * KdsController, behind the real JwtAuthGuard -> TenancyGuard -> PermissionGuard
 * chain in app.module.ts order, with only the services and the role store
 * stubbed. It proves the two halves of the change together: routes that used to
 * be open now refuse a waiter, and the everyday POS/KDS flows still pass for the
 * roles that run them.
 *
 * ROLE_GRANTS is the oracle, written out by hand from the seed's role specs plus
 * what migration 0032 grants; the Postgres tier
 * (test/postgres/route-permission-grants.postgres.spec.ts) proves the real data
 * path produces the same answers.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as http from 'http';
import { JwtAuthGuard } from './jwt-auth.guard';
import { TenancyGuard } from './tenancy.guard';
import { PermissionGuard } from './permission.guard';
import { SessionCookieService } from '../auth/session-cookie.service';
import { AuthTokenService } from '../../modules/auth/auth-token.service';
import { MetricsService } from '../../modules/metrics/metrics.service';
import { RbacService } from '../../modules/auth/rbac.service';
import { AuditController } from '../../modules/audit/audit.controller';
import { AuditService } from '../../modules/audit/audit.service';
import { LegalEntityController } from '../../modules/tenant/legal-entity.controller';
import { LegalEntityService } from '../../modules/tenant/legal-entity.service';
import { OrderController } from '../../modules/orders/order.controller';
import { OrderService } from '../../modules/orders/order.service';
import { KdsController } from '../../modules/kds/kds.controller';
import { KdsService } from '../../modules/kds/kds.service';
import { TenantController } from '../../modules/tenant/tenant.controller';
import { TenantService } from '../../modules/tenant/tenant.service';

const TENANT = '11111111-1111-4111-8111-111111111111';

const ROLE_GRANTS: Record<string, string[] | '*'> = {
  owner: '*',
  waiter: [
    'orders.create',
    'orders.read',
    'orders.add_item',
    'orders.send',
    'work_shifts.clock',
    'roster.view',
    'catalog.view',
    'venue.view',
    'pos.tables.manage',
  ],
  kitchen: ['kds.bump_ticket', 'kds.recall_ticket', 'kds.orders.view', 'catalog.view'],
};

function call(
  app: INestApplication,
  method: string,
  path: string,
  token: string,
  body?: unknown
): Promise<{ status: number; body: any }> {
  const addr = app.getHttpServer().address();
  const port = typeof addr === 'object' && addr ? addr.port : 3000;
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          authorization: `Bearer ${token}`,
          ...(payload
            ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          let parsed: any = data;
          try {
            parsed = data ? JSON.parse(data) : undefined;
          } catch {
            /* raw */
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

describe('Fail-closed route permissions by role (e2e)', () => {
  let app: INestApplication;
  let tokens: Record<string, string>;
  const services = {
    audit: { findByTenant: jest.fn().mockResolvedValue({ items: [], total: 0 }) },
    legal: {
      findByTenant: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({ id: 'le-1' }),
    },
    orders: { create: jest.fn().mockResolvedValue({ id: 'o-1' }) },
    kds: { getBoard: jest.fn().mockResolvedValue({ tickets: [] }) },
    tenant: {
      findById: jest.fn(async (id: string) => ({ id, name: 'Demo', branding: {} })),
      update: jest.fn().mockResolvedValue({ id: TENANT }),
    },
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [
        AuditController,
        LegalEntityController,
        OrderController,
        KdsController,
        TenantController,
      ],
      providers: [
        Reflector,
        { provide: SessionCookieService, useValue: new SessionCookieService(new ConfigService()) },
        { provide: JwtService, useValue: new JwtService({ secret: 'test-secret-do-not-use' }) },
        AuthTokenService,
        MetricsService,
        {
          provide: RbacService,
          useValue: {
            // The employee id IS the role key in this fixture.
            canAccess: jest.fn(async (tenantId: string, employeeId: string, key: string) => {
              if (tenantId !== TENANT) return false;
              const grants = ROLE_GRANTS[employeeId];
              return grants === '*' || (grants ?? []).includes(key);
            }),
          },
        },
        { provide: AuditService, useValue: services.audit },
        { provide: LegalEntityService, useValue: services.legal },
        { provide: OrderService, useValue: services.orders },
        { provide: KdsService, useValue: services.kds },
        { provide: TenantService, useValue: services.tenant },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: TenancyGuard },
        { provide: APP_GUARD, useClass: PermissionGuard },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
    await app.listen(0);

    const auth = moduleRef.get(AuthTokenService);
    tokens = Object.fromEntries(
      Object.keys(ROLE_GRANTS).map((role) => [role, auth.issueAccessToken(role, TENANT).token])
    );
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => jest.clearAllMocks());

  describe('routes that used to be open to every employee', () => {
    it.each([
      ['GET', '/audit/logs'],
      ['GET', '/audit/logs/export?fromDate=2026-01-01&toDate=2026-02-01'],
      ['GET', '/legal-entities'],
      ['POST', '/legal-entities'],
    ])('waiter gets 403 on %s %s and the service is never reached', async (method, path) => {
      const res = await call(app, method, path, tokens.waiter, method === 'POST' ? {} : undefined);
      expect(res.status).toBe(403);
      expect(String(res.body?.message)).toMatch(
        /Missing required permission: (audit\.view|settings\.manage)/
      );
      expect(services.audit.findByTenant).not.toHaveBeenCalled();
      expect(services.legal.findByTenant).not.toHaveBeenCalled();
      expect(services.legal.create).not.toHaveBeenCalled();
    });

    it('owner gets 200 on GET /audit/logs', async () => {
      const res = await call(app, 'GET', '/audit/logs', tokens.owner);
      expect(res.status).toBe(200);
      expect(services.audit.findByTenant).toHaveBeenCalledWith(TENANT, expect.any(Object));
    });

    it('owner gets 200 on GET /legal-entities', async () => {
      const res = await call(app, 'GET', '/legal-entities', tokens.owner);
      expect(res.status).toBe(200);
      expect(services.legal.findByTenant).toHaveBeenCalled();
    });

    it('a kitchen login is refused the audit log too', async () => {
      const res = await call(app, 'GET', '/audit/logs', tokens.kitchen);
      expect(res.status).toBe(403);
    });
  });

  describe('own tenant header (admin-web sidebar)', () => {
    it('a waiter reads its own tenant (200) but cannot update it (403)', async () => {
      const read = await call(app, 'GET', `/tenants/${TENANT}`, tokens.waiter);
      expect(read.status).toBe(200);
      expect(read.body).toMatchObject({ id: TENANT, name: 'Demo' });

      const write = await call(app, 'PUT', `/tenants/${TENANT}`, tokens.waiter, { name: 'x' });
      expect(write.status).toBe(403);
      expect(String(write.body?.message)).toMatch(/settings\.manage/);
      expect(services.tenant.update).not.toHaveBeenCalled();
    });

    it("a waiter cannot read another tenant's header (403)", async () => {
      const res = await call(
        app,
        'GET',
        '/tenants/99999999-9999-4999-8999-999999999999',
        tokens.waiter
      );
      expect(res.status).toBe(403);
      expect(services.tenant.findById).not.toHaveBeenCalled();
    });
  });

  describe('everyday flows keep working', () => {
    it('waiter creates an order (201)', async () => {
      const res = await call(app, 'POST', '/orders', tokens.waiter, {
        locationId: '22222222-2222-4222-8222-222222222222',
        type: 'dine_in',
      });
      expect(res.status).toBe(201);
      expect(services.orders.create).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: TENANT })
      );
    });

    it('kitchen screen reads the KDS board (200)', async () => {
      const res = await call(
        app,
        'GET',
        '/kds/board?locationId=22222222-2222-4222-8222-222222222222',
        tokens.kitchen
      );
      expect(res.status).toBe(200);
      expect(services.kds.getBoard).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: TENANT })
      );
    });

    it('waiter is refused the KDS board, which it never used (403)', async () => {
      const res = await call(app, 'GET', '/kds/board', tokens.waiter);
      expect(res.status).toBe(403);
      expect(services.kds.getBoard).not.toHaveBeenCalled();
    });
  });
});
