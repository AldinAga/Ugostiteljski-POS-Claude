/**
 * Telemetry (crash ingest) — e2e (integration) spec.
 *
 * Same convention as device.e2e-spec.ts: exercises the real TelemetryModule
 * (controller, DTO validation via a real ValidationPipe matching main.ts,
 * guards, service) through a real NestJS HTTP server, with an in-memory
 * store standing in for Drizzle (DRIZZLE_DB/DATABASE_CONNECTION) so no real
 * PostgreSQL is required — this repo's established e2e pattern (see
 * test/setup-e2e.ts: "Baza je in-memory (override), pa DATABASE_URL je samo
 * formalni placeholder").
 *
 * The in-memory store's `onConflictDoUpdate` evaluator is intentionally
 * NARROW: it recognizes exactly the four SQL shapes CrashReportService emits
 * (`col + 1`, `LEAST(col, excluded.x)`, `GREATEST(col, excluded.x)`,
 * `CASE WHEN excluded.last_reported_at > col THEN excluded.y ELSE col END`)
 * rather than being a general SQL interpreter — good enough to prove the
 * SERVICE's upsert semantics are correct, while the actual atomicity
 * guarantee (that Postgres executes the whole `ON CONFLICT DO UPDATE` as one
 * statement) is a property of Postgres, not of this file, and is exercised
 * for real by CI's `migrations`/`test:e2e` jobs against a live database
 * (see .github/workflows/ci.yml) — see this task's report for what was and
 * was not run locally (no Postgres available in this sandbox).
 */
process.env.CRASH_REPORTING_ENABLED = 'true';

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import * as http from 'http';
import * as crypto from 'node:crypto';
import { DATABASE_CONNECTION, DatabaseModule, DRIZZLE_DB } from '../../database/database.module';
import { parseConfig } from '../../config';
import { TelemetryModule } from './telemetry.module';
import { CrashReportService } from './crash-report.service';
import { CrashReportDto } from './crash-report.dto';

type Row = Record<string, any>;
type HTTPRes = { status: number; body: any };

// ---------------------------------------------------------------------------
// Minimal Drizzle-query-builder stand-in, purpose-built for crash_reports'
// upsert (see the file header for the scope/limits of this approach — same
// "fake DB, real service code" convention as device.e2e-spec.ts /
// notifications.test-store.ts elsewhere in this repo).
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
function isStringChunk(c: any): boolean {
  return !!c && typeof c === 'object' && Array.isArray(c.value);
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

/** Evaluates one `set[key]` SQL expression against the row already stored
 * (`current`) and the row from this insert attempt (`excluded` — Postgres's
 * name for it in an ON CONFLICT clause, and also this mock's name for it). */
function evalCrashSetExpr(key: string, expr: any, current: Row, excluded: Row): any {
  const text = (expr.queryChunks as any[])
    .filter(isStringChunk)
    .map((c: any) => c.value.join(''))
    .join(' ');
  const colNames = (expr.queryChunks as any[]).filter(isColumnChunk).map(jsColumnName);

  if (/\+\s*1/.test(text)) {
    return Number(current[colNames[0]] ?? 0) + 1;
  }
  if (/LEAST\s*\(/i.test(text)) {
    const a = current[colNames[0]];
    const b = excluded[key];
    return a < b ? a : b;
  }
  if (/GREATEST\s*\(/i.test(text)) {
    const a = current[colNames[0]];
    const b = excluded[key];
    return a > b ? a : b;
  }
  if (/CASE WHEN excluded\.last_reported_at >/i.test(text)) {
    return excluded.lastReportedAt > current.lastReportedAt ? excluded[key] : current[key];
  }
  throw new Error(`fake crash_reports store: unrecognized SQL expression for "${key}": ${text}`);
}

function createCrashReportsStore() {
  const rows: Row[] = [];

  return {
    _rows: () => rows,
    insert: (_table: any) => {
      let pendingRow: Row;
      const api: any = {
        values: (payload: any) => {
          pendingRow = { id: crypto.randomUUID(), reportCount: 1, ...payload };
          return api;
        },
        onConflictDoUpdate: (opts: { target: any[]; set: Record<string, any> }) => {
          api.__conflict = opts;
          return api;
        },
        returning: async (projection?: Record<string, any>) => {
          const targetCols = api.__conflict?.target?.map(jsColumnName) ?? [];
          const existing = targetCols.length
            ? rows.find((r) => targetCols.every((c: string) => r[c] === pendingRow[c]))
            : undefined;

          let resultRow: Row;
          if (existing) {
            // Postgres evaluates every SET expression in a DO UPDATE clause
            // against the SAME "before" row snapshot — they are not applied
            // sequentially with each one seeing the previous one's result.
            // Snapshot `existing` before mutating it, or `lastReportedAt`'s
            // GREATEST (evaluated first, since it's listed first in the
            // `set` object) would already be advanced by the time
            // `lastErrorMessage`'s CASE WHEN reads it a few keys later,
            // breaking the very guard R4 point 4 requires.
            const before = { ...existing };
            const next: Row = {};
            for (const [key, expr] of Object.entries(api.__conflict.set)) {
              next[key] = evalCrashSetExpr(key, expr, before, pendingRow);
            }
            Object.assign(existing, next);
            resultRow = existing;
          } else {
            rows.push(pendingRow);
            resultRow = pendingRow;
          }

          if (!projection) return [resultRow];
          const out: Row = {};
          for (const [alias, col] of Object.entries(projection))
            out[alias] = resultRow[jsColumnName(col)];
          return [out];
        },
      };
      return api;
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP helper (no supertest dependency — mirrors device.e2e-spec.ts)
// ---------------------------------------------------------------------------
function httpCall(
  app: INestApplication,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {}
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
          ...extraHeaders,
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
            /* leave as raw text */
          }
          resolve({ status: res.statusCode ?? 0, body: parsed, headers: res.headers } as any);
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/** A browser's real CORS preflight for `fetch(url, { credentials: 'omit' })`
 * from a cross-origin page — the exact request docs/crash-reporting.md's
 * client transport triggers. */
function httpPreflight(app: INestApplication, path: string, origin: string): Promise<HTTPRes> {
  const server = app.getHttpServer();
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 3000;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'OPTIONS',
        path,
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type',
        },
      },
      (res) => {
        res.on('data', () => undefined);
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: undefined, headers: res.headers } as any)
        );
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    app: 'pos-web',
    appVersion: '0.1.0',
    occurredAt: new Date().toISOString(),
    error: { name: 'TypeError', message: 'x is not a function' },
    context: { route: '/orders/:id' },
    fingerprint: 'a1b2c3d4',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Spec
// ---------------------------------------------------------------------------
describe('Telemetry crash ingest — e2e (real app + in-memory store)', () => {
  let app: INestApplication;
  let store: ReturnType<typeof createCrashReportsStore>;

  const BASE = '/api/v1/telemetry';

  beforeAll(async () => {
    store = createCrashReportsStore();

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, validate: (env) => parseConfig(env as any) }),
        DatabaseModule,
        TelemetryModule,
      ],
    })
      .overrideProvider(DRIZZLE_DB)
      .useValue(store)
      .overrideProvider(DATABASE_CONNECTION)
      .useValue(store)
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    // Mirrors main.ts's app.enableCors() call exactly (including the
    // exposedHeaders addition for this route — see main.ts's comment) so
    // this spec can prove the crash route's preflight/CORS behaviour for
    // real, not just assert the option was passed somewhere.
    app.enableCors({
      origin: ['http://localhost:5173'],
      credentials: true,
      exposedHeaders: ['Retry-After'],
    });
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
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    // Each `it` gets a clean table — dedupe/upsert tests below need this.
    store._rows().length = 0;
  });

  it('accepts a well-formed report and returns 202', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/crash`, validPayload());
    expect(res.status).toBe(202);
    expect(store._rows()).toHaveLength(1);
  });

  it('rejects an unknown app with 400', async () => {
    const res = await httpCall(
      app,
      'POST',
      `${BASE}/crash`,
      validPayload({ app: 'not-a-real-app' })
    );
    expect(res.status).toBe(400);
    expect(store._rows()).toHaveLength(0);
  });

  it('rejects a bad schemaVersion with 400', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/crash`, validPayload({ schemaVersion: 2 }));
    expect(res.status).toBe(400);
  });

  it('rejects an unknown nested property with 400', async () => {
    const payload = validPayload();
    (payload.context as any).tenantId = 'sneaky';
    const res = await httpCall(app, 'POST', `${BASE}/crash`, payload);
    expect(res.status).toBe(400);
    expect(store._rows()).toHaveLength(0);
  });

  it('a second report on the same dedupe key increments report_count and does not insert a second row', async () => {
    const payload = validPayload();
    const first = await httpCall(app, 'POST', `${BASE}/crash`, payload);
    const second = await httpCall(app, 'POST', `${BASE}/crash`, payload);

    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect(store._rows()).toHaveLength(1);
    expect(store._rows()[0].reportCount).toBe(2);
  });

  it('a JWT planted in error.message is absent from the stored row', async () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    const payload = validPayload({
      error: { name: 'Error', message: `token was ${jwt}` },
    });
    const res = await httpCall(app, 'POST', `${BASE}/crash`, payload);
    expect(res.status).toBe(202);
    const row = store._rows()[0];
    expect(row.firstErrorMessage).not.toContain(jwt);
    expect(row.lastErrorMessage).not.toContain(jwt);
  });

  it('passes a CORS preflight for credentials: "omit" cross-origin and exposes Retry-After', async () => {
    const res = await httpPreflight(app, `${BASE}/crash`, 'http://localhost:5173');
    expect(res.status).toBeLessThan(300);
    expect((res as any).headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect((res as any).headers['access-control-allow-methods']).toEqual(
      expect.stringContaining('POST')
    );
    expect((res as any).headers['access-control-expose-headers']).toEqual(
      expect.stringContaining('Retry-After')
    );
  });

  it('exposes Retry-After on the real (non-preflight) cross-origin response too', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/crash`, validPayload(), {
      Origin: 'http://localhost:5173',
    });
    expect(res.status).toBe(202);
    expect((res as any).headers['access-control-expose-headers']).toEqual(
      expect.stringContaining('Retry-After')
    );
  });

  it('a raw route with a query string and a UUID is stored templated', async () => {
    const payload = validPayload({
      context: {
        route: '/tenants/9f1c1e2a-1111-4111-8111-abcdef012345/orders/4821?table=12&waiter=Ana',
      },
    });
    const res = await httpCall(app, 'POST', `${BASE}/crash`, payload);
    expect(res.status).toBe(202);
    const row = store._rows()[0];
    expect(row.firstRoute).toBe('/tenants/:id/orders/:id');
    expect(row.lastRoute).toBe('/tenants/:id/orders/:id');
  });
});

// ---------------------------------------------------------------------------
// Concurrent-upsert race: two "reports" applied out of call order (the
// second call carries the OLDER receipt time) must not let the older one's
// sample win — PLAN.md R4 point 4. Exercised directly against
// CrashReportService (bypassing HTTP) so `receivedAt` can be controlled
// precisely; see crash-report.service.ts's `upsert()` doc comment for why
// that parameter exists.
// ---------------------------------------------------------------------------
describe('CrashReportService — concurrent upsert (out-of-order receipt)', () => {
  function dto(message: string): CrashReportDto {
    return Object.assign(new CrashReportDto(), {
      schemaVersion: 1,
      app: 'pos-web',
      appVersion: '0.1.0',
      occurredAt: new Date().toISOString(),
      error: { name: 'TypeError', message },
      context: { route: '/orders/:id' },
      fingerprint: 'deadbeef',
    });
  }

  it('does not let an older report overwrite a newer report already stored, even though it is applied second', async () => {
    const store = createCrashReportsStore();
    const service = new CrashReportService(store as any);

    const t0 = new Date('2026-01-01T00:00:00.000Z');
    const t1 = new Date('2026-01-01T00:05:00.000Z'); // newer

    // Newer report lands FIRST (e.g. it started later on the wire but its
    // request reached the DB before an earlier, slower one).
    await service.upsert(dto('newer message'), t1);
    // Older report's DB write lands SECOND.
    await service.upsert(dto('older message'), t0);

    const row = store._rows()[0];
    expect(row.reportCount).toBe(2); // counter still advances unconditionally
    expect(row.lastErrorMessage).toBe('newer message'); // sample from the OLDER call must not win
    expect(new Date(row.lastReportedAt).getTime()).toBe(t1.getTime());
  });

  it('accepts the newer sample when it genuinely arrives second', async () => {
    const store = createCrashReportsStore();
    const service = new CrashReportService(store as any);

    const t0 = new Date('2026-01-01T00:00:00.000Z');
    const t1 = new Date('2026-01-01T00:05:00.000Z');

    await service.upsert(dto('older message'), t0);
    await service.upsert(dto('newer message'), t1);

    const row = store._rows()[0];
    expect(row.reportCount).toBe(2);
    expect(row.lastErrorMessage).toBe('newer message');
  });

  it('widens first_seen_at/last_seen_at unconditionally regardless of receipt order', async () => {
    const store = createCrashReportsStore();
    const service = new CrashReportService(store as any);

    const early = new Date('2026-01-01T00:00:00.000Z');
    const late = new Date('2026-01-02T00:00:00.000Z');

    const d1 = dto('a');
    (d1 as any).occurredAt = late.toISOString();
    await service.upsert(d1, new Date('2026-01-01T01:00:00.000Z'));

    const d2 = dto('b');
    (d2 as any).occurredAt = early.toISOString();
    await service.upsert(d2, new Date('2026-01-01T00:00:00.000Z')); // older receipt time

    const row = store._rows()[0];
    // first_seen_at/last_seen_at widen from the CLIENT clock (occurredAt)
    // unconditionally, independent of the receipt-time guard above.
    expect(new Date(row.firstSeenAt).getTime()).toBe(early.getTime());
    expect(new Date(row.lastSeenAt).getTime()).toBe(late.getTime());
  });

  it('leaves the first-received sample untouched after a later report', async () => {
    const store = createCrashReportsStore();
    const service = new CrashReportService(store as any);

    await service.upsert(dto('first message'), new Date('2026-01-01T00:00:00.000Z'));
    await service.upsert(dto('second message'), new Date('2026-01-01T00:05:00.000Z'));

    const row = store._rows()[0];
    expect(row.firstErrorMessage).toBe('first message');
    expect(row.lastErrorMessage).toBe('second message');
  });
});
