/**
 * `/central/crash-reports` — e2e (integration) spec.
 *
 * Exercises the REAL controller, the REAL CentralAuthGuard and the REAL global
 * ValidationPipe through an HTTP server — same approach as
 * `central-locations-audit.e2e-spec.ts`. `DRIZZLE_DB` is a recording stub
 * rather than PostgreSQL, so these assertions are about routing,
 * authentication and the query-DTO contract reaching the service, not SQL
 * semantics (unit-tested in `central-crash-report.service.spec.ts`).
 *
 * PLAN.md section D lists "the read routes are unreachable without
 * central-admin auth" as a required test — that is this file's primary job.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'http';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { CentralAuthService } from '../central-auth/central-auth.service';
import { MetricsService } from '../metrics/metrics.service';
import { CentralCrashReportController } from './central-crash-report.controller';
import { CentralCrashReportService } from './central-crash-report.service';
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

/** Same minimal chainable drizzle stub as central-locations-audit.e2e-spec.ts. */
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
        orderBy: () => obj,
        limit: () => obj,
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
    controllers: [CentralCrashReportController],
    providers: [
      {
        provide: SessionCookieService,
        useValue: new SessionCookieService(new ConfigService()),
      },
      CentralCrashReportService,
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

const crashRow = {
  id: 'crash-1',
  app: 'pos-web',
  appVersion: '1.6.0',
  fingerprint: 'a1b2c3d4',
  reportCount: 3,
  firstErrorName: 'TypeError',
  firstErrorMessage: 'Order 4821 not found',
  firstStack: null,
  firstComponentStack: null,
  firstRoute: '/orders/:id',
  firstUserAgent: null,
  firstViewport: null,
  firstOnline: null,
  firstOccurredAt: new Date('2026-08-01T09:00:00.000Z'),
  lastErrorName: 'TypeError',
  lastErrorMessage: 'Order 9137 not found',
  lastStack: null,
  lastComponentStack: null,
  lastRoute: '/orders/:id',
  lastUserAgent: null,
  lastViewport: null,
  lastOnline: null,
  lastOccurredAt: new Date('2026-08-24T10:00:00.000Z'),
  firstSeenAt: new Date('2026-08-01T09:00:01.000Z'),
  lastSeenAt: new Date('2026-08-24T10:00:01.000Z'),
  firstReportedAt: new Date('2026-08-01T09:00:05.000Z'),
  lastReportedAt: new Date('2026-08-24T10:00:05.000Z'),
  createdAt: new Date('2026-08-01T09:00:05.000Z'),
};

describe('/central/crash-reports (e2e)', () => {
  let app: INestApplication;

  afterEach(async () => {
    if (app) await app.close();
  });

  describe('CentralAuthGuard', () => {
    it('rejects an unauthenticated GET /central/crash-reports with 401 and never touches the database', async () => {
      const db = makeDb([]);
      app = await bootstrap(db);
      const res = await request(app, '/central/crash-reports');
      expect(res.status).toBe(401);
      expect(db.statements).toBe(0);
    });

    it('rejects an unauthenticated GET /central/crash-reports/:id with 401', async () => {
      const db = makeDb([]);
      app = await bootstrap(db);
      const res = await request(app, '/central/crash-reports/crash-1');
      expect(res.status).toBe(401);
      expect(db.statements).toBe(0);
    });

    it('rejects a bogus bearer token with 401 and never touches the database', async () => {
      const db = makeDb([]);
      app = await bootstrap(db);
      const res = await request(app, '/central/crash-reports', 'not-a-real-token');
      expect(res.status).toBe(401);
      expect(db.statements).toBe(0);
    });
  });

  describe('GET /central/crash-reports', () => {
    it('returns a real row in the { items, pagination } envelope for an authenticated caller', async () => {
      app = await bootstrap(makeDb([[crashRow]]));

      const res = await request(app, '/central/crash-reports', VALID_TOKEN);

      expect(res.status).toBe(200);
      expect(Object.keys(res.body).sort()).toEqual(['items', 'pagination']);
      expect(res.body.items[0]).toMatchObject({
        id: 'crash-1',
        app: 'pos-web',
        appVersion: '1.6.0',
        message: 'Order 9137 not found',
        reportCount: 3,
      });
    });

    it('rejects an unknown app value with 400', async () => {
      const db = makeDb([]);
      app = await bootstrap(db);
      const res = await request(app, '/central/crash-reports?app=not-a-real-app', VALID_TOKEN);
      expect(res.status).toBe(400);
      expect(db.statements).toBe(0);
    });

    it('rejects a malformed from/to date with 400', async () => {
      const db = makeDb([]);
      app = await bootstrap(db);
      const res = await request(app, '/central/crash-reports?from=not-a-date', VALID_TOKEN);
      expect(res.status).toBe(400);
      expect(db.statements).toBe(0);
    });

    it('rejects a limit above the DTO maximum of 100 with 400', async () => {
      const db = makeDb([]);
      app = await bootstrap(db);
      const res = await request(app, '/central/crash-reports?limit=500', VALID_TOKEN);
      expect(res.status).toBe(400);
      expect(db.statements).toBe(0);
    });

    it('accepts ?app=&from=&to=&limit= filters and reaches the service', async () => {
      app = await bootstrap(makeDb([[crashRow]]));
      const res = await request(
        app,
        '/central/crash-reports?app=pos-web&from=2026-08-01T00:00:00.000Z&to=2026-08-31T00:00:00.000Z&limit=10',
        VALID_TOKEN
      );
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(1);
    });
  });

  describe('GET /central/crash-reports/:id', () => {
    it('returns the full detail with both samples for an authenticated caller', async () => {
      app = await bootstrap(makeDb([[crashRow]]));

      const res = await request(app, '/central/crash-reports/crash-1', VALID_TOKEN);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: 'crash-1',
        fingerprint: 'a1b2c3d4',
        firstReceived: { errorMessage: 'Order 4821 not found', route: '/orders/:id' },
        lastReceived: { errorMessage: 'Order 9137 not found', route: '/orders/:id' },
      });
    });

    it('returns 404 for an id that does not exist', async () => {
      app = await bootstrap(makeDb([[]]));
      const res = await request(app, '/central/crash-reports/does-not-exist', VALID_TOKEN);
      expect(res.status).toBe(404);
    });
  });
});
