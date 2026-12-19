/**
 * Inventory — e2e (integration) spec, tenant-isolation focused.
 *
 * Exercises the REAL NestJS wiring (InventoryModule + InventoryController +
 * InventoryService + the REAL TenancyGuard) against an in-memory store that
 * replaces Drizzle (DRIZZLE_DB / DATABASE_CONNECTION), so there is no
 * dependency on a running PostgreSQL. Same approach as catalog.e2e-spec.ts /
 * payment.e2e-spec.ts; the predicate parser below is the same `queryChunks`
 * reader those specs use, which is what makes "did the WHERE actually carry a
 * tenant predicate?" observable end-to-end instead of mock-asserted.
 *
 * WHY THE REAL TenancyGuard: this module's bug was that the authenticated
 * tenant was established from the request, while every handler separately read
 * `@Query('tenantId')` / `body.tenantId` and never compared the two. An
 * attacker authenticated as their own tenant, plus a victim tenant in the query
 * string, got a full cross-tenant read. Mounting the genuine guard means every
 * test below acts as the attacker exactly as the exploit did, and the
 * query/body value is proven inert.
 *
 * WHAT ESTABLISHES THE AUTHENTICATED TENANT: since the httpOnly-cookie auth
 * migration, TenancyGuard no longer derives identity from `x-tenant-id` — it
 * requires an already-authenticated tenant on the request and only cross-checks
 * client-supplied selectors against it, which is the correct shape. Production
 * sets that in JwtAuthGuard; the stub below stands in for it so this spec stays
 * about tenant isolation rather than about tokens. The exploit it proves is
 * unchanged: the attacker is authenticated as one tenant and names another in
 * the query string.
 *
 * The reorder-report join and the `sql` projections it selects are evaluated in
 * JS by the store (see `selectResult`) — the report is the single endpoint that
 * uses leftJoin + raw SQL columns, and it is also the endpoint owner-mobile
 * calls, so it is worth covering rather than skipping.
 */
import { CanActivate, ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as http from 'http';
import * as schema from '../../database/schema';
import { InventoryModule } from './inventory.module';
import { DatabaseModule, DRIZZLE_DB, DATABASE_CONNECTION } from '../../database/database.module';
import { ErrorFilter } from '../../common/filters/error.filter';
import { TenancyGuard } from '../../common/guards/tenancy.guard';
import { NotificationsService } from '../notifications/notifications.service';
// JwtAuthGuard gained this dependency in the httpOnly-cookie
// auth migration; this module builds its provider list by hand.
import { ConfigService } from '@nestjs/config';
import { SessionCookieService } from '../../common/auth/session-cookie.service';

/**
 * Stands in for JwtAuthGuard — see the file header. Reads `x-tenant-id`
 * because that is how every request below already declares which tenant it is
 * acting AS. In production that header is only a selector and carries no
 * authority; here it is the test's shorthand for "authenticated as".
 */
class StubAuthenticatedTenantGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const header = request.headers?.['x-tenant-id'];
    if (header) request.tenantId = String(header);
    return true;
  }
}

type Row = Record<string, any>;
type HTTPRes = { status: number; body: any };

// ---------------------------------------------------------------------------
// Seed identifiers. TENANT_A is the caller ("attacker"); TENANT_B is the victim
// whose rows must never be readable or writable from A.
// ---------------------------------------------------------------------------
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const A_UOM = 'a0000000-0000-4000-8000-000000000001';
const A_WAREHOUSE = 'a0000000-0000-4000-8000-000000000002';
const A_SUPPLIER = 'a0000000-0000-4000-8000-000000000003';
const A_PRODUCT = 'a0000000-0000-4000-8000-000000000004';
const A_PO = 'a0000000-0000-4000-8000-000000000005';
const A_RECEIPT = 'a0000000-0000-4000-8000-000000000006';
const A_COUNT = 'a0000000-0000-4000-8000-000000000007';
const A_CATALOG_PRODUCT = 'a0000000-0000-4000-8000-000000000008';

const B_UOM = 'b0000000-0000-4000-8000-000000000001';
const B_WAREHOUSE = 'b0000000-0000-4000-8000-000000000002';
const B_SUPPLIER = 'b0000000-0000-4000-8000-000000000003';
const B_PRODUCT = 'b0000000-0000-4000-8000-000000000004';
const B_PO = 'b0000000-0000-4000-8000-000000000005';
const B_RECEIPT = 'b0000000-0000-4000-8000-000000000006';
const B_COUNT = 'b0000000-0000-4000-8000-000000000007';
const B_CATALOG_PRODUCT = 'b0000000-0000-4000-8000-000000000008';

// ---------------------------------------------------------------------------
// Drizzle SQL predicate parser (eq / and)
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
  isIn?: boolean;
}

function collectConstraints(cond: any): Constraint[] {
  const out: Constraint[] = [];
  walk(cond);
  return out;

  function walk(node: any): void {
    if (!node || !Array.isArray(node.queryChunks)) return;
    let col: string | null = null;
    let isIn = false;
    const values: any[] = [];
    for (const chunk of node.queryChunks) {
      if (Array.isArray(chunk)) {
        // inArray(col, values): drizzle puts the bound values in one array chunk.
        isIn = true;
        for (const p of chunk) if (isParamChunk(p)) values.push(p.value);
      } else if (isColumnChunk(chunk)) {
        col = jsColumnName(chunk);
      } else if (isParamChunk(chunk)) {
        values.push(chunk.value);
      } else if (chunk && typeof chunk.getSQL === 'function' && chunk.constructor?.name === 'SQL') {
        walk(chunk);
      }
    }
    if (col !== null) out.push({ col, values, isIn });
  }
}

function matchRow(row: Row, c: Constraint): boolean {
  if (c.isIn) return c.values.includes(row[c.col]);
  return c.values.length > 0 && c.values[0] === row[c.col];
}

function isSqlObject(v: any): boolean {
  return !!v && typeof v === 'object' && typeof v.getSQL === 'function';
}

// ---------------------------------------------------------------------------
// In-memory Drizzle-like store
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

  /**
   * The reorder report is the only query in the service that joins
   * (inventoryProducts LEFT JOIN inventoryLevels) and selects computed `sql`
   * columns. Rather than a general SQL engine, the join is materialised by
   * merging each level row over its product row (the two tables share only
   * `tenantId`, whose value is identical by construction), and the computed
   * columns are evaluated by name.
   */
  const joinedReorderRows = (cond: any): Row[] => {
    const products = data.get(schema.inventoryProducts) ?? [];
    const levels = data.get(schema.inventoryLevels) ?? [];
    const cs = collectConstraints(cond);
    const rows: Row[] = [];
    for (const product of products) {
      const productLevels = levels.filter((l) => l.inventoryProductId === product.id);
      const pairs = productLevels.length > 0 ? productLevels : [{}];
      for (const level of pairs) {
        rows.push({ ...level, ...product, warehouseId: (level as Row).warehouseId ?? null });
      }
    }
    return rows.filter((r) => cs.every((c) => matchRow(r, c)));
  };

  const projectReorder = (rows: Row[]): Row[] =>
    rows.map((r) => {
      const onHand = Number(r.quantityOnHand ?? 0);
      const reorderLevel = Number(r.reorderLevel ?? 0);
      return {
        inventoryProductId: r.id,
        warehouseId: r.warehouseId ?? null,
        name: r.name,
        sku: r.sku ?? null,
        onHand: r.quantityOnHand ?? null,
        reorderLevel: r.reorderLevel ?? null,
        reorderQuantity: Math.max(0, reorderLevel - onHand),
        needsReorder: reorderLevel > onHand && reorderLevel > 0,
      };
    });

  const projectRows = (rows: Row[], projection?: any): Row[] => {
    if (!projection) return rows;
    return rows.map((row) => {
      const out: Row = {};
      for (const [k, v] of Object.entries(projection)) {
        // A Drizzle column object also exposes getSQL(), so it must be told apart from a real
        // `sql` expression first; otherwise every projected column would read back as 0.
        if (!isColumnChunk(v) && isSqlObject(v)) {
          // COALESCE(MAX(...)) style aggregates — only used for the next
          // order/receipt number, where 0 is a legal answer.
          out[k] = 0;
        } else {
          out[k] = row[jsColumnName(v)];
        }
      }
      return out;
    });
  };

  const selectResult = (table: any, cond: any, projection?: any, joined?: boolean): any => {
    const opts: { limit?: number; offset?: number } = {};
    const resolve = () => {
      if (joined) return projectReorder(joinedReorderRows(cond));
      let res = projectRows(matching(table, cond), projection);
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
    q.groupBy = () => q;
    // SELECT ... FOR UPDATE: the double is single-threaded, so the row lock is a no-op.
    q.for = () => q;
    return q;
  };

  const store: any = {
    _seed: (table: any, rows: Row[]) => data.set(table, rows.slice()),
    _table: (table: any) => data.get(table) ?? [],

    transaction: async (cb: (tx: any) => any) => cb(store),

    insert: (table: any) => ({
      values: (payload: any) => {
        const rows = Array.isArray(payload) ? payload : [payload];

        const doInsert = () => {
          for (const r of rows) {
            const list = data.get(table) ?? [];
            list.push({ ...r });
            data.set(table, list);
          }
          return rows;
        };

        const doUpsert = (opts: { target?: any[]; set?: Record<string, any> }) => {
          // `set` may contain a raw `sql` increment (applyLevelDelta); those are
          // skipped — this spec asserts tenant scoping, not arithmetic (that is
          // covered by inventory.service.spec.ts).
          const set = Object.fromEntries(
            Object.entries(opts?.set ?? {}).filter(([, v]) => !isSqlObject(v))
          );
          const list = data.get(table) ?? [];
          const target = (opts?.target ?? []).map((col: any) => jsColumnName(col));
          for (const r of rows) {
            const conflict = list.find((existing) => target.every((k) => existing[k] === r[k]));
            if (conflict) {
              Object.assign(conflict, set);
            } else {
              list.push({ ...r });
              data.set(table, list);
            }
          }
          const winner =
            list.find((x) => (target.length ? target.every((k) => x[k] === rows[0]?.[k]) : true)) ??
            rows[0];
          return winner ? [winner] : rows;
        };

        return {
          then: (onFulfilled?: any, onRejected?: any) =>
            thenable(doInsert()).then(onFulfilled, onRejected),
          catch: (onRejected?: any) => thenable(doInsert()).catch(onRejected),
          finally: (onFinally?: any) => thenable(doInsert()).finally(onFinally),
          returning: () => Promise.resolve(doInsert()),
          onConflictDoUpdate: (opts: any) => thenable(doUpsert(opts)),
        };
      },
    }),

    update: (table: any) => ({
      set: (fields: Record<string, any>) => ({
        where: (cond: any) => {
          const matched = matching(table, cond);
          const clean = Object.fromEntries(
            Object.entries(fields).filter(([, v]) => v !== undefined && !isSqlObject(v))
          );
          for (const r of matched) Object.assign(r, clean);
          return thenable(matched);
        },
      }),
    }),

    select: (projection?: any) => ({
      from: (table: any) => ({
        where: (cond: any) => selectResult(table, cond, projection),
        leftJoin: () => ({
          where: (cond: any) => selectResult(table, cond, projection, true),
        }),
      }),
    }),

    delete: (table: any) => ({
      where: (cond: any) => {
        const list = data.get(table) ?? [];
        const cs = collectConstraints(cond);
        const removed = list.filter((r) => cs.every((c) => matchRow(r, c)));
        data.set(
          table,
          list.filter((r) => !cs.every((c) => matchRow(r, c)))
        );
        return thenable(removed);
      },
    }),
  };

  return store;
}

// ---------------------------------------------------------------------------
// HTTP helper (no supertest dependency), always sending an x-tenant-id header
// ---------------------------------------------------------------------------
function httpCall(
  app: INestApplication,
  method: string,
  path: string,
  body?: unknown,
  tenantHeader: string = TENANT_A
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
          'x-tenant-id': tenantHeader,
          ...(payload !== undefined ? { 'content-length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => {
          let parsed: any = raw;
          try {
            parsed = raw ? JSON.parse(raw) : undefined;
          } catch {
            /* leave raw text */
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
// Spec
// ---------------------------------------------------------------------------
describe('Inventory — e2e tenant isolation (real app + in-memory database)', () => {
  let app: INestApplication;
  let store: any;

  const BASE = '/api/v1/inventory';

  const seed = () => {
    store._seed(schema.unitsOfMeasure, [
      { id: A_UOM, tenantId: TENANT_A, code: 'KG', name: 'Kilogram', isActive: true },
      { id: B_UOM, tenantId: TENANT_B, code: 'KG', name: 'Kilogram (B)', isActive: true },
    ]);
    store._seed(schema.warehouses, [
      { id: A_WAREHOUSE, tenantId: TENANT_A, code: 'MAIN', name: 'Magacin A', isActive: true },
      { id: B_WAREHOUSE, tenantId: TENANT_B, code: 'MAIN', name: 'Magacin B', isActive: true },
    ]);
    store._seed(schema.suppliers, [
      { id: A_SUPPLIER, tenantId: TENANT_A, code: 'SUP', name: 'Dobavljač A', paymentTerms: '30d' },
      { id: B_SUPPLIER, tenantId: TENANT_B, code: 'SUP', name: 'Dobavljač B', paymentTerms: '7d' },
    ]);
    store._seed(schema.inventoryProducts, [
      {
        id: A_PRODUCT,
        tenantId: TENANT_A,
        name: 'Brašno A',
        sku: 'A-1',
        defaultCostMinor: 100,
        reorderLevel: '10',
        isActive: true,
      },
      {
        id: B_PRODUCT,
        tenantId: TENANT_B,
        name: 'Brašno B',
        sku: 'B-1',
        defaultCostMinor: 900,
        reorderLevel: '50',
        isActive: true,
      },
    ]);
    store._seed(schema.inventoryLevels, [
      {
        id: 'a0000000-0000-4000-8000-0000000000a1',
        tenantId: TENANT_A,
        warehouseId: A_WAREHOUSE,
        inventoryProductId: A_PRODUCT,
        quantityOnHand: '2',
      },
      {
        id: 'b0000000-0000-4000-8000-0000000000b1',
        tenantId: TENANT_B,
        warehouseId: B_WAREHOUSE,
        inventoryProductId: B_PRODUCT,
        quantityOnHand: '1',
      },
    ]);
    store._seed(schema.inventoryMovements, []);
    store._seed(schema.purchaseOrders, [
      { id: A_PO, tenantId: TENANT_A, orderNumber: 1, status: 'draft', totalMinor: 100 },
      { id: B_PO, tenantId: TENANT_B, orderNumber: 1, status: 'draft', totalMinor: 999 },
    ]);
    store._seed(schema.purchaseOrderLines, []);
    store._seed(schema.stockReceipts, [
      { id: A_RECEIPT, tenantId: TENANT_A, receiptNumber: 1, status: 'draft', totalMinor: 100 },
      { id: B_RECEIPT, tenantId: TENANT_B, receiptNumber: 1, status: 'draft', totalMinor: 999 },
    ]);
    store._seed(schema.stockCounts, [
      { id: A_COUNT, tenantId: TENANT_A, warehouseId: A_WAREHOUSE, status: 'draft' },
      { id: B_COUNT, tenantId: TENANT_B, warehouseId: B_WAREHOUSE, status: 'draft' },
    ]);
    store._seed(schema.stockCountLines, []);
    store._seed(schema.products, [
      { id: A_CATALOG_PRODUCT, tenantId: TENANT_A, name: 'Pica A' },
      { id: B_CATALOG_PRODUCT, tenantId: TENANT_B, name: 'Pica B' },
    ]);
    store._seed(schema.productIngredients, [
      {
        id: 'b0000000-0000-4000-8000-0000000000c1',
        tenantId: TENANT_B,
        productId: B_CATALOG_PRODUCT,
        inventoryProductId: B_PRODUCT,
        quantityPerUnit: '1',
      },
    ]);
  };

  beforeAll(async () => {
    store = createStore();

    const moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule, InventoryModule],
      providers: [
        {
          provide: SessionCookieService,
          useValue: new SessionCookieService(new ConfigService()),
        },
        { provide: APP_FILTER, useClass: ErrorFilter },
        // Order matters: APP_GUARD providers run in registration order, and
        // TenancyGuard throws unless a tenant is already authenticated.
        { provide: APP_GUARD, useClass: StubAuthenticatedTenantGuard },
        // The REAL guard — the whole point of this spec (see file header).
        { provide: APP_GUARD, useClass: TenancyGuard },
      ],
    })
      .overrideProvider(DRIZZLE_DB)
      .useValue(store)
      .overrideProvider(DATABASE_CONNECTION)
      .useValue(store)
      .overrideProvider(NotificationsService)
      .useValue({ raiseEvent: jest.fn().mockResolvedValue({ evaluation: {}, deliveries: [] }) })
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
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

  beforeEach(() => seed());

  afterAll(async () => {
    await app.close();
  });

  // -------------------------------------------------------------------------
  // The exploit itself
  // -------------------------------------------------------------------------
  describe('query/body tenantId cannot influence the result', () => {
    /**
     * These assertions changed shape with the httpOnly-cookie auth migration,
     * and the change is a strengthening rather than a regression.
     *
     * Before it, TenancyGuard derived the authenticated tenant from the request
     * and a mismatched `?tenantId=` / `body.tenantId` simply travelled to a
     * handler that ignored it — so the proof was "the request succeeds and
     * returns only own rows, therefore the selector is inert". Now the guard
     * refuses a selector that disagrees with the authenticated tenant outright,
     * so the request never reaches the handler at all.
     *
     * Flipping the expected status alone would have LOST something: those were
     * the only tests proving the HANDLER ignores a client-supplied tenantId. If
     * the guard is ever relaxed, or a route acquires @SkipTenancy, a handler
     * that trusts `?tenantId=` would go uncaught. So each case now asserts both
     * halves — the guard refuses a mismatched selector, and a MATCHING selector
     * (which passes the guard, and is what a legitimate client sends) still
     * comes back scoped to the caller.
     */
    it('GET /reorder-report with a mismatched tenantId is refused by the guard', async () => {
      const res = await httpCall(app, 'GET', `${BASE}/reorder-report?tenantId=${TENANT_B}`);
      expect(res.status).toBe(403);
    });

    it('GET /reorder-report with a MATCHING tenantId still returns only own rows', async () => {
      // Passes the guard, so this is the handler's own scoping under test.
      const res = await httpCall(app, 'GET', `${BASE}/reorder-report?tenantId=${TENANT_A}`);
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0]).toMatchObject({ inventoryProductId: A_PRODUCT, name: 'Brašno A' });
      expect(JSON.stringify(res.body)).not.toContain('Brašno B');
    });

    it.each([
      ['products', (b: any) => b.data],
      ['warehouses', (b: any) => b],
      ['suppliers', (b: any) => b],
      ['units-of-measure', (b: any) => b],
      ['purchase-orders', (b: any) => b],
      ['stock-receipts', (b: any) => b],
      ['stock-counts', (b: any) => b],
    ])('GET /%s with a mismatched tenantId is refused by the guard', async (route) => {
      const res = await httpCall(app, 'GET', `${BASE}/${route}?tenantId=${TENANT_B}`);
      expect(res.status).toBe(403);
    });

    it.each([
      ['products', (b: any) => b.data],
      ['warehouses', (b: any) => b],
      ['suppliers', (b: any) => b],
      ['units-of-measure', (b: any) => b],
      ['purchase-orders', (b: any) => b],
      ['stock-receipts', (b: any) => b],
      ['stock-counts', (b: any) => b],
    ])('GET /%s with a MATCHING tenantId lists only own tenant rows', async (route, pick) => {
      const res = await httpCall(app, 'GET', `${BASE}/${route}?tenantId=${TENANT_A}`);
      expect(res.status).toBe(200);
      const rows = pick(res.body);
      expect(rows).toHaveLength(1);
      expect(rows[0].tenantId).toBe(TENANT_A);
    });

    it('POST /warehouses with a mismatched body tenantId is refused, and the victim gains nothing', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/warehouses`, {
        tenantId: TENANT_B,
        name: 'Ubačeni magacin',
        code: 'EVIL',
      });
      expect(res.status).toBe(403);
      expect(
        store._table(schema.warehouses).filter((w: Row) => w.tenantId === TENANT_B)
      ).toHaveLength(1); // victim gained nothing
    });

    it('POST /warehouses with a MATCHING body tenantId is created under the caller tenant', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/warehouses`, {
        tenantId: TENANT_A,
        name: 'Legitiman magacin',
        code: 'OK1',
      });
      expect(res.status).toBe(201);
      expect(res.body.tenantId).toBe(TENANT_A);
    });

    it('POST /movements/adjustment with a mismatched body tenantId cannot touch the victim product', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/movements/adjustment`, {
        tenantId: TENANT_B,
        inventoryProductId: B_PRODUCT,
        warehouseId: B_WAREHOUSE,
        quantityDelta: -5,
        reason: 'exploit',
      });
      // 403 now, where it used to be a 404 from the handler's own scoping. The
      // outcome that matters is unchanged and is asserted directly: nothing was
      // written.
      expect(res.status).toBe(403);
      expect(store._table(schema.inventoryMovements)).toHaveLength(0);
    });

    it('POST /movements/adjustment naming the victim product WITHOUT a body tenantId still cannot touch it', async () => {
      // The guard has nothing to object to here — no selector is supplied — so
      // this is the handler's scoping alone, which is the half the 403 cases
      // above can no longer prove.
      const res = await httpCall(app, 'POST', `${BASE}/movements/adjustment`, {
        inventoryProductId: B_PRODUCT,
        warehouseId: B_WAREHOUSE,
        quantityDelta: -5,
        reason: 'exploit',
      });
      expect(res.status).toBe(404);
      expect(store._table(schema.inventoryMovements)).toHaveLength(0);
    });

    it('sending the VICTIM tenant in x-tenant-id is the only way to reach victim data (guard-level, not handler-level)', async () => {
      // Sanity check that the fixtures really are visible when the AUTHENTICATED
      // tenant is B — i.e. the 404s above come from tenant scoping, not from the
      // rows being absent. In production JwtAuthGuard establishes that identity
      // from a verified session, which is what stops an attacker from simply
      // sending the header.
      const res = await httpCall(app, 'GET', `${BASE}/products/${B_PRODUCT}`, undefined, TENANT_B);
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(B_PRODUCT);
    });
  });

  // -------------------------------------------------------------------------
  // Per-entity: same-tenant works, cross-tenant id 404s
  // -------------------------------------------------------------------------
  describe('units of measure', () => {
    it('GET own → 200, GET victim id → 404', async () => {
      expect((await httpCall(app, 'GET', `${BASE}/units-of-measure/${A_UOM}`)).status).toBe(200);
      expect((await httpCall(app, 'GET', `${BASE}/units-of-measure/${B_UOM}`)).status).toBe(404);
    });

    it('PATCH/DELETE victim id → 404 and the victim row is untouched', async () => {
      const patch = await httpCall(app, 'PATCH', `${BASE}/units-of-measure/${B_UOM}`, {
        name: 'hacked',
      });
      expect(patch.status).toBe(404);
      const del = await httpCall(app, 'DELETE', `${BASE}/units-of-measure/${B_UOM}`);
      expect(del.status).toBe(404);

      const victim = store._table(schema.unitsOfMeasure).find((r: Row) => r.id === B_UOM);
      expect(victim).toBeDefined();
      expect(victim.name).toBe('Kilogram (B)');
    });

    it('PATCH own id → 200', async () => {
      const res = await httpCall(app, 'PATCH', `${BASE}/units-of-measure/${A_UOM}`, {
        name: 'Kilogram (novo)',
      });
      expect(res.status).toBe(200);
      expect(res.body.name).toBe('Kilogram (novo)');
    });
  });

  describe('warehouses', () => {
    it('GET own → 200, GET victim id → 404', async () => {
      expect((await httpCall(app, 'GET', `${BASE}/warehouses/${A_WAREHOUSE}`)).status).toBe(200);
      expect((await httpCall(app, 'GET', `${BASE}/warehouses/${B_WAREHOUSE}`)).status).toBe(404);
    });

    it('PATCH/DELETE victim id → 404 and the victim row survives', async () => {
      expect(
        (await httpCall(app, 'PATCH', `${BASE}/warehouses/${B_WAREHOUSE}`, { name: 'hacked' }))
          .status
      ).toBe(404);
      expect((await httpCall(app, 'DELETE', `${BASE}/warehouses/${B_WAREHOUSE}`)).status).toBe(404);

      const victim = store._table(schema.warehouses).find((r: Row) => r.id === B_WAREHOUSE);
      expect(victim.name).toBe('Magacin B');
    });
  });

  describe('suppliers', () => {
    it('GET own → 200, GET victim id → 404 (supplier terms are not leaked)', async () => {
      const own = await httpCall(app, 'GET', `${BASE}/suppliers/${A_SUPPLIER}`);
      expect(own.status).toBe(200);
      expect(own.body.paymentTerms).toBe('30d');

      const cross = await httpCall(app, 'GET', `${BASE}/suppliers/${B_SUPPLIER}`);
      expect(cross.status).toBe(404);
      expect(JSON.stringify(cross.body)).not.toContain('7d');
    });

    it('PATCH/DELETE victim id → 404', async () => {
      expect(
        (await httpCall(app, 'PATCH', `${BASE}/suppliers/${B_SUPPLIER}`, { name: 'hacked' })).status
      ).toBe(404);
      expect((await httpCall(app, 'DELETE', `${BASE}/suppliers/${B_SUPPLIER}`)).status).toBe(404);
      expect(store._table(schema.suppliers).find((r: Row) => r.id === B_SUPPLIER).name).toBe(
        'Dobavljač B'
      );
    });
  });

  describe('inventory products', () => {
    it('GET own → 200, GET victim id → 404 (costs are not leaked)', async () => {
      const own = await httpCall(app, 'GET', `${BASE}/products/${A_PRODUCT}`);
      expect(own.status).toBe(200);
      expect(own.body.defaultCostMinor).toBe(100);

      const cross = await httpCall(app, 'GET', `${BASE}/products/${B_PRODUCT}`);
      expect(cross.status).toBe(404);
      // Look for the cost field, not the bare digits: the error body carries a millisecond timestamp
      // that ends in .900Z one run in a thousand.
      expect(JSON.stringify(cross.body)).not.toContain('defaultCostMinor');
    });

    it('PATCH/DELETE victim id → 404 and the victim row is unchanged', async () => {
      expect(
        (await httpCall(app, 'PATCH', `${BASE}/products/${B_PRODUCT}`, { defaultCostMinor: 1 }))
          .status
      ).toBe(404);
      expect((await httpCall(app, 'DELETE', `${BASE}/products/${B_PRODUCT}`)).status).toBe(404);
      const victim = store._table(schema.inventoryProducts).find((r: Row) => r.id === B_PRODUCT);
      expect(victim.defaultCostMinor).toBe(900);
    });

    it('POST /products/:id/opening-balance on a victim product → 404, no level row written', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/products/${B_PRODUCT}/opening-balance`, {
        warehouseId: B_WAREHOUSE,
        quantityOnHand: 999,
      });
      expect(res.status).toBe(404);
      expect(store._table(schema.inventoryLevels)).toHaveLength(2);
    });

    it('POST /products/:id/opening-balance on an own product → 200', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/products/${A_PRODUCT}/opening-balance`, {
        warehouseId: A_WAREHOUSE,
        quantityOnHand: 42,
      });
      expect(res.status).toBe(201);
      expect(res.body.tenantId).toBe(TENANT_A);
    });
  });

  describe('inventory movements', () => {
    it('adjustment/wastage/transfer against a victim product all 404', async () => {
      const adjustment = await httpCall(app, 'POST', `${BASE}/movements/adjustment`, {
        inventoryProductId: B_PRODUCT,
        warehouseId: B_WAREHOUSE,
        quantityDelta: 1,
        reason: 'x',
      });
      const wastage = await httpCall(app, 'POST', `${BASE}/movements/wastage`, {
        inventoryProductId: B_PRODUCT,
        warehouseId: B_WAREHOUSE,
        quantityWasted: 1,
        reason: 'x',
      });
      const transfer = await httpCall(app, 'POST', `${BASE}/movements/transfer`, {
        inventoryProductId: B_PRODUCT,
        quantity: 1,
        fromWarehouseId: B_WAREHOUSE,
        toWarehouseId: A_WAREHOUSE,
      });
      expect([adjustment.status, wastage.status, transfer.status]).toEqual([404, 404, 404]);
      expect(store._table(schema.inventoryMovements)).toHaveLength(0);
    });

    it('adjustment against an own product succeeds and is written under the caller tenant', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/movements/adjustment`, {
        inventoryProductId: A_PRODUCT,
        warehouseId: A_WAREHOUSE,
        quantityDelta: 3,
        reason: 'prijem',
      });
      expect(res.status).toBe(201);
      expect(res.body.tenantId).toBe(TENANT_A);
    });
  });

  describe('product ingredients (recipes)', () => {
    it('PUT /products/:id/ingredients on a victim catalog product → 404, victim recipe untouched', async () => {
      const res = await httpCall(app, 'PUT', `${BASE}/products/${B_CATALOG_PRODUCT}/ingredients`, {
        ingredients: [{ ingredientId: B_PRODUCT, quantity: 12345 }],
      });
      expect(res.status).toBe(404);
      const victim = store
        ._table(schema.productIngredients)
        .find((r: Row) => r.productId === B_CATALOG_PRODUCT);
      expect(victim.quantityPerUnit).toBe('1');
    });

    it("PUT with an own product but the victim's ingredient → 404", async () => {
      const res = await httpCall(app, 'PUT', `${BASE}/products/${A_CATALOG_PRODUCT}/ingredients`, {
        ingredients: [{ ingredientId: B_PRODUCT, quantity: 5 }],
      });
      expect(res.status).toBe(404);
      expect(store._table(schema.productIngredients)).toHaveLength(1);
    });

    it('PUT with own product + own ingredient → 200', async () => {
      const res = await httpCall(app, 'PUT', `${BASE}/products/${A_CATALOG_PRODUCT}/ingredients`, {
        ingredients: [{ ingredientId: A_PRODUCT, quantity: 5 }],
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, updated: 1 });
    });
  });

  describe('purchase orders', () => {
    it('GET own → 200, GET victim id → 404', async () => {
      expect((await httpCall(app, 'GET', `${BASE}/purchase-orders/${A_PO}`)).status).toBe(200);
      expect((await httpCall(app, 'GET', `${BASE}/purchase-orders/${B_PO}`)).status).toBe(404);
    });

    it('PATCH/submit/cancel/receive/DELETE on a victim order all 404 and leave it in draft', async () => {
      const patch = await httpCall(app, 'PATCH', `${BASE}/purchase-orders/${B_PO}`, {
        note: 'hacked',
      });
      const submit = await httpCall(app, 'PATCH', `${BASE}/purchase-orders/${B_PO}/submit`);
      const cancel = await httpCall(app, 'PATCH', `${BASE}/purchase-orders/${B_PO}/cancel`);
      const receive = await httpCall(app, 'PATCH', `${BASE}/purchase-orders/${B_PO}/receive`, {
        warehouseId: A_WAREHOUSE,
        receivedByLine: {},
      });
      const del = await httpCall(app, 'DELETE', `${BASE}/purchase-orders/${B_PO}`);
      expect([patch.status, submit.status, cancel.status, receive.status, del.status]).toEqual([
        404, 404, 404, 404, 404,
      ]);

      const victim = store._table(schema.purchaseOrders).find((r: Row) => r.id === B_PO);
      expect(victim).toMatchObject({ status: 'draft', totalMinor: 999 });
    });

    it('submit on an own order → 200', async () => {
      const res = await httpCall(app, 'PATCH', `${BASE}/purchase-orders/${A_PO}/submit`);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('submitted');
    });

    it('POST /purchase-orders with a mismatched body tenantId is refused by the guard', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/purchase-orders`, {
        tenantId: TENANT_B,
        lines: [{ inventoryProductId: A_PRODUCT, quantity: 1, unitCostMinor: 10 }],
      });
      expect(res.status).toBe(403);
    });

    it('POST /purchase-orders with a MATCHING body tenantId is created under the caller tenant', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/purchase-orders`, {
        tenantId: TENANT_A,
        lines: [{ inventoryProductId: A_PRODUCT, quantity: 1, unitCostMinor: 10 }],
      });
      expect(res.status).toBe(201);
      expect(res.body.tenantId).toBe(TENANT_A);
    });
  });

  describe('stock receipts', () => {
    it('POST /stock-receipts/:id/post on a victim receipt → 404, receipt stays draft', async () => {
      const res = await httpCall(app, 'PATCH', `${BASE}/stock-receipts/${B_RECEIPT}/post`);
      expect(res.status).toBe(404);
      expect(store._table(schema.stockReceipts).find((r: Row) => r.id === B_RECEIPT).status).toBe(
        'draft'
      );
    });

    it('post on an own receipt → 200', async () => {
      const res = await httpCall(app, 'PATCH', `${BASE}/stock-receipts/${A_RECEIPT}/post`);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('posted');
    });

    it('POST /stock-receipts with a mismatched body tenantId is refused by the guard', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/stock-receipts`, {
        tenantId: TENANT_B,
        warehouseId: A_WAREHOUSE,
        totalMinor: 500,
      });
      expect(res.status).toBe(403);
    });

    it('POST /stock-receipts with a MATCHING body tenantId is created under the caller tenant', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/stock-receipts`, {
        tenantId: TENANT_A,
        warehouseId: A_WAREHOUSE,
        totalMinor: 500,
      });
      expect(res.status).toBe(201);
      expect(res.body.tenantId).toBe(TENANT_A);
    });
  });

  describe('stock counts', () => {
    it('GET own → 200, GET victim id → 404', async () => {
      expect((await httpCall(app, 'GET', `${BASE}/stock-counts/${A_COUNT}`)).status).toBe(200);
      expect((await httpCall(app, 'GET', `${BASE}/stock-counts/${B_COUNT}`)).status).toBe(404);
    });

    it('set-line on a victim count → 404 and writes no line', async () => {
      const res = await httpCall(app, 'PATCH', `${BASE}/stock-counts/${B_COUNT}/set-line`, {
        inventoryProductId: B_PRODUCT,
        countedQuantity: 0,
      });
      expect(res.status).toBe(404);
      expect(store._table(schema.stockCountLines)).toHaveLength(0);
    });

    // The own-count flow below is order dependent on purpose (draft -> start -> count), because
    // the count's status is the thing under test.
    it('set-line on a draft count -> 409 and writes no line', async () => {
      const res = await httpCall(app, 'PATCH', `${BASE}/stock-counts/${A_COUNT}/set-line`, {
        inventoryProductId: A_PRODUCT,
        countedQuantity: 7,
      });
      expect(res.status).toBe(409);
      expect(store._table(schema.stockCountLines)).toHaveLength(0);
    });

    it('start on a victim count -> 404 and it stays draft', async () => {
      const res = await httpCall(app, 'PATCH', `${BASE}/stock-counts/${B_COUNT}/start`);
      expect(res.status).toBe(404);
      expect(store._table(schema.stockCounts).find((r: Row) => r.id === B_COUNT).status).toBe(
        'draft'
      );
    });

    it('start on an own draft count -> 200 in_progress; a second start -> 404', async () => {
      const first = await httpCall(app, 'PATCH', `${BASE}/stock-counts/${A_COUNT}/start`);
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ id: A_COUNT, status: 'in_progress' });
      const second = await httpCall(app, 'PATCH', `${BASE}/stock-counts/${A_COUNT}/start`);
      expect(second.status).toBe(404);
    });

    // The store is re-seeded before every test, so each one that needs an in-progress count
    // starts it through the real endpoint first.
    const startOwnCount = async () =>
      expect((await httpCall(app, 'PATCH', `${BASE}/stock-counts/${A_COUNT}/start`)).status).toBe(
        200
      );

    it('set-line takes the book quantity from the stock levels, not the client', async () => {
      await startOwnCount();
      // Decoys that a missing warehouse/tenant predicate would pick up instead of the real level.
      // They go FIRST: the query takes the first matching row, so a dropped predicate would
      // return a decoy instead of the real level.
      store._seed(schema.inventoryLevels, [
        {
          id: 'a0000000-0000-4000-8000-0000000000d1',
          tenantId: TENANT_A,
          warehouseId: 'a0000000-0000-4000-8000-0000000000d2',
          inventoryProductId: A_PRODUCT,
          quantityOnHand: '50',
        },
        {
          id: 'b0000000-0000-4000-8000-0000000000d3',
          tenantId: TENANT_B,
          warehouseId: A_WAREHOUSE,
          inventoryProductId: A_PRODUCT,
          quantityOnHand: '99',
        },
        ...store._table(schema.inventoryLevels),
      ]);
      const res = await httpCall(app, 'PATCH', `${BASE}/stock-counts/${A_COUNT}/set-line`, {
        inventoryProductId: A_PRODUCT,
        countedQuantity: 7,
      });
      expect(res.status).toBe(200);
      // level seeded at 2 -> variance 5
      expect(res.body).toMatchObject({
        stockCountId: A_COUNT,
        systemQuantity: '2',
        countedQuantity: '7',
        variance: '5',
      });
    });

    it('a client-supplied systemQuantity is refused (400)', async () => {
      await startOwnCount();
      const res = await httpCall(app, 'PATCH', `${BASE}/stock-counts/${A_COUNT}/set-line`, {
        inventoryProductId: A_PRODUCT,
        countedQuantity: 7,
        systemQuantity: 999,
      });
      expect(res.status).toBe(400);
    });

    it('set-line with another tenant product on an own count -> 404', async () => {
      await startOwnCount();
      const res = await httpCall(app, 'PATCH', `${BASE}/stock-counts/${A_COUNT}/set-line`, {
        inventoryProductId: B_PRODUCT,
        countedQuantity: 1,
      });
      expect(res.status).toBe(404);
      expect(
        store._table(schema.stockCountLines).some((l: Row) => l.inventoryProductId === B_PRODUCT)
      ).toBe(false);
    });

    it('GET /stock-counts/:id returns the lines with product name and sku', async () => {
      await startOwnCount();
      await httpCall(app, 'PATCH', `${BASE}/stock-counts/${A_COUNT}/set-line`, {
        inventoryProductId: A_PRODUCT,
        countedQuantity: 7,
      });
      const res = await httpCall(app, 'GET', `${BASE}/stock-counts/${A_COUNT}`);
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(A_COUNT);
      expect(res.body.lines).toHaveLength(1);
      expect(res.body.lines[0]).toMatchObject({
        inventoryProductId: A_PRODUCT,
        sku: 'A-1',
        systemQuantity: '2',
        countedQuantity: '7',
        variance: '5',
      });
      expect(res.body.lines[0].name).toContain('A');
    });

    it('GET never shows a line whose product belongs to another tenant', async () => {
      // A line pointing at a foreign product (the lines table has no tenant column to stop it).
      await startOwnCount();
      await httpCall(app, 'PATCH', `${BASE}/stock-counts/${A_COUNT}/set-line`, {
        inventoryProductId: A_PRODUCT,
        countedQuantity: 7,
      });
      store._seed(schema.stockCountLines, [
        ...store._table(schema.stockCountLines),
        {
          id: 'a0000000-0000-4000-8000-0000000000c9',
          stockCountId: A_COUNT,
          inventoryProductId: B_PRODUCT,
          systemQuantity: '1',
          countedQuantity: '1',
          variance: '0',
        },
      ]);
      const res = await httpCall(app, 'GET', `${BASE}/stock-counts/${A_COUNT}`);
      expect(res.body.lines.map((l: Row) => l.inventoryProductId)).toEqual([A_PRODUCT]);
    });

    it('GET on a victim count -> 404 (no lines leak)', async () => {
      expect((await httpCall(app, 'GET', `${BASE}/stock-counts/${B_COUNT}`)).status).toBe(404);
    });

    it('complete/post on a victim count → 404 and it stays draft', async () => {
      const complete = await httpCall(app, 'PATCH', `${BASE}/stock-counts/${B_COUNT}/complete`);
      const post = await httpCall(app, 'PATCH', `${BASE}/stock-counts/${B_COUNT}/post`);
      expect([complete.status, post.status]).toEqual([404, 404]);
      expect(store._table(schema.stockCounts).find((r: Row) => r.id === B_COUNT).status).toBe(
        'draft'
      );
    });

    it('POST /stock-counts with a mismatched body tenantId is refused by the guard', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/stock-counts`, {
        tenantId: TENANT_B,
        warehouseId: A_WAREHOUSE,
      });
      expect(res.status).toBe(403);
    });

    it('POST /stock-counts with a MATCHING body tenantId is created under the caller tenant', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/stock-counts`, {
        tenantId: TENANT_A,
        warehouseId: A_WAREHOUSE,
      });
      expect(res.status).toBe(201);
      expect(res.body.tenantId).toBe(TENANT_A);
    });
  });
});
