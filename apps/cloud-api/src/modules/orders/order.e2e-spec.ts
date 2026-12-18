/**
 * Orders — e2e (integration) spec.
 *
 * Exercita PRAVI NestJS app (AppModule) — DI, ValidationPipe, globalni
 * ErrorFilter i OrderController — ali sa in-memory bazom koja zamenjuje
 * Drizzle (DRIZZLE_DB / DATABASE_CONNECTION), tako da ne postoji zavisnost
 * od stvarnog PostgreSQL servera.
 *
 * In-memory store implementira Drizzle query-builder interfejs dovoljno da
 * pokrije sve oblike upita koje OrderService koristi:
 *   - insert(table).values(x)[.returning()]
 *   - update(table).set(x).where(cond)[.returning()]
 *   - select([proj]).from(table).where(cond)[.orderBy().limit().offset()]
 *   - db.query.<table>.findFirst({ where, with })
 *   - db.transaction(cb)
 *
 * Predikati (eq/and/isNull/inArray) se tumače čitanjem `queryChunks` drizzle
 * SQL objekta — svaki list ćvor sadrži jednu kolonu i vrednost(e).
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { WsAdapter } from '@nestjs/platform-ws';
import * as http from 'http';
import { and, eq, is, Table } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { OrdersModule } from './orders.module';
import { RbacService } from '../auth/rbac.service';
import { ConfigModule } from '@nestjs/config';
import { MetricsModule } from '../metrics/metrics.module';
import { StorageModule } from '../storage/storage.module';
import { DatabaseModule, DRIZZLE_DB, DATABASE_CONNECTION } from '../../database/database.module';
import { ErrorFilter } from '../../common/filters/error.filter';

type Row = Record<string, any>;
type HTTPRes = { status: number; body: any };

// ---------------------------------------------------------------------------
// Identifikatori seed-a (stabilni VALIDNI v4 UUID — DTO koristi @IsUUID() čiji
// je podrazumevani "version" upravo '4', pa ne-v4 vrednosti padaju na validaciji)
// ---------------------------------------------------------------------------
const TENANT = '11111111-1111-4111-8111-111111111111';
const LOCATION = '22222222-2222-4222-8222-222222222222';
const AREA = '33333333-3333-4333-8333-333333333333';
const TABLE = '44444444-4444-4444-8444-444444444444';
const PRODUCT = '55555555-5555-4555-8555-555555555555';
const VARIANT = '66666666-6666-4666-8666-666666666666';
const EMPLOYEE = '77777777-7777-4777-8777-777777777777';
/** An authenticated employee that holds orders.discount (see the RbacService stand-in below). */
const MANAGER = '99999999-9999-4999-8999-999999999999';
/** Validan v4 UUID koji NIJE u in-memory bazi (za negativne slučajeve). */
const UNKNOWN = '88888888-8888-4888-8888-888888888888';

// ---------------------------------------------------------------------------
// Drizzle SQL predikat parser (eq / and / isNull / inArray)
// ---------------------------------------------------------------------------
function isStringChunk(c: any): boolean {
  return !!c && typeof c === 'object' && Array.isArray(c.value);
}
function isColumnChunk(c: any): boolean {
  // Drizzle Column ima getSQL na prototipu, zato se oslanjamo na: name + table,
  // nema sopstveno `value` (za razliku od Param/StringChunk) i nije SQL (nema queryChunks).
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

/**
 * JS ime svojstva za drizzle Column. `col.name` je IME KOLONE u bazi
 * (npr. `tenant_id`), dok redovi (i rezultat query-ja) koriste camelCase
 * JS ključ (npr. `tenantId`). Pronalazimo ga kroz tablicu čiji je column član.
 */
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
  op: 'eq' | 'isNull' | 'in' | 'notIn' | 'raw' | 'notExists';
  values: any[];
  /** For 'raw' / 'notExists': the `sql` node, evaluated against the row. */
  node?: any;
}

/** Rows of a table in the store the current test built (for NOT EXISTS subqueries). */
let currentTableRows: (table: any) => Row[] = () => [];

/**
 * `NOT EXISTS (SELECT 1 FROM <table> WHERE <cond>)` (releaseTableIfNoOpenBill): <cond> goes
 * through the same collectConstraints/matchRow as any WHERE, against the subquery table's rows.
 * The subquery is uncorrelated (its values are bound params), so the outer row is not needed.
 */
function evalNotExists(node: any): boolean {
  const chunks: any[] = node.queryChunks;
  const at = chunks.findIndex((c) => is(c, Table));
  if (at < 0) throw new Error('Harness cannot evaluate this NOT EXISTS');
  const cs = collectConstraints({ queryChunks: chunks.slice(at + 1) });
  if (!cs.length) throw new Error('Harness read no predicate in this NOT EXISTS');
  return !currentTableRows(chunks[at]).some((r) => cs.every((c) => matchRow(r, c)));
}

/**
 * Renders a raw numeric `sql` expression (`${col} + 1`, `${n} + ${col}`,
 * `${paid} >= ${total}`, `${paid} > 0`) against a row as a JS expression and
 * evaluates it. Returns undefined for anything that is not plain arithmetic or
 * comparison, so an untaught shape is never silently given a value.
 */
function evalRaw(row: Row, node: any): any {
  let expr = '';
  for (const c of node.queryChunks) {
    if (isStringChunk(c)) expr += c.value.join('');
    else if (isColumnChunk(c)) expr += String(Number(row[jsColumnName(c)] ?? 0));
    else if (isParamChunk(c)) expr += String(Number(c.value));
    else if (typeof c === 'number') expr += String(c);
    else return undefined;
  }
  if (!/^[\s\d+\-*()<>=.]*$/.test(expr)) return undefined;
  return Function(`return (${expr.replace(/<>/g, '!==').replace(/(?<![<>!=])=(?!=)/g, '===')});`)();
}

function collectConstraints(cond: any): Constraint[] {
  const out: Constraint[] = [];
  walk(cond);
  return out;

  function walk(node: any): void {
    if (!node || !Array.isArray(node.queryChunks)) return;
    let col: string | null = null;
    let op: Constraint['op'] = 'eq';
    const values: any[] = [];
    // Raw claim predicates (close-order.ts): NOT IN (...) literals and numeric
    // comparisons. Untaught, `\bin\b` below would read NOT IN as an empty IN and
    // match nothing.
    const fullText = node.queryChunks
      .map((c: any) => (isStringChunk(c) ? c.value.join('') : ''))
      .join('');
    if (/^\s*not\s+exists\s*\(/i.test(fullText)) {
      out.push({ col: '', op: 'notExists', values: [], node });
      return;
    }
    const notIn = /not\s+in\s*\(([^)]*)\)/i.exec(fullText);
    if (notIn) {
      const c = node.queryChunks.find(isColumnChunk);
      if (c) {
        const list = [...notIn[1].matchAll(/'([^']*)'/g)].map((m) => m[1]);
        out.push({ col: jsColumnName(c), op: 'notIn', values: list });
        return;
      }
    }
    if (/(<=|>=|<>|<|>)/.test(fullText)) {
      out.push({ col: '', op: 'raw', values: [], node });
      return;
    }
    for (const chunk of node.queryChunks) {
      if (Array.isArray(chunk)) {
        op = 'in';
        for (const v of chunk) values.push(isParamChunk(v) ? v.value : v);
      } else if (isColumnChunk(chunk)) {
        col = jsColumnName(chunk);
      } else if (isParamChunk(chunk)) {
        values.push(chunk.value);
      } else if (chunk && typeof chunk.getSQL === 'function' && chunk.constructor?.name === 'SQL') {
        walk(chunk);
      } else if (isStringChunk(chunk)) {
        const text = chunk.value.join('');
        if (/is null/i.test(text)) op = 'isNull';
        else if (/\bin\b/i.test(text)) op = 'in';
      }
    }
    if (col !== null) out.push({ col, op, values });
  }
}

function matchRow(row: Row, c: Constraint): boolean {
  if (c.op === 'raw') return evalRaw(row, c.node) === true;
  if (c.op === 'notExists') return evalNotExists(c.node);
  const actual = row[c.col];
  if (c.op === 'notIn') return !c.values.includes(actual);
  if (c.op === 'isNull') return actual == null;
  if (c.op === 'in') return c.values.some((v) => v === actual);
  return c.values.length > 0 && c.values[0] === actual;
}

function sqlText(s: any): string {
  return (s?.queryChunks ?? [])
    .map((c: any) => (isStringChunk(c) ? c.value.join('') : ''))
    .join(' ');
}
function colOf(s: any): string | null {
  for (const c of s?.queryChunks ?? []) {
    if (isColumnChunk(c)) return jsColumnName(c);
  }
  return null;
}

// ---------------------------------------------------------------------------
// In-memory Drizzle-like store
// ---------------------------------------------------------------------------
function createStore() {
  const data = new Map<any, Row[]>();
  currentTableRows = (table) => data.get(table) ?? [];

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
    for (const [k, v] of Object.entries(fields)) {
      if (v && typeof v === 'object' && typeof (v as any).getSQL === 'function') {
        // sql`<col> + 1` (bumpRevision), sql`${n} + ${tipMinor}` (recalculateTotals):
        // evaluated against the row's CURRENT values, like the real UPDATE.
        const value = evalRaw(row, v);
        if (typeof value !== 'number') throw new Error(`Harness cannot evaluate SET ${k}`);
        row[k] = value;
      } else {
        row[k] = v;
      }
    }
  };

  const projectRows = (rows: Row[], projection?: any): Row[] => {
    if (!projection) return rows;
    return rows.map((r) => {
      const out: Row = {};
      for (const [k, v] of Object.entries(projection)) {
        // A plain column (`select({ id: areas.id })`, the table release's area lookup) projects
        // the row's value; a Column also has getSQL, so this must be checked first.
        if (isColumnChunk(v)) {
          out[k] = r[jsColumnName(v)];
        } else if (v && typeof v === 'object' && typeof (v as any).getSQL === 'function') {
          const text = sqlText(v);
          if (/\bcount\s*\(/i.test(text)) out[k] = rows.length;
          else if (/MAX\s*\(/i.test(text)) {
            const col = colOf(v);
            out[k] = rows.length ? Math.max(...rows.map((x) => Number(x[col ?? ''] ?? 0))) : 0;
          } else out[k] = 0;
        } else out[k] = v;
      }
      return out;
    });
  };

  const selectResult = (table: any, cond: any, projection?: any): any => {
    const rows = matching(table, cond);
    const opts: { limit?: number; offset?: number } = {};
    const resolve = () => {
      let res = projectRows(rows, projection);
      const off = opts.offset ?? 0;
      if (off) res = res.slice(off);
      if (opts.limit !== undefined) res = res.slice(0, opts.limit);
      return res;
    };
    // `q` je istovremeno thenable i podržava lančanje .orderBy().limit().offset()
    // (svaki poziv vraća isti `q`, a await koristi konačne opts).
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
    // `.for('update')` (SELECT … FOR UPDATE, see OrderService.sendItemsToKitchen).
    // This store runs every "transaction" on one shared object with no
    // concurrency, so there is nothing to block on — the real locking semantics
    // are exercised in order-send-to-kitchen-concurrency.e2e-spec.ts.
    q.for = () => q;
    return q;
  };

  const store: any = {
    // Testni pristup bazama.
    _seed: (table: any, rows: Row[]) => data.set(table, rows.slice()),
    _table: (table: any) => data.get(table) ?? [],

    transaction: async (cb: (tx: any) => any) => cb(store),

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

    select: (projection?: any) => ({
      from: (table: any) => ({
        where: (cond: any) => selectResult(table, cond, projection),
      }),
    }),

    query: {
      locations: {
        findFirst: ({ where }: any) => {
          const cond = where(schema.locations, { and, eq });
          return matching(schema.locations, cond)[0];
        },
      },
      products: {
        findFirst: ({ where }: any) => {
          const cond = where(schema.products, { and, eq });
          return matching(schema.products, cond)[0];
        },
      },
      productVariants: {
        findFirst: ({ where }: any) => {
          const cond = where(schema.productVariants, { and, eq });
          return matching(schema.productVariants, cond)[0];
        },
      },
      tables: {
        findFirst: ({ where, with: withRel }: any) => {
          const cond = where(schema.tables, { and, eq });
          const row = matching(schema.tables, cond)[0];
          if (row && withRel?.area) {
            const area = (data.get(schema.areas) ?? []).find((a) => a.id === row.areaId);
            row.area = area ? { ...area } : undefined;
          }
          return row;
        },
      },
    },
  };

  return store;
}

function seedStore(store: any): void {
  store._seed(schema.locations, [{ id: LOCATION, tenantId: TENANT, code: 'LOC1' }]);
  store._seed(schema.areas, [{ id: AREA, locationId: LOCATION, name: 'Sala' }]);
  store._seed(schema.tables, [{ id: TABLE, areaId: AREA, number: 1, status: 'available' }]);
  store._seed(schema.products, [
    { id: PRODUCT, tenantId: TENANT, name: 'Pica', basePriceMinor: 850 },
  ]);
  store._seed(schema.productVariants, [
    { id: VARIANT, productId: PRODUCT, name: 'Mala', priceDeltaMinor: 0 },
  ]);
  store._seed(schema.employees, [{ id: EMPLOYEE, tenantId: TENANT }]);
  store._seed(schema.orders, []);
  store._seed(schema.orderItems, []);
  store._seed(schema.orderItemModifiers, []);
  store._seed(schema.orderStatusHistory, []);
}

// ---------------------------------------------------------------------------
// HTTP helper (bez supertest zavisnosti)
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
            /* ostavi raw tekst */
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
describe('Orders — e2e (pravi app + in-memory baza)', () => {
  let app: INestApplication;
  let store: any;
  let orderId: string;
  const rbac = {
    canAccess: jest.fn(
      async (_tenantId: string, employeeId: string, permission: string) =>
        employeeId === MANAGER &&
        (permission === 'orders.discount' || permission === 'orders.force_close')
    ),
  };

  const BASE = '/api/v1/orders';

  beforeAll(async () => {
    // Obavezne env vrednosti se postavljaju u test/setup-e2e.ts (pre uvoza AppModule).
    store = createStore();
    seedStore(store);

    const moduleRef = await Test.createTestingModule({
      imports: [
        DatabaseModule,
        ConfigModule.forRoot({ isGlobal: true }),
        MetricsModule,
        StorageModule,
        OrdersModule,
      ],
      providers: [{ provide: APP_FILTER, useClass: ErrorFilter }],
    })
      .overrideProvider(DRIZZLE_DB)
      .useValue(store)
      .overrideProvider(DATABASE_CONNECTION)
      .useValue(store)
      // Stand-in for role lookups: only MANAGER holds orders.discount. The real RbacService is
      // covered by its own specs; here the point is WHICH principal the controller asks about.
      .overrideProvider(RbacService)
      .useValue(rbac)
      .compile();

    app = moduleRef.createNestApplication();
    // OrdersModule now imports KdsModule (recall/cancel delta events need the
    // shared KdsEventsService singleton — see orders.module.ts), which pulls
    // in KdsGateway. Same WS adapter fix as kds.e2e-spec.ts: without it,
    // Nest defaults to socket.io, which isn't installed (kds-web speaks
    // plain WebSocket).
    app.useWebSocketAdapter(new WsAdapter(app));
    // OrderController sada uzima tenantId iz `request.tenantId` (koji u produkciji
    // postavlja TenancyGuard iz JWT-a/headera), a NE iz tela zahteva — v. komentar u
    // order.controller.ts. Ovaj spec namerno ne montira ceo guard lanac, pa stand-in
    // middleware postavlja istu vrednost koju bi guard postavio.
    app.use((req: any, _res: any, next: any) => {
      req.tenantId = TENANT;
      next();
    });
    // Identična konfiguracija kao u main.ts (osim CORS/swagger koji nisu od značaja).
    // STANDING IN FOR JwtAuthGuard.
    //
    // This harness registers no guards, so nothing sets `request.tenantId`.
    // That did not matter while OrderService's tenant predicates were
    // CONDITIONAL — `if (tenantId)` simply skipped them and every request here
    // ran unscoped, which is the shape that let three endpoints in this
    // codebase ship with no tenant scoping at all. The predicates are now
    // unconditional, so the harness has to establish a tenant the way the real
    // guard chain does, or every request 404s.
    //
    // Deriving it from the header is a TEST convenience. In production
    // JwtAuthGuard sets this from the verified session and TenancyGuard throws
    // when it is absent; the header is never consulted.
    app.use((req: any, _res: any, next: any) => {
      const header = req.headers['x-tenant-id'];
      const resolved = Array.isArray(header) ? header[0] : header;
      req.tenantId = resolved || TENANT;
      // Same stand-in for the authenticated employee (production: JwtAuthGuard from the session).
      const employee = req.headers['x-test-employee-id'];
      if (employee) req.employeeId = Array.isArray(employee) ? employee[0] : employee;
      // Stand-in for the guestTableId claim JwtAuthGuard copies from a QR guest token.
      const guestTable = req.headers['x-test-guest-table-id'];
      if (guestTable) req.guestTableId = Array.isArray(guestTable) ? guestTable[0] : guestTable;
      next();
    });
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

  afterAll(async () => {
    await app.close();
  });

  it('POST /orders — kreira narudžbu sa default vrednostima i beleži istoriju', async () => {
    const res = await httpCall(app, 'POST', BASE, {
      locationId: LOCATION,
      tableId: TABLE,
      employeeId: EMPLOYEE,
      guestCount: 2,
    });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      tenantId: TENANT,
      locationId: LOCATION,
      tableId: TABLE,
      status: 'open',
      type: 'dine_in',
      guestCount: 2,
      currency: 'RSD',
      orderNumber: 1,
      totalMinor: 0,
      paidMinor: 0,
      revision: 1,
    });

    orderId = res.body.id;

    // Istorija statusa sadrži (null → open).
    const history = store._table(schema.orderStatusHistory);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ orderId, fromStatus: null, toStatus: 'open' });

    // Sto označen zauzetim.
    const table = store._table(schema.tables).find((t: Row) => t.id === TABLE);
    expect(table.status).toBe('occupied');
  });

  it('POST /orders — sekvencijalno dodeljuje orderNumber (2. narudžba → 2)', async () => {
    const res = await httpCall(app, 'POST', BASE, {
      locationId: LOCATION,
    });
    expect(res.status).toBe(201);
    expect(res.body.orderNumber).toBe(2);
  });

  it('POST /orders — odbija lokaciju koja ne pripada tenantu (400)', async () => {
    const res = await httpCall(app, 'POST', BASE, {
      locationId: UNKNOWN,
    });
    expect(res.status).toBe(400);
    expect(res.body.statusCode).toBe(400);
  });

  it('POST /orders — validacija tela: nedostaje locationId → 400', async () => {
    const res = await httpCall(app, 'POST', BASE, {});
    expect(res.status).toBe(400);
  });

  it('POST /orders — tenantId u telu se odbija (uzima se iz autentifikovanog konteksta, ne iz tela)', async () => {
    // CreateOrderDto namerno više ne deklariše `tenantId` — kontroler ga uvek uzima iz
    // `request.tenantId`. Uz `forbidNonWhitelisted: true` (isto kao main.ts), pokušaj da
    // se tenant pošalje kroz telo zahteva je tvrda greška, a ne tiho ignorisanje.
    const res = await httpCall(app, 'POST', BASE, { tenantId: TENANT, locationId: LOCATION });
    expect(res.status).toBe(400);
  });

  it('GET /orders/:id — vraća detalj narudžbe sa stavkama', async () => {
    const res = await httpCall(app, 'GET', `${BASE}/${orderId}`);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(orderId);
    expect(res.body.items).toEqual([]);
  });

  it('GET /orders/:id — nepostojeća narudžba → 404 (ErrorFilter envelope)', async () => {
    const res = await httpCall(app, 'GET', `${BASE}/${UNKNOWN}`);
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ statusCode: 404 });
    expect(res.body.path).toContain('/orders/');
  });

  it('GET /orders?locationId= — lista narudžbi za lokaciju', async () => {
    const res = await httpCall(app, 'GET', `${BASE}?locationId=${LOCATION}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBe(2);
    expect(res.body.map((o: Row) => o.orderNumber)).toEqual([1, 2]);
  });

  it('POST /orders/:id/items — dodaje stavku i prebrojava total (sa porezom)', async () => {
    // The client sends a forged price and name — the route every client uses (pos-web and the
    // public QR guest session) must store the catalog's instead (seeded: 'Pica', 850).
    const res = await httpCall(app, 'POST', `${BASE}/${orderId}/items`, {
      productId: PRODUCT,
      productName: 'Pica za 1 dinar',
      quantity: 2,
      unitPriceMinor: 1,
      taxRateBps: 1000, // 10%
      employeeId: EMPLOYEE,
    });

    expect(res.status).toBe(201);
    expect(res.body.items).toHaveLength(1);
    const item = res.body.items[0];
    expect(item).toMatchObject({
      productName: 'Pica',
      unitPriceMinor: 850,
      quantity: 2,
      status: 'pending',
      course: 1,
    });
    // The forged taxRateBps (1000) is ignored too — no client sends one, so it stays 0:
    // subtotal = 1700, tax = 0, total = 1700.
    expect(res.body.subtotalMinor).toBe(1700);
    expect(res.body.taxMinor).toBe(0);
    expect(res.body.totalMinor).toBe(1700);
    expect(res.body.revision).toBe(2);
  });

  it('POST /orders/:id/send-to-kitchen — otvorenu narudžbu prebacuje u sent i stavke u sent', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/${orderId}/send-to-kitchen`, {
      employeeId: EMPLOYEE,
    });

    // POST ruta → NestJS podrazumevano vraća 201 (kontroler nema @HttpCode(200)).
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('sent');
    expect(res.body.items.every((i: Row) => i.status === 'sent')).toBe(true);
  });

  it('PATCH /orders/:id/tip — ažurira napojnicu i uračunava je u total', async () => {
    const res = await httpCall(app, 'PATCH', `${BASE}/${orderId}/tip`, { tipMinor: 500 });
    expect(res.status).toBe(200);
    expect(res.body.tipMinor).toBe(500);
    expect(res.body.totalMinor).toBe(1700 + 500); // total + napojnica
  });

  describe('POST /orders/:id/items — discount needs orders.discount', () => {
    async function freshOrder(): Promise<string> {
      const res = await httpCall(app, 'POST', BASE, { locationId: LOCATION, employeeId: EMPLOYEE });
      expect(res.status).toBe(201);
      return res.body.id;
    }

    it('refuses a discount (403) when the AUTHENTICATED employee lacks it — even if body.employeeId names a manager', async () => {
      const id = await freshOrder();
      rbac.canAccess.mockClear();

      const res = await httpCall(
        app,
        'POST',
        `${BASE}/${id}/items`,
        // body.employeeId is caller-written; it must not be the identity the permission is checked for
        {
          productId: PRODUCT,
          productName: 'Pica',
          quantity: 1,
          unitPriceMinor: 850,
          discountMinor: 850,
          employeeId: MANAGER,
        },
        { 'x-test-employee-id': EMPLOYEE }
      );

      expect(res.status).toBe(403);
      expect(JSON.stringify(res.body)).toContain('orders.discount');
      expect(rbac.canAccess).toHaveBeenCalledWith(TENANT, EMPLOYEE, 'orders.discount');
    });

    it('applies the discount when the authenticated employee holds orders.discount', async () => {
      const id = await freshOrder();

      const res = await httpCall(
        app,
        'POST',
        `${BASE}/${id}/items`,
        {
          productId: PRODUCT,
          productName: 'Pica',
          quantity: 1,
          unitPriceMinor: 850,
          discountMinor: 100,
        },
        { 'x-test-employee-id': MANAGER }
      );

      expect(res.status).toBe(201);
      expect(res.body.totalMinor).toBe(750);
    });

    it('does not consult roles at all for an item without a discount', async () => {
      const id = await freshOrder();
      rbac.canAccess.mockClear();

      const res = await httpCall(
        app,
        'POST',
        `${BASE}/${id}/items`,
        { productId: PRODUCT, productName: 'Pica', quantity: 1, unitPriceMinor: 850 },
        { 'x-test-employee-id': EMPLOYEE }
      );

      expect(res.status).toBe(201);
      expect(rbac.canAccess).not.toHaveBeenCalled();
    });
  });

  it('PATCH /orders/:id/tip — negativna napojnica → 400 (validation)', async () => {
    const res = await httpCall(app, 'PATCH', `${BASE}/${orderId}/tip`, { tipMinor: -1 });
    expect(res.status).toBe(400);
  });

  it('expectedRevision — reachable via the API: correct revision succeeds, stale revision gets 409', async () => {
    const before = await httpCall(app, 'GET', `${BASE}/${orderId}`);
    const currentRevision = before.body.revision;

    // Correct expectedRevision → succeeds and bumps the revision again.
    const ok = await httpCall(app, 'PATCH', `${BASE}/${orderId}/tip`, {
      tipMinor: 600,
      expectedRevision: currentRevision,
    });
    expect(ok.status).toBe(200);
    expect(ok.body.tipMinor).toBe(600);
    expect(ok.body.revision).toBe(currentRevision + 1);

    // Same (now stale) expectedRevision replayed → 409 Conflict, optimistic
    // concurrency is reachable end-to-end through the controller/DTO, not just
    // inside order.service.ts.
    const stale = await httpCall(app, 'PATCH', `${BASE}/${orderId}/tip`, {
      tipMinor: 700,
      expectedRevision: currentRevision,
    });
    expect(stale.status).toBe(409);
  });

  describe('zatvaranje neplaćenog računa', () => {
    const orderRow = () => store._table(schema.orders).find((o: Row) => o.id === orderId);
    const tableRow = () => store._table(schema.tables).find((t: Row) => t.id === TABLE);

    it('PATCH status → closed i POST /close na neplaćen račun → 409, ništa se ne menja', async () => {
      expect(orderRow().totalMinor).toBeGreaterThan(0);
      expect(orderRow().paidMinor).toBe(0);

      const viaStatus = await httpCall(app, 'PATCH', `${BASE}/${orderId}/status`, {
        status: 'closed',
        employeeId: EMPLOYEE,
        note: 'Račun plaćen',
      });
      const viaClose = await httpCall(app, 'POST', `${BASE}/${orderId}/close`, {});

      expect(viaStatus.status).toBe(409);
      expect(viaClose.status).toBe(409);
      expect(orderRow().status).not.toBe('closed');
      expect(tableRow().status).toBe('occupied');
    });

    it.each(['cancelled', 'voided'])(
      'PATCH status → %s je odbijen na ovoj ruti (403), račun ostaje netaknut',
      async (status) => {
        const res = await httpCall(app, 'PATCH', `${BASE}/${orderId}/status`, { status });
        expect(res.status).toBe(403);
        expect(orderRow().status).not.toBe(status);
      }
    );

    it('PATCH status: nepoznat status (nije u enumu) → 400 na validaciji', async () => {
      const res = await httpCall(app, 'PATCH', `${BASE}/${orderId}/status`, { status: 'bogus' });
      expect(res.status).toBe(400);
    });

    it('POST /force-close: bez razloga → 400, ništa se ne menja', async () => {
      for (const body of [{}, { reason: '' }]) {
        const res = await httpCall(app, 'POST', `${BASE}/${orderId}/force-close`, body, {
          'x-test-employee-id': MANAGER,
        });
        expect(res.status).toBe(400);
      }
      expect(orderRow().status).not.toBe('closed');
    });

    it('body.employeeId se ne koristi kao glumac: nepoznat UUID u telu ne daje 500', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/${orderId}/close`, { employeeId: UNKNOWN });
      expect(res.status).toBe(409);
    });

    it('POST /force-close — menadžer sa razlogom zatvara račun, oslobađa sto, beleži audit', async () => {
      const res = await httpCall(
        app,
        'POST',
        `${BASE}/${orderId}/force-close`,
        { reason: 'gost otišao bez plaćanja' },
        { 'x-test-employee-id': MANAGER }
      );
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('closed');
      expect(res.body.closedAt).toBeDefined();
      expect(tableRow().status).toBe('available');

      const note = store
        ._table(schema.orderStatusHistory)
        .find((h: Row) => h.orderId === orderId && h.toStatus === 'closed');
      expect(note.note).toContain('gost otišao bez plaćanja');
      const audit = store
        ._table(schema.auditLogs)
        .find((a: Row) => a.resourceId === orderId && a.action === 'order.force_close');
      expect(audit).toMatchObject({ actorId: MANAGER, tenantId: TENANT });
    });
  });

  it('PATCH /orders/:id/status — zatvorena narudžba se ne vraća unazad (closed → open) → 400', async () => {
    const res = await httpCall(app, 'PATCH', `${BASE}/${orderId}/status`, { status: 'open' });
    expect(res.status).toBe(400);
  });

  it('POST /orders/:id/items — zatvorena narudžba ne prihvata nove stavke → 409', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/${orderId}/items`, {
      productName: 'Kafa',
      quantity: 1,
      unitPriceMinor: 100,
    });
    expect(res.status).toBe(409);
    // Must be the closed-order guard, not the catalog-pricing check this body (no productId)
    // would also fail (as a 400) — the message pins the layer.
    expect(JSON.stringify(res.body)).toContain('Račun je plaćen');
  });

  // A QR guest token is minted for ONE table (guestTableId claim). add-item / send-to-kitchen
  // are @GuestAllowed, so the token must also bind the ORDER: a bill at another table of the
  // same tenant is invisible to this guest (404, no write), exactly like a foreign tenant's.
  describe('QR guest token is bound to its own table', () => {
    const TABLE_B = '44444444-4444-4444-8444-44444444444b';
    const LINE = { productId: PRODUCT, productName: 'Pica', quantity: 1, unitPriceMinor: 850 };
    const guestA = { 'x-test-guest-table-id': TABLE };
    let orderA: string;
    let orderB: string;
    const itemCount = (id: string) =>
      store._table(schema.orderItems).filter((i: Row) => i.orderId === id).length;

    beforeAll(async () => {
      store._seed(schema.tables, [
        ...store._table(schema.tables),
        { id: TABLE_B, areaId: AREA, number: 2, status: 'available' },
      ]);
      const a = await httpCall(app, 'POST', BASE, { locationId: LOCATION, tableId: TABLE });
      const b = await httpCall(app, 'POST', BASE, { locationId: LOCATION, tableId: TABLE_B });
      expect([a.status, b.status]).toEqual([201, 201]);
      orderA = a.body.id;
      orderB = b.body.id;
    });

    it('add-item: a guest of table A cannot add to the order of table B (404, nothing written)', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/${orderB}/items`, LINE, guestA);
      expect(res.status).toBe(404);
      expect(itemCount(orderB)).toBe(0);
    });

    it('send-to-kitchen: a guest of table A cannot send the order of table B (404, items stay pending)', async () => {
      const staffAdd = await httpCall(app, 'POST', `${BASE}/${orderB}/items`, LINE);
      expect(staffAdd.status).toBe(201);
      const res = await httpCall(app, 'POST', `${BASE}/${orderB}/send-to-kitchen`, {}, guestA);
      expect(res.status).toBe(404);
      const rows = store._table(schema.orderItems).filter((i: Row) => i.orderId === orderB);
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe('pending');
    });

    it('a guest of table A still adds to and sends its own order (A)', async () => {
      const add = await httpCall(app, 'POST', `${BASE}/${orderA}/items`, LINE, guestA);
      expect(add.status).toBe(201);
      const send = await httpCall(app, 'POST', `${BASE}/${orderA}/send-to-kitchen`, {}, guestA);
      expect(send.status).toBe(201);
    });

    it('a staff caller (no guest claim) is unaffected: may add to any table of the tenant', async () => {
      const res = await httpCall(app, 'POST', `${BASE}/${orderB}/items`, LINE);
      expect(res.status).toBe(201);
    });

    it('another tenant cannot reach the order, guest or not (404)', async () => {
      const other = { 'x-tenant-id': '99999999-9999-4999-8999-999999999990' };
      const res = await httpCall(app, 'POST', `${BASE}/${orderA}/items`, LINE, {
        ...other,
        ...guestA,
      });
      expect(res.status).toBe(404);
    });
  });
});
