/**
 * Shifts — e2e (integration) proof that the self-service clock-out ownership
 * check is reachable and enforced through the REAL HTTP layer, not just at
 * the service layer.
 *
 * The gap this closes (docs/superpowers/plans/2026-09-14-c2-shifts.md, Task
 * 2 Step 1's logged "Partial gap"): `ShiftService.clockOut` was already
 * proven correct in isolation against a real Postgres database
 * (`test/postgres/tenant-isolation.postgres.spec.ts`, "does not let one
 * employee close a colleague shift through the self-service route") — but
 * that spec calls `shifts.clockOut(id, { requestingEmployeeId: a.employeeId
 * }, a.tenantId)` directly, supplying `requestingEmployeeId` by hand. It
 * proves the predicate is correct GIVEN a correct `requestingEmployeeId`; it
 * says nothing about whether `ShiftController` ever actually produces one
 * from a real HTTP request (task-observer observation `0014`: a test that
 * supplies the very input whose wiring is in question is coverage of the
 * layer below the defect, not of the defect's own layer).
 *
 * This spec instead drives the real `ShiftController` + real `JwtAuthGuard`
 * + real `PermissionGuard`, with genuine bearer tokens issued for two
 * distinct employees, to prove:
 *   - employee A clocks in for themselves (real HTTP route);
 *   - employee B (same tenant, `work_shifts.clock` but NOT
 *     `work_shifts.manage`), authenticated as themselves, cannot close A's
 *     shift through `POST /shifts/:id/clock-out` — 403, Serbian message, and
 *     A's shift is still open afterward;
 *   - a manager (`work_shifts.manage`) CAN close someone else's shift
 *     through `POST /shifts/:id/force-close`.
 *
 * RbacService is mocked (not the real DB-backed implementation) — this spec
 * is about whether the CONTROLLER wires `request.employeeId` into
 * `requestingEmployeeId` correctly, not about RbacService's own permission
 * resolution, which has its own coverage elsewhere. `shifts`/`locations`/
 * `employees` are backed by an in-memory Drizzle-like store (see
 * `kds.e2e-spec.ts` / `order.e2e-spec.ts` for the same pattern in this repo
 * — no shared helper exists, duplicated per spec is the house convention).
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as http from 'http';
import * as schema from '../../database/schema';
import { ShiftController } from './shift.controller';
import { ShiftService } from './shift.service';
import { RosterService } from './shift-roster.service';
import { ShiftReportingService } from './shift-reporting.service';
import { NotificationsService } from '../notifications/notifications.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RbacService } from '../../modules/auth/rbac.service';
import { AuthTokenService } from '../../modules/auth/auth-token.service';
import { MetricsService } from '../../modules/metrics/metrics.service';
import { SessionCookieService } from '../../common/auth/session-cookie.service';

type Row = Record<string, any>;
type HTTPRes = { status: number; body: any };

// ---------------------------------------------------------------------------
// Drizzle SQL predicate parser (eq / and) — trimmed copy of the same
// machinery used by kds.e2e-spec.ts / order.e2e-spec.ts / payment.e2e-spec.ts
// (no shared helper exists in this repo; each e2e spec keeps its own).
// ---------------------------------------------------------------------------
function isColumnChunk(c: any): boolean {
  return (
    !!c &&
    typeof c === 'object' &&
    typeof c.name === 'string' &&
    !!c.table &&
    !('value' in c) &&
    !Array.isArray(c.queryChunks)
  );
}
function isParamChunk(c: any): boolean {
  return !!c && typeof c === 'object' && c.constructor?.name === 'Param';
}
function jsColumnName(col: any): string {
  const table = col?.table;
  if (table && typeof table === 'object') {
    for (const key of Object.keys(table)) {
      if (table[key] === col) return key;
    }
  }
  return col?.name;
}

interface Constraint {
  col: string;
  values: any[];
}

function collectConstraints(cond: any): Constraint[] {
  const out: Constraint[] = [];
  walk(cond);
  return out;

  function walk(node: any): void {
    if (!node || !Array.isArray(node.queryChunks)) return;
    let col: string | null = null;
    const values: any[] = [];
    for (const chunk of node.queryChunks) {
      if (isColumnChunk(chunk)) {
        col = jsColumnName(chunk);
      } else if (isParamChunk(chunk)) {
        values.push(chunk.value);
      } else if (chunk && typeof chunk.getSQL === 'function' && chunk.constructor?.name === 'SQL') {
        walk(chunk);
      }
    }
    if (col !== null) out.push({ col, values });
  }
}

function matchRow(row: Row, c: Constraint): boolean {
  return c.values.length > 0 && c.values[0] === row[c.col];
}

// ---------------------------------------------------------------------------
// In-memory Drizzle-like store — just enough of the surface ShiftService uses:
// insert(...).values(...).returning(), update(...).set(...).where(...).returning(),
// select().from(...).where(...)[.orderBy().limit().offset()], and
// db.query.locations/employees.findFirst(...).
// ---------------------------------------------------------------------------
function createStore() {
  const data = new Map<any, Row[]>();

  const matching = (table: any, cond: any): Row[] => {
    const rows = data.get(table) ?? [];
    if (cond === undefined) return rows.slice();
    const cs = collectConstraints(cond);
    return rows.filter((r) => cs.every((c) => matchRow(r, c)));
  };

  const thenable = (rows: Row[]): any => {
    const p = Promise.resolve(rows);
    return {
      then: p.then.bind(p),
      catch: p.catch.bind(p),
      finally: p.finally.bind(p),
      returning: () => Promise.resolve(rows),
    };
  };

  const applySet = (row: Row, fields: Record<string, any>): void => {
    for (const [k, v] of Object.entries(fields)) row[k] = v;
  };

  const selectResult = (rows: Row[]): any => {
    const opts: { limit?: number; offset?: number } = {};
    const resolve = () => {
      let res = rows.slice();
      const off = opts.offset ?? 0;
      if (off) res = res.slice(off);
      if (opts.limit !== undefined) res = res.slice(0, opts.limit);
      return res;
    };
    const p = Promise.resolve().then(resolve);
    const q: any = { then: p.then.bind(p), catch: p.catch.bind(p), finally: p.finally.bind(p) };
    q.limit = (n: number) => {
      opts.limit = n;
      return q;
    };
    q.offset = (n: number) => {
      opts.offset = n;
      return q;
    };
    q.orderBy = () => q;
    return q;
  };

  const store: any = {
    _seed: (table: any, rows: Row[]) => data.set(table, rows.slice()),
    _table: (table: any) => data.get(table) ?? [],

    insert: (table: any) => ({
      values: (payload: any) => {
        const rows = Array.isArray(payload) ? payload : [payload];
        const list = data.get(table) ?? [];
        for (const r of rows) list.push({ ...r });
        data.set(table, list);
        return thenable(rows);
      },
    }),

    update: (table: any) => ({
      set: (fields: Record<string, any>) => ({
        where: (cond: any) => {
          const list = data.get(table) ?? [];
          const matched = list.filter((r) => collectConstraints(cond).every((c) => matchRow(r, c)));
          for (const r of matched) applySet(r, fields);
          return thenable(matched);
        },
      }),
    }),

    select: () => ({
      from: (table: any) => ({
        where: (cond: any) => selectResult(matching(table, cond)),
      }),
    }),

    query: {
      locations: { findFirst: jest.fn() },
      employees: { findFirst: jest.fn() },
    },
  };

  return store;
}

// ---------------------------------------------------------------------------
// HTTP helper (no supertest dependency — same convention as the repo's other
// e2e specs).
// ---------------------------------------------------------------------------
function httpCall(
  app: INestApplication,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<HTTPRes> {
  const server = app.getHttpServer();
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 3000;
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          'content-type': 'application/json',
          ...(payload !== undefined ? { 'content-length': Buffer.byteLength(payload) } : {}),
          ...headers,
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
            /* raw text */
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Fixture identifiers (valid v4 UUIDs — ClockInDto validates with @IsUUID()).
// ---------------------------------------------------------------------------
const TENANT = 'a1111111-1111-4111-8111-111111111111';
const LOCATION = 'a2222222-2222-4222-8222-222222222222';
const EMPLOYEE_A = 'a3333333-3333-4333-8333-333333333333'; // owns the shift
const EMPLOYEE_B = 'a4444444-4444-4444-8444-444444444444'; // colleague, self-service only
const EMPLOYEE_MANAGER = 'a5555555-5555-4555-8555-555555555555'; // work_shifts.manage

describe('Shifts — e2e (real ShiftController + real JwtAuthGuard/PermissionGuard)', () => {
  let app: INestApplication;
  let store: any;
  let authTokenService: AuthTokenService;
  let canAccessMock: jest.Mock;

  async function buildApp(): Promise<INestApplication> {
    store = createStore();
    store.query.locations.findFirst.mockResolvedValue({ id: LOCATION, tenantId: TENANT });
    store.query.employees.findFirst.mockResolvedValue({ id: EMPLOYEE_A, tenantId: TENANT });

    canAccessMock = jest.fn(async (_tenantId: string, employeeId: string, permission: string) => {
      if (permission === 'work_shifts.clock') {
        return (
          employeeId === EMPLOYEE_A || employeeId === EMPLOYEE_B || employeeId === EMPLOYEE_MANAGER
        );
      }
      if (permission === 'work_shifts.manage') {
        return employeeId === EMPLOYEE_MANAGER;
      }
      return false;
    });

    const moduleRef = await Test.createTestingModule({
      controllers: [ShiftController],
      providers: [
        { provide: 'DRIZZLE_DB', useValue: store },
        ShiftService,
        RosterService,
        ShiftReportingService,
        { provide: NotificationsService, useValue: { raiseEvent: jest.fn() } },
        // Guard chain wiring — SessionCookieService/JwtService/AuthTokenService/
        // MetricsService built by hand, same as rbac-enforcement.e2e-spec.ts,
        // because JwtAuthGuard/CentralAuthGuard need this provider list and
        // this harness does not import AppModule.
        { provide: SessionCookieService, useValue: new SessionCookieService(new ConfigService()) },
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

    const built = moduleRef.createNestApplication();
    built.setGlobalPrefix('api/v1');
    built.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      })
    );
    await built.init();
    await built.listen(0);

    authTokenService = moduleRef.get(AuthTokenService);
    return built;
  }

  function tokenFor(employeeId: string): string {
    return authTokenService.issueAccessToken(employeeId, TENANT).token;
  }

  function authHeaders(employeeId: string): Record<string, string> {
    return { authorization: `Bearer ${tokenFor(employeeId)}` };
  }

  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('employee A clocks in for themselves through the real HTTP route', async () => {
    const res = await httpCall(
      app,
      'POST',
      '/api/v1/shifts/clock-in',
      { locationId: LOCATION },
      authHeaders(EMPLOYEE_A)
    );
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ employeeId: EMPLOYEE_A, status: 'open', tenantId: TENANT });
    expect(res.body.id).toBeDefined();
  });

  it('a colleague (same tenant, no work_shifts.manage) cannot close another employee shift via the self-service route — 403, and the shift stays open', async () => {
    // Non-vacuity: capture A's actual open shift id via the real endpoint
    // rather than assuming yesterday's insert order — this is the id B will
    // attempt to close.
    const current = await httpCall(
      app,
      'GET',
      '/api/v1/shifts/current',
      undefined,
      authHeaders(EMPLOYEE_A)
    );
    expect(current.status).toBe(200);
    const shiftId = current.body.id;
    expect(shiftId).toBeDefined();

    const res = await httpCall(
      app,
      'POST',
      `/api/v1/shifts/${shiftId}/clock-out`,
      {},
      authHeaders(EMPLOYEE_B)
    );
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Ne možete zatvoriti tuđu smenu');

    // A's shift must still be open — the failed attempt must not have
    // mutated it in any way.
    const stillOpen = store._table(schema.shifts).find((s: Row) => s.id === shiftId);
    expect(stillOpen.status).toBe('open');
    expect(stillOpen.clockOutAt).toBeUndefined();

    const stillCurrent = await httpCall(
      app,
      'GET',
      '/api/v1/shifts/current',
      undefined,
      authHeaders(EMPLOYEE_A)
    );
    expect(stillCurrent.status).toBe(200);
    expect(stillCurrent.body.id).toBe(shiftId);
  });

  it('a manager (work_shifts.manage) CAN close someone else shift through the force-close route', async () => {
    const current = await httpCall(
      app,
      'GET',
      '/api/v1/shifts/current',
      undefined,
      authHeaders(EMPLOYEE_A)
    );
    expect(current.status).toBe(200);
    const shiftId = current.body.id;

    const res = await httpCall(
      app,
      'POST',
      `/api/v1/shifts/${shiftId}/force-close`,
      {},
      authHeaders(EMPLOYEE_MANAGER)
    );
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: shiftId,
      status: 'closed',
      closedByEmployeeId: EMPLOYEE_MANAGER,
    });

    const closed = store._table(schema.shifts).find((s: Row) => s.id === shiftId);
    expect(closed.status).toBe('closed');
    expect(closed.clockOutAt).toBeDefined();
  });
});
