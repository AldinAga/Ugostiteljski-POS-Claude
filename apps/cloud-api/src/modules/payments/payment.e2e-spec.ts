/**
 * Payments — e2e (integration) spec.
 *
 * Exercita PRAVI NestJS app (AppModule) — DI, ValidationPipe, globalni
 * ErrorFilter i PaymentController — ali sa in-memory bazom koja zamenjuje
 * Drizzle (DRIZZLE_DB / DATABASE_CONNECTION), tako da ne postoji zavisnost
 * od stvarnog PostgreSQL servera.
 *
 * In-memory store implementira Drizzle query-builder interfejs dovoljno da
 * pokrije sve oblike upita koje PaymentService koristi:
 *   - insert(table).values(x)[.returning()]
 *   - update(table).set(x).where(cond)[.returning()]
 *   - select().from(table).where(cond)[.orderBy().limit().offset()]
 *   - select({ proj }).from(table).where(cond)   // count(), MAX(), plain columns
 *   - db.transaction(cb)
 *
 * Predikati (eq/and) se tumače čitanjem `queryChunks` drizzle SQL objekta.
 * Za razliku od unit spec-a, store je DATA-driven (nije mock-ovan sekvencno),
 * pa redosled poziva u servisu nije bitan.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RbacService } from '../auth/rbac.service';
import { Test } from '@nestjs/testing';
import * as http from 'http';
import { and as drizzleAnd, eq as drizzleEq, is, Table } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { PaymentsModule } from './payments.module';
import { PaymentService } from './payment.service';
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
const EMPLOYEE = '77777777-7777-4777-8777-777777777777';
/** Validan v4 UUID koji NIJE u in-memory bazi (za negativne slučajeve). */
const UNKNOWN = '88888888-8888-4888-8888-888888888888';
const ORDER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; // biće delimično pa u potpunosti plaćen
const ORDER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'; // gotovinski capture + kasa
const ORDER_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; // ostaje otvoren, za popust

// ---------------------------------------------------------------------------
// Drizzle SQL predikat parser (eq / and / isNull / in)
// ---------------------------------------------------------------------------
function isStringChunk(c: any): boolean {
  return !!c && typeof c === 'object' && Array.isArray(c.value);
}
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

/**
 * JS ime svojstva za drizzle Column. `col.name` je IME KOLONE u bazi
 * (npr. `cash_session_id`), dok redovi (i rezultat query-ja) koriste camelCase
 * JS ključ (npr. `cashSessionId`). Pronalazimo ga kroz tablicu čiji je column član.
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

/** Da li je vrednost projekcije plain drizzle Column (a ne SQL/agregat)? */
function isPlainColumn(v: any): boolean {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof v.name === 'string' &&
    !!v.table &&
    !Array.isArray(v.queryChunks)
  );
}

interface Constraint {
  col: string;
  op: 'eq' | 'isNull' | 'in' | 'ne' | 'notIn' | 'sumLte' | 'notExists';
  values: any[];
  /** For 'sumLte' / 'notExists': the raw `sql` node, evaluated in matchRow. */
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
 * Raw numeric comparison guards (`paid + n <= total`, `paid >= total`,
 * `paid > 0`): columns/literals on each side of the operator are summed; a
 * number written into the SQL text itself counts too.
 */
function evalSumLte(row: Row, node: any): boolean {
  let lhs = 0;
  let rhs: number | null = null;
  let op: string | null = null;
  const add = (v: number) => {
    if (op === null) lhs += v;
    else rhs = (rhs ?? 0) + v;
  };
  for (const chunk of node.queryChunks) {
    if (isStringChunk(chunk)) {
      const text = chunk.value.join('');
      const m = /(<=|>=|<>|<|>)/.exec(text);
      if (m && op === null) {
        op = m[1];
        const lit = /^\s*(-?\d+)/.exec(text.slice(m.index + m[1].length));
        if (lit) add(Number(lit[1]));
      }
      continue;
    }
    if (isColumnChunk(chunk)) add(Number(row[jsColumnName(chunk)] ?? 0));
    else if (isParamChunk(chunk)) add(Number(chunk.value));
    else if (typeof chunk === 'number') add(chunk);
  }
  if (rhs === null) return false;
  switch (op) {
    case '<=':
      return lhs <= rhs;
    case '>=':
      return lhs >= rhs;
    case '<':
      return lhs < rhs;
    case '>':
      return lhs > rhs;
    default:
      return lhs !== rhs;
  }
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
    // Raw `sql` claim predicates (`<>` literal, `a + n <= b`) — taught explicitly,
    // since an untaught predicate here silently matches nothing.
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
      out.push({ col: '', op: 'sumLte', values: [], node });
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
  if (c.op === 'sumLte') return evalSumLte(row, c.node);
  if (c.op === 'notExists') return evalNotExists(c.node);
  const actual = row[c.col];
  if (c.op === 'ne') return actual !== c.values[0];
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

  /**
   * Vrednost `sql`-parametra ugrađenog direktno u `sql`...`` template (za razliku od
   * `eq()`-uslova, čiji parametri su umotani u `Param` — vidi `isParamChunk`). Obični JS
   * literali interpolovani direktno u `sql` template (npr. `amountMinor` u
   * `sql`${orders.paidMinor} + ${amountMinor}``) se pojavljuju kao goli brojevi/stringovi u
   * `queryChunks`, bez ikakvog omotača.
   */
  function isRawLiteralChunk(c: any): boolean {
    return isParamChunk(c) || typeof c === 'number' || typeof c === 'string';
  }
  function rawLiteralValue(c: any): any {
    return isParamChunk(c) ? c.value : c;
  }
  /**
   * Izračunava jednostavan `sql`${col} +/- ${literal}`` izraz nad TRENUTNOM vrednošću reda —
   * isto kao što bi to uradio pravi `UPDATE ... SET x = x + $1` u Postgres-u (čita vrednost u
   * trenutku pisanja, ne iz nekog ranijeg snapshot-a). Ovo je ono što `applyPaidToOrder` (atomic
   * increment fix) i `bumpRevision`-stil (+1) izrazi zahtevaju od ovog in-memory store-a.
   */
  function evalSqlExpr(row: Row, expr: any): number {
    let acc: number | null = null;
    let pendingOp: '+' | '-' = '+';
    for (const chunk of expr.queryChunks) {
      if (isColumnChunk(chunk)) {
        const val = Number(row[jsColumnName(chunk)] ?? 0);
        acc = acc === null ? val : pendingOp === '-' ? acc - val : acc + val;
      } else if (isRawLiteralChunk(chunk)) {
        const val = Number(rawLiteralValue(chunk));
        acc = acc === null ? val : pendingOp === '-' ? acc - val : acc + val;
      } else if (isStringChunk(chunk)) {
        const text = chunk.value.join('');
        if (text.includes('-')) pendingOp = '-';
        else if (text.includes('+')) pendingOp = '+';
      }
    }
    return acc ?? 0;
  }

  const applySet = (row: Row, fields: Record<string, any>): void => {
    for (const [k, v] of Object.entries(fields)) {
      if (
        v &&
        typeof v === 'object' &&
        typeof (v as any).getSQL === 'function' &&
        Array.isArray((v as any).queryChunks)
      ) {
        row[k] = evalSqlExpr(row, v);
      } else {
        row[k] = v;
      }
    }
  };

  /**
   * Projekcija redova. Podržava:
   *   - count() → ukupan broj odabranih redova
   *   - MAX(<col>) → max brojčane vrednosti
   *   - plain drizzle Column → vrednost kolone iz trenutnog reda
   *   - literal (konstanta) → vrednost kako jeste
   */
  const projectRows = (rows: Row[], projection?: any): Row[] => {
    if (!projection) return rows;
    return rows.map((r) => {
      const out: Row = {};
      for (const [k, v] of Object.entries(projection)) {
        if (
          v &&
          typeof v === 'object' &&
          typeof (v as any).getSQL === 'function' &&
          Array.isArray((v as any).queryChunks)
        ) {
          const text = sqlText(v);
          if (/\bcount\s*\(/i.test(text)) out[k] = rows.length;
          else if (/MAX\s*\(/i.test(text)) {
            const col = colOf(v);
            out[k] = rows.length ? Math.max(...rows.map((x) => Number(x[col ?? ''] ?? 0))) : 0;
          } else out[k] = 0;
        } else if (isPlainColumn(v)) {
          out[k] = r[jsColumnName(v)];
        } else {
          out[k] = v;
        }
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
    // `.for('update')` (the table row lock in releaseTableIfNoOpenBill): one shared store and
    // no concurrency, so nothing to block on -- the locking is proven in the Postgres tier.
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

    // Drizzle relational-query API. PaymentService.assertLocationBelongsToTenant
    // ga koristi za proveru referencijalnog integriteta (lokacija mora pripadati
    // tenantu) pre upisa plaćanja/kase. `where` callback dobija prave drizzle
    // kolone i prave `and`/`eq`, pa rezultujući uslov prolazi kroz istu
    // collectConstraints/matchRow mašineriju kao `.where()` iznad — stvarna
    // tenant-scoped provera nad seed-ovanim redovima, ne stub koji uvek prolazi.
    query: {
      locations: {
        findFirst: async ({ where }: { where: (fields: any, ops: any) => any }) => {
          const cond = where(schema.locations, { and: drizzleAnd, eq: drizzleEq });
          return matching(schema.locations, cond)[0];
        },
      },
    },
  };

  return store;
}

function seedStore(store: any): void {
  store._seed(schema.locations, [{ id: LOCATION, tenantId: TENANT, code: 'LOC1' }]);
  store._seed(schema.areas, [{ id: AREA, locationId: LOCATION, name: 'Sala' }]);
  // Sto je zauzet jer ORDER_A sedi na njemu (realno stanje kada je narudžba otvorena).
  store._seed(schema.tables, [{ id: TABLE, areaId: AREA, number: 1, status: 'occupied' }]);
  store._seed(schema.orders, [
    {
      id: ORDER_A,
      tenantId: TENANT,
      locationId: LOCATION,
      tableId: TABLE,
      status: 'open',
      type: 'dine_in',
      orderNumber: 1,
      currency: 'RSD',
      subtotalMinor: 5000,
      taxMinor: 0,
      discountMinor: 0,
      tipMinor: 0,
      totalMinor: 5000,
      paidMinor: 0,
    },
    {
      id: ORDER_B,
      tenantId: TENANT,
      locationId: LOCATION,
      status: 'open',
      type: 'dine_in',
      orderNumber: 2,
      currency: 'RSD',
      subtotalMinor: 3000,
      taxMinor: 0,
      discountMinor: 0,
      tipMinor: 0,
      totalMinor: 3000,
      paidMinor: 0,
    },
    {
      id: ORDER_C,
      tenantId: TENANT,
      locationId: LOCATION,
      status: 'open',
      type: 'dine_in',
      orderNumber: 3,
      currency: 'RSD',
      subtotalMinor: 4000,
      taxMinor: 0,
      discountMinor: 0,
      tipMinor: 0,
      totalMinor: 4000,
      paidMinor: 0,
    },
  ]);
  store._seed(schema.orderItems, []);
  store._seed(schema.paymentMethods, []);
  store._seed(schema.payments, []);
  store._seed(schema.paymentAllocations, []);
  store._seed(schema.cashSessions, []);
  store._seed(schema.cashMovements, []);
  store._seed(schema.discounts, []);
}

// ---------------------------------------------------------------------------
// HTTP helper (bez supertest zavisnosti)
// ---------------------------------------------------------------------------
function httpCall(
  app: INestApplication,
  method: string,
  path: string,
  body?: unknown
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
describe('Payments — e2e (pravi app + in-memory baza)', () => {
  let app: INestApplication;
  let store: any;

  let methodId: string; // kreiran kroz POST /payments/methods
  let sessionId: string; // kreiran kroz POST /payments/cash-sessions
  let cardPaymentId: string;

  const BASE = '/api/v1/payments';

  beforeAll(async () => {
    store = createStore();
    seedStore(store);

    const moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule, PaymentsModule],
      providers: [{ provide: APP_FILTER, useClass: ErrorFilter }],
    })
      .overrideProvider(DRIZZLE_DB)
      .useValue(store)
      .overrideProvider(DATABASE_CONNECTION)
      .useValue(store)
      .compile();

    app = moduleRef.createNestApplication();
    // PaymentController sada uzima tenantId iz `request.tenantId` (koji u produkciji
    // postavlja TenancyGuard iz JWT-a/headera), a NE iz tela zahteva. Ovaj spec namerno
    // ne montira ceo guard lanac, pa stand-in middleware postavlja istu vrednost.
    app.use((req: any, _res: any, next: any) => {
      req.tenantId = TENANT;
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

  // -------------------------------------------------------------------------
  // Payment methods
  // -------------------------------------------------------------------------
  it('POST /payments/methods — kreira način plaćanja sa zadatim vrednostima', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/methods`, {
      tenantId: TENANT,
      code: 'CARD',
      name: 'Kartica',
      type: 'card',
      requiresReference: true,
      displayOrder: 1,
      settings: { processor: 'CCAvenue' },
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      tenantId: TENANT,
      code: 'CARD',
      name: 'Kartica',
      type: 'card',
      isActive: true,
      requiresReference: true,
      displayOrder: 1,
    });
    expect(res.body.settings).toMatchObject({ processor: 'CCAvenue' });
    methodId = res.body.id;
  });

  it('POST /payments/methods — primenjuje podrazumevane vrednosti (type cash, active)', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/methods`, {
      tenantId: TENANT,
      code: 'CASH',
      name: 'Gotovina',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      code: 'CASH',
      type: 'cash',
      isActive: true,
      requiresReference: false,
      displayOrder: 0,
    });
  });

  it('POST /payments/methods — dupli (tenantId, code) → 400', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/methods`, {
      tenantId: TENANT,
      code: 'CARD',
      name: 'Kartica duplo',
    });
    expect(res.status).toBe(400);
    expect(res.body.statusCode).toBe(400);
    expect(res.body.message).toContain('CARD');
  });

  it('POST /payments/methods — validacija tela: nedostaje code → 400', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/methods`, { tenantId: TENANT, name: 'X' });
    expect(res.status).toBe(400);
  });

  it('GET /payments/methods — lista načina plaćanja (sortirano), tenant iz autentifikacije', async () => {
    // ListPaymentMethodsDto no longer carries tenantId — the route takes it
    // from request.tenantId (the stand-in middleware above), not the query
    // string. forbidNonWhitelisted would reject a request that still sent it.
    const res = await httpCall(app, 'GET', `${BASE}/methods`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body).toHaveLength(2);
    // Store nema pravo sortiranje (orderBy je no-op); proveravamo skup kodova.
    expect(res.body.map((m: Row) => m.code).sort()).toEqual(['CARD', 'CASH']);
    const card = res.body.find((m: Row) => m.code === 'CARD');
    expect(card.displayOrder).toBe(1);
  });

  // -------------------------------------------------------------------------
  // Payments — capture / list / find
  // -------------------------------------------------------------------------
  it('POST /payments — evidencija (delimična, kartica) bez dodavanja gotovine', async () => {
    const res = await httpCall(app, 'POST', BASE, {
      tenantId: TENANT,
      locationId: LOCATION,
      orderId: ORDER_A,
      paymentMethodId: methodId,
      methodType: 'card',
      amountMinor: 2000,
      reference: 'TXN-001',
      employeeId: EMPLOYEE,
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      orderId: ORDER_A,
      paymentMethodId: methodId,
      methodType: 'card',
      status: 'captured',
      amountMinor: 2000,
      tipMinor: 0,
      currency: 'RSD',
      reference: 'TXN-001',
    });
    expect(res.body.allocations).toHaveLength(1);
    expect(res.body.allocations[0]).toMatchObject({ orderId: ORDER_A, amountMinor: 2000 });
    cardPaymentId = res.body.id;

    // Narudžba delimično plaćena, i dalje open; sto zauzet.
    const order = store._table(schema.orders).find((o: Row) => o.id === ORDER_A);
    expect(order.paidMinor).toBe(2000);
    expect(order.status).toBe('open');
    const table = store._table(schema.tables).find((t: Row) => t.id === TABLE);
    expect(table.status).toBe('occupied');

    // Kartica ne pravi kretanja u kasi.
    expect(store._table(schema.cashMovements)).toHaveLength(0);
  });

  it('GET /payments/:id — vraća detalj plaćanja sa alokacijama', async () => {
    const res = await httpCall(app, 'GET', `${BASE}/${cardPaymentId}`);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(cardPaymentId);
    expect(res.body.amountMinor).toBe(2000);
    expect(res.body.allocations).toHaveLength(1);
  });

  it('GET /payments?locationId= — listira plaćanja sa paginacijom', async () => {
    const res = await httpCall(app, 'GET', `${BASE}?locationId=${LOCATION}&orderId=${ORDER_A}`);
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].id).toBe(cardPaymentId);
    expect(res.body.total).toBe(1);
    expect(res.body.page).toBe(1);
    expect(res.body.pageSize).toBe(50);
    expect(res.body.pageCount).toBe(1);
  });

  it('POST /payments — iznos manji ili jednak nuli → 400', async () => {
    const res = await httpCall(app, 'POST', BASE, {
      tenantId: TENANT,
      locationId: LOCATION,
      orderId: ORDER_B,
      amountMinor: 0,
    });
    expect(res.status).toBe(400);
  });

  it('POST /payments — negativan iznos → 400 (validation)', async () => {
    const res = await httpCall(app, 'POST', BASE, {
      tenantId: TENANT,
      locationId: LOCATION,
      orderId: ORDER_B,
      amountMinor: -5,
    });
    expect(res.status).toBe(400);
  });

  it('POST /payments — nepostojeća narudžba → 404 (ErrorFilter envelope)', async () => {
    const res = await httpCall(app, 'POST', BASE, {
      tenantId: TENANT,
      locationId: LOCATION,
      orderId: UNKNOWN,
      amountMinor: 100,
    });
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ statusCode: 404 });
    expect(res.body.path).toContain('/payments');
  });

  it('POST /payments — validacija tela: nevalidan UUID orderId → 400', async () => {
    const res = await httpCall(app, 'POST', BASE, {
      tenantId: TENANT,
      locationId: LOCATION,
      orderId: 'nije-uuid',
      amountMinor: 100,
    });
    expect(res.status).toBe(400);
  });

  it('POST /payments — puna uplata (sa napojnicom) zatvara narudžbu i oslobađa sto', async () => {
    const res = await httpCall(app, 'POST', BASE, {
      tenantId: TENANT,
      locationId: LOCATION,
      orderId: ORDER_A,
      methodType: 'card',
      amountMinor: 3000,
      tipMinor: 500,
    });
    expect(res.status).toBe(201);
    expect(res.body.tipMinor).toBe(500);

    // paidMinor = 2000 + 3000 = 5000 >= totalMinor 5000 → zatvoreno, sto slobodan.
    const order = store._table(schema.orders).find((o: Row) => o.id === ORDER_A);
    expect(order.paidMinor).toBe(5000);
    expect(order.tipMinor).toBe(500);
    expect(order.status).toBe('closed');
    expect(order.closedAt).toBeInstanceOf(Date);

    const table = store._table(schema.tables).find((t: Row) => t.id === TABLE);
    expect(table.status).toBe('available');
  });

  it('GET /payments/:id — nepostojeće plaćanje → 404', async () => {
    const res = await httpCall(app, 'GET', `${BASE}/${UNKNOWN}`);
    expect(res.status).toBe(404);
    expect(res.body.statusCode).toBe(404);
  });

  it('GET /payments — validacija: nedostaje locationId → 400', async () => {
    const res = await httpCall(app, 'GET', BASE);
    expect(res.status).toBe(400);
  });

  // -------------------------------------------------------------------------
  // Cash sessions & movements
  // -------------------------------------------------------------------------
  it('POST /payments/cash-sessions — otvara kasu i kreira open_float kretanje', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/cash-sessions`, {
      tenantId: TENANT,
      locationId: LOCATION,
      employeeId: EMPLOYEE,
      openingFloatMinor: 1000,
      note: 'Jutarnja smena',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      status: 'open',
      openingFloatMinor: 1000,
      currency: 'RSD',
    });
    sessionId = res.body.id;

    const movements = store._table(schema.cashMovements);
    expect(movements).toHaveLength(1);
    expect(movements[0]).toMatchObject({
      cashSessionId: sessionId,
      type: 'open_float',
      amountMinor: 1000,
    });
  });

  it('POST /payments — gotovinska uplata vezana za kasu kreira sale kretanje', async () => {
    const res = await httpCall(app, 'POST', BASE, {
      tenantId: TENANT,
      locationId: LOCATION,
      orderId: ORDER_B,
      methodType: 'cash',
      cashSessionId: sessionId,
      amountMinor: 3000,
      employeeId: EMPLOYEE,
    });
    expect(res.status).toBe(201);

    const movements = store._table(schema.cashMovements);
    const sale = movements.find((m: Row) => m.type === 'sale');
    expect(sale).toMatchObject({ cashSessionId: sessionId, type: 'sale', amountMinor: 3000 });
    expect(sale.paymentId).toBe(res.body.id);

    // 3000 >= totalMinor 3000 → narudžba zatvorena.
    const order = store._table(schema.orders).find((o: Row) => o.id === ORDER_B);
    expect(order.status).toBe('closed');
  });

  it('POST /payments — kartica sa cashSessionId NE kreira kretanje u kasi', async () => {
    const before = store._table(schema.cashMovements).length;
    const res = await httpCall(app, 'POST', BASE, {
      tenantId: TENANT,
      locationId: LOCATION,
      orderId: ORDER_C,
      methodType: 'card',
      cashSessionId: sessionId,
      amountMinor: 100,
    });
    expect(res.status).toBe(201);
    expect(store._table(schema.cashMovements)).toHaveLength(before);
  });

  it('GET /payments/cash-sessions?locationId= — listira kase', async () => {
    const res = await httpCall(app, 'GET', `${BASE}/cash-sessions?locationId=${LOCATION}`);
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].id).toBe(sessionId);
    expect(res.body.total).toBe(1);
  });

  it('POST /payments/cash-sessions/:id/movements — ručno pay_out kretanje', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/cash-sessions/${sessionId}/movements`, {
      type: 'pay_out',
      amountMinor: 200,
      note: 'Nabavka sitnina',
      employeeId: EMPLOYEE,
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ type: 'pay_out', amountMinor: 200, cashSessionId: sessionId });
  });

  it('POST /payments/cash-sessions/:id/close — zatvara kasu i računa variance', async () => {
    // expected = float 1000 + sale 3000 - pay_out 200 = 3800
    const res = await httpCall(app, 'POST', `${BASE}/cash-sessions/${sessionId}/close`, {
      closingCountMinor: 3800,
      employeeId: EMPLOYEE,
      note: 'Zaključak smene',
    });
    // POST ruta → NestJS podrazumevano vraća 201 (kontroler nema @HttpCode(200)).
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      status: 'closed',
      expectedCashMinor: 3800,
      varianceMinor: 0,
    });
    expect(res.body.closedAt).toBeDefined();
  });

  it('POST /payments/cash-sessions/:id/close — već zatvorena kasa → 400', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/cash-sessions/${sessionId}/close`, {
      closingCountMinor: 3800,
    });
    expect(res.status).toBe(400);
  });

  it('POST /payments/cash-sessions/:id/reconcile — usaglašava zatvorenu kasu', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/cash-sessions/${sessionId}/reconcile`);
    expect(res.status).toBe(201); // POST → 201 (nema @HttpCode)
    expect(res.body.status).toBe('reconciled');
  });

  it('GET /payments/cash-sessions/:id/movements — listira kretanja kase', async () => {
    const res = await httpCall(app, 'GET', `${BASE}/cash-sessions/${sessionId}/movements`);
    expect(res.status).toBe(200);
    const types = res.body.items.map((m: Row) => m.type).sort();
    expect(types).toEqual(['close_count', 'open_float', 'pay_out', 'sale']);
    expect(res.body.total).toBe(4);
  });

  it('POST /payments/cash-sessions/:id/movements — nepostojeća kasa → 404', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/cash-sessions/${UNKNOWN}/movements`, {
      type: 'pay_in',
      amountMinor: 100,
    });
    expect(res.status).toBe(404);
  });

  // -------------------------------------------------------------------------
  // Discounts
  // -------------------------------------------------------------------------
  it('POST /payments/discounts — procentualni popust na narudžbu', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/discounts`, {
      tenantId: TENANT,
      orderId: ORDER_C,
      name: 'Studentski',
      percentBps: 2500, // 25% od subtotal 4000 → 1000
      employeeId: EMPLOYEE,
      reason: 'Promocija',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: 'Studentski', percentBps: 2500, appliedMinor: 1000 });
  });

  it('POST /payments/discounts — fiksni popust vezan samo za stavku', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/discounts`, {
      tenantId: TENANT,
      orderItemId: '99999999-9999-4999-8999-999999999999',
      name: 'Fiksni popust',
      amountMinor: 500,
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ appliedMinor: 500, amountMinor: 500 });
  });

  it('POST /payments/discounts — bez orderId ni orderItemId → 400', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/discounts`, { tenantId: TENANT, name: 'X' });
    expect(res.status).toBe(400);
    expect(res.body.statusCode).toBe(400);
  });

  it('POST /payments/discounts — nevalidan percentBps (> 10000) → 400', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/discounts`, {
      tenantId: TENANT,
      orderId: ORDER_C,
      name: 'X',
      percentBps: 10001,
    });
    expect(res.status).toBe(400);
  });

  it('POST /payments/discounts — negativan fiksni iznos → 400', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/discounts`, {
      tenantId: TENANT,
      orderId: ORDER_C,
      name: 'X',
      amountMinor: -1,
    });
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// POST /payments/:id/void — with the REAL PermissionGuard mounted (the suite
// above deliberately runs without the guard chain). RbacService is stubbed per
// test so the 403 can only come from the route's own @RequirePermission.
// ---------------------------------------------------------------------------
describe('Payments — POST /payments/:id/void (PermissionGuard mounted)', () => {
  let app: INestApplication;
  let store: any;
  const granted = new Set<string>();
  const BASE = '/api/v1/payments';

  beforeAll(async () => {
    store = createStore();
    seedStore(store);
    store._seed(schema.auditLogs, []);

    const moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule, PaymentsModule],
      providers: [
        { provide: APP_FILTER, useClass: ErrorFilter },
        {
          provide: RbacService,
          useValue: {
            canAccess: jest.fn(async (_t: string, _e: string, p: string) => granted.has(p)),
          },
        },
        { provide: APP_GUARD, useClass: PermissionGuard },
      ],
    })
      .overrideProvider(DRIZZLE_DB)
      .useValue(store)
      .overrideProvider(DATABASE_CONNECTION)
      .useValue(store)
      .compile();

    app = moduleRef.createNestApplication();
    // Stand-in for TenancyGuard + JwtAuthGuard: the authenticated principal.
    app.use((req: any, _res: any, next: any) => {
      req.tenantId = TENANT;
      req.employeeId = EMPLOYEE;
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

  beforeEach(() => granted.clear());

  async function capture(orderId: string, amountMinor: number): Promise<string> {
    granted.add('payments.create');
    const res = await httpCall(app, 'POST', BASE, {
      tenantId: TENANT,
      locationId: LOCATION,
      orderId,
      amountMinor,
      methodType: 'card',
    });
    granted.delete('payments.create');
    expect(res.status).toBe(201);
    return res.body.id;
  }

  it('without payments.void → 403 and the payment stays captured', async () => {
    const id = await capture(ORDER_C, 1000);
    granted.add('payments.create'); // taking payments is NOT enough to void them
    const res = await httpCall(app, 'POST', `${BASE}/${id}/void`, { reason: 'Greška' });
    expect(res.status).toBe(403);
    expect(store._table(schema.payments).find((p: Row) => p.id === id).status).toBe('captured');
  });

  it('with payments.void → 200 voided, audited under the principal; a repeat is an idempotent 200', async () => {
    const id = await capture(ORDER_C, 500);
    granted.add('payments.void');
    const res = await httpCall(app, 'POST', `${BASE}/${id}/void`, { reason: 'Greška' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id, status: 'voided' });
    const again = await httpCall(app, 'POST', `${BASE}/${id}/void`, {});
    expect(again.status).toBe(200);
    expect(again.body.status).toBe('voided');
    const audits = store
      ._table(schema.auditLogs)
      .filter((a: Row) => a.resourceId === id && a.action === 'payment.voided');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorId: EMPLOYEE, metadata: { reason: 'Greška' } });
  });

  it('after the order closed → 409 with a Serbian message', async () => {
    const id = await capture(ORDER_B, 3000); // pays ORDER_B in full → closed
    granted.add('payments.void');
    const res = await httpCall(app, 'POST', `${BASE}/${id}/void`, {});
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain('Narudžba je zatvorena');
  });

  // This store has no transaction rollback, so "no payment row survives" is
  // proven on the Postgres tier (split-payment.postgres.spec.ts); here the
  // harness's evaluation of the claim guard and the HTTP mapping are pinned.
  it('POST /payments — overpayment → 409 with the Serbian message', async () => {
    granted.add('payments.create');
    const res = await httpCall(app, 'POST', BASE, {
      tenantId: TENANT,
      locationId: LOCATION,
      orderId: ORDER_A, // total 5000, nothing paid in this store
      amountMinor: 5001,
      methodType: 'card',
    });
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain('Iznos premašuje preostali dug');
    const order = store._table(schema.orders).find((o: Row) => o.id === ORDER_A);
    expect(order.paidMinor).toBe(0);
  });

  it('POST /payments — a body enforceRemaining is rejected (only offline sync may overpay)', async () => {
    granted.add('payments.create');
    const res = await httpCall(app, 'POST', BASE, {
      tenantId: TENANT,
      locationId: LOCATION,
      orderId: ORDER_A,
      amountMinor: 100,
      methodType: 'card',
      enforceRemaining: false,
    });
    expect(res.status).toBe(400);
  });

  it('rejects an employeeId in the body (the actor comes from the principal)', async () => {
    const id = await capture(ORDER_C, 100);
    granted.add('payments.void');
    const res = await httpCall(app, 'POST', `${BASE}/${id}/void`, { employeeId: UNKNOWN });
    expect(res.status).toBe(400);
  });

  // The SQL of the summary is proven on the Postgres tier; here: the route
  // exists (not swallowed by GET /:id), needs payments.view, and scopes by the
  // AUTHENTICATED tenant — the one thing the service-level test cannot show.
  describe('GET /payments/cash-sessions/:id/summary', () => {
    const SESSION = '00000000-0000-4000-8000-00000000c5e5';
    const summary = {
      expectedCashMinor: 7000,
      cashSalesMinor: 6000,
      cardSalesMinor: 4000,
      cardPaymentCount: 1,
    };
    let spy: jest.SpyInstance;

    beforeEach(() => {
      spy = jest.spyOn(app.get(PaymentService), 'getCashSessionSummary').mockResolvedValue(summary);
    });
    afterEach(() => spy.mockRestore());

    it('without payments.view → 403 and the service is never asked', async () => {
      const res = await httpCall(app, 'GET', `${BASE}/cash-sessions/${SESSION}/summary`);
      expect(res.status).toBe(403);
      expect(spy).not.toHaveBeenCalled();
    });

    it('with payments.view → 200, scoped by the principal tenant', async () => {
      granted.add('payments.view');
      const res = await httpCall(app, 'GET', `${BASE}/cash-sessions/${SESSION}/summary`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(summary);
      expect(spy).toHaveBeenCalledWith(SESSION, TENANT);
    });
  });
});
