/**
 * `/central/locations` + `/central/audit` — e2e (integration) spec.
 *
 * Exercises the REAL controllers, the REAL CentralAuthGuard and the REAL global
 * ValidationPipe (transform + whitelist + implicit conversion, matching main.ts)
 * through an HTTP server. `DRIZZLE_DB` is a recording stub rather than PostgreSQL —
 * same approach the other central-admin specs take — so the assertions here are
 * about routing, authentication and the `?page=&pageSize=` contract actually
 * reaching the service, not about SQL semantics (that is unit-tested).
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'http';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { CentralAuthService } from '../central-auth/central-auth.service';
import { MetricsService } from '../metrics/metrics.service';
import { CentralLocationController } from './central-location.controller';
import { CentralLocationService } from './central-location.service';
import { CentralAuditController } from './central-audit.controller';
import { CentralAuditService } from './central-audit.service';
// JwtAuthGuard/CentralAuthGuard gained this dependency in the httpOnly-cookie
// auth migration; this module builds its provider list by hand.
import { ConfigService } from '@nestjs/config';
import { SessionCookieService } from '../../common/auth/session-cookie.service';

const VALID_TOKEN = 'valid-central-token';
const CENTRAL_ADMIN_ID = '11111111-1111-4111-8111-111111111111';

type HTTPRes = { status: number; body: any };

function request(app: INestApplication, path: string, token?: string): Promise<HTTPRes> {
  const server = app.getHttpServer() as http.Server;
  const address = server.address() as any;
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
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          let body: any = undefined;
          try {
            body = raw ? JSON.parse(raw) : undefined;
          } catch {
            body = raw;
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

/**
 * Minimal chainable drizzle stub. Records the awaited statements in order and
 * replays whatever `results` were queued, so a test can assert the shape the
 * controller returned end to end.
 */
function makeDb(results: any[][]) {
  const queue = [...results];
  const db: any = {
    statements: 0,
    select: () => {
      db.statements += 1;
      const result = queue.shift() ?? [];
      const obj: any = {
        from: () => obj,
        where: () => obj,
        leftJoin: () => obj,
        orderBy: () => obj,
        limit: () => obj,
        offset: () => obj,
        then: (resolve: (v: any) => any, reject?: (e: any) => any) =>
          Promise.resolve(result).then(resolve, reject),
      };
      return obj;
    },
  };
  return db;
}

async function bootstrap(db: any): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    controllers: [CentralLocationController, CentralAuditController],
    providers: [
      {
        provide: SessionCookieService,
        useValue: new SessionCookieService(new ConfigService()),
      },
      CentralLocationService,
      CentralAuditService,
      CentralAuthGuard,
      { provide: 'DRIZZLE_DB', useValue: db },
      {
        provide: CentralAuthService,
        useValue: {
          verifyToken: (token: string) =>
            token === VALID_TOKEN ? { centralAdminId: CENTRAL_ADMIN_ID } : null,
        },
      },
      { provide: MetricsService, useValue: { recordAuthFailure: jest.fn() } },
    ],
  }).compile();

  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    })
  );
  await app.init();
  await app.listen(0);
  return app;
}

describe('/central/locations + /central/audit (e2e)', () => {
  let app: INestApplication;

  afterEach(async () => {
    if (app) await app.close();
  });

  describe('CentralAuthGuard', () => {
    it('rejects an unauthenticated GET /central/locations with 401', async () => {
      app = await bootstrap(makeDb([]));
      const res = await request(app, '/central/locations');
      expect(res.status).toBe(401);
    });

    it('rejects an unauthenticated GET /central/audit with 401', async () => {
      app = await bootstrap(makeDb([]));
      const res = await request(app, '/central/audit');
      expect(res.status).toBe(401);
    });

    it('rejects a bogus bearer token with 401 and never touches the database', async () => {
      const db = makeDb([]);
      app = await bootstrap(db);
      const res = await request(app, '/central/audit', 'not-a-real-token');
      expect(res.status).toBe(401);
      expect(db.statements).toBe(0);
    });
  });

  describe('GET /central/locations', () => {
    it('returns real rows from the locations table in a paginated envelope', async () => {
      app = await bootstrap(
        makeDb([
          [
            {
              location: {
                id: 'loc-1',
                tenantId: 'tenant-1',
                name: 'Centar',
                code: 'CEN',
                timezone: 'Europe/Belgrade',
                address: { city: 'Beograd', country: 'RS' },
                isActive: true,
                createdAt: new Date('2025-11-05T10:00:00Z'),
                updatedAt: new Date('2025-11-05T10:00:00Z'),
              },
              tenantName: 'Tenant One',
            },
          ],
          [{ value: 1 }],
          [], // gateway lookup
        ])
      );

      const res = await request(app, '/central/locations', VALID_TOKEN);

      expect(res.status).toBe(200);
      expect(res.body.total).toBe(1);
      expect(res.body.data[0]).toMatchObject({
        id: 'loc-1',
        displayName: 'Centar',
        tenantName: 'Tenant One',
        city: 'Beograd',
        technicalStatus: 'ACTIVE',
      });
    });

    it('carries ?page= & ?pageSize= through the DTO into the envelope', async () => {
      app = await bootstrap(makeDb([[], [{ value: 130 }]]));

      const res = await request(app, '/central/locations?page=3&pageSize=25', VALID_TOKEN);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ page: 3, pageSize: 25, total: 130, totalPages: 6 });
    });

    it('rejects a non-numeric page with 400 rather than issuing LIMIT NaN', async () => {
      const db = makeDb([]);
      app = await bootstrap(db);
      const res = await request(app, '/central/locations?page=abc', VALID_TOKEN);
      expect(res.status).toBe(400);
      expect(db.statements).toBe(0);
    });

    it('rejects a pageSize above the DTO maximum of 200 with 400', async () => {
      app = await bootstrap(makeDb([]));
      const res = await request(app, '/central/locations?pageSize=5000', VALID_TOKEN);
      expect(res.status).toBe(400);
    });
  });

  describe('GET /central/audit', () => {
    it('returns real audit_logs rows in a paginated envelope', async () => {
      app = await bootstrap(
        makeDb([
          [
            {
              entry: {
                id: 'aud-1',
                tenantId: 'tenant-1',
                actorType: 'employee',
                actorId: 'emp-9',
                action: 'order.void',
                resourceType: 'order',
                resourceId: 'ord-7',
                locationId: 'loc-1',
                metadata: { reason: 'Guest cancelled' },
                ipAddress: '10.0.0.12',
                createdAt: new Date('2026-07-02T10:00:00Z'),
              },
              tenantName: 'Bistro Luna',
            },
          ],
          [{ value: 1 }],
        ])
      );

      const res = await request(app, '/central/audit', VALID_TOKEN);

      expect(res.status).toBe(200);
      expect(res.body.total).toBe(1);
      expect(res.body.data[0]).toMatchObject({
        id: 'aud-1',
        action: 'order.void',
        actorType: 'EMPLOYEE',
        actorId: 'emp-9',
        tenantName: 'Bistro Luna',
        entityType: 'order',
        entityId: 'ord-7',
        reason: 'Guest cancelled',
        ip: '10.0.0.12',
      });
    });

    it('carries ?page= & ?pageSize= through the DTO into the envelope', async () => {
      app = await bootstrap(makeDb([[], [{ value: 60 }]]));

      const res = await request(app, '/central/audit?page=2&pageSize=25', VALID_TOKEN);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ page: 2, pageSize: 25, total: 60, totalPages: 3 });
    });

    it('returns an empty page honestly when the trail has no rows', async () => {
      app = await bootstrap(makeDb([[], [{ value: 0 }]]));
      const res = await request(app, '/central/audit', VALID_TOKEN);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
      expect(res.body.total).toBe(0);
    });

    it('rejects a pageSize of 0 with 400', async () => {
      app = await bootstrap(makeDb([]));
      const res = await request(app, '/central/audit?pageSize=0', VALID_TOKEN);
      expect(res.status).toBe(400);
    });
  });
});
