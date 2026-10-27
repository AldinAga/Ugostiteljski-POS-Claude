/**
 * KDS — e2e (integration) spec.
 *
 * Exercita PRAVI NestJS app (KdsModule) — DI, ValidationPipe, globalni
 * ErrorFilter i KdsController — ali sa in-memory bazom koja zamenjuje Drizzle
 * (DRIZZLE_DB / DATABASE_CONNECTION), tako da ne postoji zavisnost od stvarnog
 * PostgreSQL servera.
 *
 * In-memory store implementira Drizzle query-builder interfejs dovoljno da
 * pokrije sve oblike upita koje KdsService koristi:
 *   - insert(table).values(x)[.returning()]
 *   - update(table).set(x).where(cond)[.returning()]
 *   - select().from(table).where(cond)[.orderBy().limit().offset()]
 *   - db.transaction(cb)
 *   - db.query.locations.findFirst(...)  (assertLocationBelongsToTenant)
 *
 * getBoard/bumpItem sada čitaju/pišu `production_tickets`/
 * `production_ticket_items` (FAZA 3 §10-20 — ProductionTicket domen), NE
 * `order_items.status` direktno; ti redovi se seed-uju u `seedStore` niže,
 * ne mockuju se po testu.
 *
 * Predikati (eq/and) se tumače čitanjem `queryChunks` drizzle SQL objekta.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { WsAdapter } from '@nestjs/platform-ws';
import * as http from 'http';
import * as schema from '../../database/schema';
import { KdsModule } from './kds.module';
import { ConfigModule } from '@nestjs/config';
import { MetricsModule } from '../metrics/metrics.module';
import { StorageModule } from '../storage/storage.module';
import { DatabaseModule, DRIZZLE_DB, DATABASE_CONNECTION } from '../../database/database.module';
import { ErrorFilter } from '../../common/filters/error.filter';

type Row = Record<string, any>;
type HTTPRes = { status: number; body: any };

// ---------------------------------------------------------------------------
// Identifikatori seed-a (validni v4 UUID — DTO koristi @IsUUID())
// ---------------------------------------------------------------------------
const TENANT = '11111111-1111-4111-8111-111111111111';
/** The tenant an unauthenticated-looking test request is treated as. */
const DEFAULT_TEST_TENANT = TENANT;
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222';
const LOCATION = '33333333-3333-4333-8333-333333333333';
const OTHER_LOCATION = '44444444-4444-4444-8444-444444444444';
const AREA = '55555555-5555-4555-8555-555555555555';
const TABLE = '66666666-6666-4666-8666-666666666666';
const EMPLOYEE = '77777777-7777-4777-8777-777777777777';
const STATION = '88888888-8888-4888-8888-888888888888';
const STATION_OTHER_LOC = '99999999-9999-4999-8999-999999999999';
const ORDER_SENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORDER_IN_PROGRESS = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORDER_CLOSED = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ORDER_OTHER_TENANT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ITEM_SENT = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const ITEM_PREPARING = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const ITEM_READY = '10101010-1010-4010-8010-101010101010';
const MODIFIER = '12121212-1212-4122-8212-121212121212';
const UNKNOWN = '13131313-1313-4133-8313-131313131313';
const TICKET_SENT = '14141414-1414-4144-8414-141414141414';
const TICKET_ITEM_SENT = '15151515-1515-4155-8515-151515151515';
const TICKET_ITEM_PREPARING = '16161616-1616-4166-8616-161616161616';
const TICKET_ITEM_READY = '17171717-1717-4177-8717-171717171717';

// ---------------------------------------------------------------------------
// Drizzle SQL predikat parser (eq / and / in)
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
  op: 'eq' | 'isNull' | 'in';
  values: any[];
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
  const actual = row[c.col];
  if (c.op === 'isNull') return actual == null;
  if (c.op === 'in') return c.values.some((v) => v === actual);
  return c.values.length > 0 && c.values[0] === actual;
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

  const applySet = (row: Row, fields: Record<string, any>): void => {
    for (const [k, v] of Object.entries(fields)) {
      if (v && typeof v === 'object' && typeof (v as any).getSQL === 'function') {
        // sql`<col> + 1` (npr. bumpRevision) — povećaj trenutnu brojčanu vrednost.
        row[k] = (Number(row[k]) || 0) + 1;
      } else {
        row[k] = v;
      }
    }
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

    select: () => ({
      from: (table: any) => {
        let joined: any = null;
        const chain: any = {
          innerJoin: (joinTable: any) => {
            joined = joinTable;
            return chain;
          },
          where: (cond: any) => {
            if (!joined) return selectResult(matching(table, cond));
            // Join: filtriraj redove osnovne tabele tako što se svaki proveri
            // protiv pridružene tabele (orderItems.orderId → orders.id) na
            // spojenom (merged) redu.
            const cs = collectConstraints(cond);
            const base = data.get(table) ?? [];
            const jrows = data.get(joined) ?? [];
            const filtered = base.filter((r) => {
              const jr = jrows.find((x) => x.id === r.orderId);
              if (!jr) return false;
              // Osnovna tabela (stavka) ima prednost nad pridruženom (narudžbom)
              // u slučaju zajedničkih kolona (npr. `status`, `id`).
              const merged = { ...jr, ...r };
              return cs.every((c) => matchRow(merged, c));
            });
            return selectResult(filtered);
          },
        };
        return chain;
      },
    }),

    query: {
      locations: { findFirst: jest.fn() },
      orders: { findMany: jest.fn().mockResolvedValue([]) },
    },
  };

  return store;
}

function seedStore(store: any): void {
  const past = new Date(Date.now() - 5 * 60 * 1000); // 5 min unazad
  store._seed(schema.locations, [
    { id: LOCATION, tenantId: TENANT, code: 'LOC1' },
    { id: OTHER_LOCATION, tenantId: TENANT, code: 'LOC2' },
  ]);
  store._seed(schema.areas, [{ id: AREA, locationId: LOCATION, name: 'Sala' }]);
  store._seed(schema.tables, [
    { id: TABLE, areaId: AREA, number: 1, name: 'Sto 3', status: 'occupied' },
  ]);
  store._seed(schema.kitchenStations, [
    {
      id: STATION,
      tenantId: TENANT,
      locationId: LOCATION,
      code: 'Kitchen',
      name: 'Kuhinja',
      displayOrder: 1,
      settings: {},
      isActive: true,
    },
    {
      id: STATION_OTHER_LOC,
      tenantId: TENANT,
      locationId: OTHER_LOCATION,
      code: 'Grill',
      name: 'Roštilj',
      displayOrder: 2,
      settings: {},
      isActive: true,
    },
  ]);
  store._seed(schema.orders, [
    {
      id: ORDER_SENT,
      tenantId: TENANT,
      locationId: LOCATION,
      tableId: TABLE,
      areaId: AREA,
      status: 'sent',
      type: 'dine_in',
      orderNumber: 1,
      guestCount: 4,
      revision: 3,
      openedAt: past,
    },
    {
      id: ORDER_IN_PROGRESS,
      tenantId: TENANT,
      locationId: LOCATION,
      status: 'in_progress',
      type: 'dine_in',
      orderNumber: 2,
      guestCount: 2,
      revision: 1,
      openedAt: past,
    },
    {
      id: ORDER_CLOSED,
      tenantId: TENANT,
      locationId: LOCATION,
      status: 'closed',
      type: 'dine_in',
      orderNumber: 3,
      guestCount: 1,
      revision: 1,
      openedAt: past,
    },
    {
      id: ORDER_OTHER_TENANT,
      tenantId: OTHER_TENANT,
      locationId: LOCATION,
      status: 'sent',
      type: 'dine_in',
      orderNumber: 4,
      guestCount: 1,
      revision: 1,
      openedAt: past,
    },
  ]);
  store._seed(schema.orderItems, [
    {
      id: ITEM_SENT,
      orderId: ORDER_SENT,
      productName: 'Pica Margarita',
      quantity: 1,
      status: 'sent',
      kitchenStation: 'Kitchen',
      course: 1,
      displayOrder: 1,
      sentAt: past,
      createdAt: past,
    },
    {
      id: ITEM_PREPARING,
      orderId: ORDER_SENT,
      productName: 'Pica Kaprićoza',
      quantity: 1,
      status: 'preparing',
      kitchenStation: 'Kitchen',
      course: 2,
      displayOrder: 2,
      sentAt: past,
      createdAt: past,
    },
    {
      id: ITEM_READY,
      orderId: ORDER_SENT,
      productName: 'Pasta',
      quantity: 1,
      status: 'ready',
      kitchenStation: 'Kitchen',
      course: 1,
      displayOrder: 3,
      sentAt: past,
      createdAt: past,
    },
  ]);
  store._seed(schema.orderItemModifiers, [
    {
      id: MODIFIER,
      orderItemId: ITEM_SENT,
      name: 'Extra kačkavalj',
      priceDeltaMinor: 15000,
      quantity: 1,
    },
  ]);
  store._seed(schema.orderStatusHistory, []);

  // ProductionTicket/ProductionTicketItem — KDS-facing izvor istine za board
  // i bump (FAZA 3 §10-20). Jedan ticket za ORDER_SENT na STATION, sa po
  // jednim item-om za svaku od tri postojeće order_items stavke — statusi
  // se poklapaju 1:1 sa starim order_items.status vrednostima
  // ('sent' → interno 'queued', 'preparing'/'ready' isto ime).
  store._seed(schema.productionTickets, [
    {
      id: TICKET_SENT,
      tenantId: TENANT,
      locationId: LOCATION,
      stationId: STATION,
      sourceOrderId: ORDER_SENT,
      sourceOrderNumber: 1,
      sourceRoundId: '18181818-1818-4188-8818-181818181818',
      orderTypeSnapshot: 'dine_in',
      tableId: TABLE,
      tableDisplayNameSnapshot: 'Sto 3',
      operatorId: null,
      priority: 'normal',
      status: 'preparing',
      sentAt: past,
      firstStartedAt: past,
      readyAt: null,
      completedAt: null,
      version: 1,
      createdAt: past,
      updatedAt: past,
    },
  ]);
  store._seed(schema.productionTicketItems, [
    {
      id: TICKET_ITEM_SENT,
      productionTicketId: TICKET_SENT,
      sourceOrderItemId: ITEM_SENT,
      catalogItemId: null,
      nameSnapshot: 'Pica Margarita',
      variantNameSnapshot: null,
      quantitySnapshot: 1,
      modifierSnapshot: [{ name: 'Extra kačkavalj', priceDeltaMinor: 15000, quantity: 1 }],
      noteSnapshot: null,
      seatNumberSnapshot: null,
      courseSnapshot: 1,
      displayOrderSnapshot: 1,
      status: 'queued',
      queuedAt: past,
      startedAt: null,
      readyAt: null,
      completedAt: null,
      cancelledAt: null,
      version: 1,
      createdAt: past,
      updatedAt: past,
    },
    {
      id: TICKET_ITEM_PREPARING,
      productionTicketId: TICKET_SENT,
      sourceOrderItemId: ITEM_PREPARING,
      catalogItemId: null,
      nameSnapshot: 'Pica Kaprićoza',
      variantNameSnapshot: null,
      quantitySnapshot: 1,
      modifierSnapshot: [],
      noteSnapshot: null,
      seatNumberSnapshot: null,
      courseSnapshot: 2,
      displayOrderSnapshot: 2,
      status: 'preparing',
      queuedAt: past,
      startedAt: past,
      readyAt: null,
      completedAt: null,
      cancelledAt: null,
      version: 1,
      createdAt: past,
      updatedAt: past,
    },
    {
      id: TICKET_ITEM_READY,
      productionTicketId: TICKET_SENT,
      sourceOrderItemId: ITEM_READY,
      catalogItemId: null,
      nameSnapshot: 'Pasta',
      variantNameSnapshot: null,
      quantitySnapshot: 1,
      modifierSnapshot: [],
      noteSnapshot: null,
      seatNumberSnapshot: null,
      courseSnapshot: 1,
      displayOrderSnapshot: 3,
      status: 'ready',
      queuedAt: past,
      startedAt: past,
      readyAt: past,
      completedAt: null,
      cancelledAt: null,
      version: 1,
      createdAt: past,
      updatedAt: past,
    },
  ]);
}

// ---------------------------------------------------------------------------
// HTTP helper (bez supertest zavisnosti)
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
describe('KDS — e2e (pravi app + in-memory baza)', () => {
  let app: INestApplication;
  let store: any;

  const BASE = '/api/v1/kds';

  beforeAll(async () => {
    store = createStore();
    seedStore(store);
    store.query.locations.findFirst.mockResolvedValue({ id: LOCATION, tenantId: TENANT });

    const moduleRef = await Test.createTestingModule({
      imports: [
        DatabaseModule,
        ConfigModule.forRoot({ isGlobal: true }),
        MetricsModule,
        StorageModule,
        KdsModule,
      ],
      providers: [{ provide: APP_FILTER, useClass: ErrorFilter }],
    })
      .overrideProvider(DRIZZLE_DB)
      .useValue(store)
      .overrideProvider(DATABASE_CONNECTION)
      .useValue(store)
      .compile();

    app = moduleRef.createNestApplication();
    // KdsModule now also registers KdsGateway (real-time board push); Nest
    // needs an explicit WS adapter or it defaults to socket.io, which isn't
    // installed in this repo (kds-web speaks plain WebSocket, see kds.gateway.ts).
    app.useWebSocketAdapter(new WsAdapter(app));
    // STANDING IN FOR JwtAuthGuard.
    //
    // This harness registers no guards, so nothing sets `request.tenantId` —
    // and until KdsController was fixed, nothing needed to: the controller read
    // the tenant straight off the `x-tenant-id` header, which is exactly the
    // defect these specs could not see. The controller now reads the
    // authenticated request, so the harness has to establish one.
    //
    // Deriving it from the header is a TEST convenience — it is how these specs
    // already identify the caller. In production the header is never consulted;
    // JwtAuthGuard sets this from the verified session and TenancyGuard throws
    // when it is absent.
    app.use((req: any, _res: any, next: any) => {
      // Defaulting when the header is absent models the real chain, where
      // TenancyGuard throws on an unauthenticated request long before a handler
      // runs — so "no tenant" is not a state these routes can be reached in.
      // Before the controller fix, several specs here sent no header and passed;
      // those were exercising the unscoped path and calling it correct.
      const header = req.headers['x-tenant-id'];
      const resolved = Array.isArray(header) ? header[0] : header;
      req.tenantId = resolved || DEFAULT_TEST_TENANT;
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
  // Stanice
  // -------------------------------------------------------------------------
  it('GET /kds/stations — lista aktivnih stanica za lokaciju', async () => {
    const res = await httpCall(app, 'GET', `${BASE}/stations?locationId=${LOCATION}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({
      id: STATION,
      code: 'Kitchen',
      name: 'Kuhinja',
      isActive: true,
    });
  });

  it('GET /kds/stations — validacija: nedostaje locationId → 400', async () => {
    const res = await httpCall(app, 'GET', `${BASE}/stations`);
    expect(res.status).toBe(400);
    expect(res.body.statusCode).toBe(400);
  });

  it('POST /kds/stations — kreira stanicu sa podrazumevanim vrednostima', async () => {
    const res = await httpCall(
      app,
      'POST',
      `${BASE}/stations`,
      {
        locationId: LOCATION,
        code: 'Sushi',
        name: 'Sushi bar',
      },
      { 'x-tenant-id': TENANT }
    );
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      locationId: LOCATION,
      tenantId: TENANT,
      code: 'Sushi',
      name: 'Sushi bar',
      isActive: true,
      displayOrder: 0,
      settings: {},
    });
    expect(res.body.id).toBeDefined();
  });

  it('POST /kds/stations — lokacija koja ne pripada tenantu → 400', async () => {
    store.query.locations.findFirst.mockResolvedValueOnce(undefined);
    const res = await httpCall(app, 'POST', `${BASE}/stations`, {
      locationId: OTHER_LOCATION,
      code: 'Bad',
      name: 'Bad',
    });
    expect(res.status).toBe(400);
    expect(res.body.statusCode).toBe(400);
  });

  it('POST /kds/stations — validacija tela: nedostaje code → 400', async () => {
    const res = await httpCall(app, 'POST', `${BASE}/stations`, {
      locationId: LOCATION,
      name: 'X',
    });
    expect(res.status).toBe(400);
  });

  it('PATCH /kds/stations/:id — ažurira stanicu', async () => {
    // Targetujemo STATION_OTHER_LOC kako STATION (koji koristi board test) ostane netaknut.
    const res = await httpCall(app, 'PATCH', `${BASE}/stations/${STATION_OTHER_LOC}`, {
      name: 'Glavni roštilj',
      isActive: false,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: STATION_OTHER_LOC,
      name: 'Glavni roštilj',
      isActive: false,
    });
  });

  it('PATCH /kds/stations/:id — nepoznata stanica → 404', async () => {
    const res = await httpCall(app, 'PATCH', `${BASE}/stations/${UNKNOWN}`, { name: 'X' });
    expect(res.status).toBe(404);
    expect(res.body.statusCode).toBe(404);
  });

  // -------------------------------------------------------------------------
  // Board
  // -------------------------------------------------------------------------
  it('GET /kds/board — vraća aktivne narudžbe sa stavkama na stanici (čita ProductionTicket/Item, ne order_items)', async () => {
    const res = await httpCall(
      app,
      'GET',
      `${BASE}/board?locationId=${LOCATION}&stationId=${STATION}`
    );
    expect(res.status).toBe(200);
    expect(res.body.station).toMatchObject({ id: STATION, code: 'Kitchen', name: 'Kuhinja' });
    expect(res.body.orders).toHaveLength(1);
    const o = res.body.orders[0];
    expect(o).toMatchObject({
      orderId: ORDER_SENT,
      tableName: 'Sto 3',
      areaName: 'Sala',
      status: 'sent',
    });
    expect(typeof o.elapsedSeconds).toBe('number');
    expect(o.elapsedSeconds).toBeGreaterThanOrEqual(0);

    // ITEM_SENT (ticket item 'queued' → board 'sent') i ITEM_PREPARING
    // ('preparing') su na board-u; ITEM_READY je već 'ready' → van board-a
    // (isto ponašanje kao staro order_items.status filtriranje).
    expect(o.items).toHaveLength(2);
    const sentItem = o.items.find((i: Row) => i.id === ITEM_SENT);
    expect(sentItem).toMatchObject({
      productName: 'Pica Margarita',
      status: 'sent',
      kitchenStation: 'Kitchen',
    });
    expect(sentItem.modifiers[0]).toMatchObject({
      name: 'Extra kačkavalj',
      priceDeltaMinor: 15000,
    });
    expect(typeof sentItem.elapsedSeconds).toBe('number');
    const preparingItem = o.items.find((i: Row) => i.id === ITEM_PREPARING);
    expect(preparingItem).toMatchObject({ productName: 'Pica Kaprićoza', status: 'preparing' });
    expect(o.items.some((i: Row) => i.id === ITEM_READY)).toBe(false);
  });

  it('GET /kds/board — stanica koja ne pripada lokaciji → 400', async () => {
    const res = await httpCall(
      app,
      'GET',
      `${BASE}/board?locationId=${LOCATION}&stationId=${STATION_OTHER_LOC}`
    );
    expect(res.status).toBe(400);
    expect(res.body.statusCode).toBe(400);
  });

  it('GET /kds/board — validacija: nedostaje stationId → 400', async () => {
    const res = await httpCall(app, 'GET', `${BASE}/board?locationId=${LOCATION}`);
    expect(res.status).toBe(400);
  });

  // -------------------------------------------------------------------------
  // Stavke (list + bump)
  // -------------------------------------------------------------------------
  it('GET /kds/items — listira stavke za lokaciju', async () => {
    const res = await httpCall(app, 'GET', `${BASE}/items?locationId=${LOCATION}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThanOrEqual(3);
    expect(res.body.map((i: Row) => i.id).sort()).toEqual(
      [ITEM_READY, ITEM_SENT, ITEM_PREPARING].sort()
    );
  });

  it('GET /kds/items — filtrira po statusu', async () => {
    const res = await httpCall(app, 'GET', `${BASE}/items?locationId=${LOCATION}&status=ready`);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].id).toBe(ITEM_READY);
  });

  it('GET /kds/items — validacija: nedostaje locationId → 400', async () => {
    const res = await httpCall(app, 'GET', `${BASE}/items`);
    expect(res.status).toBe(400);
  });

  it('PATCH /kds/items/:id/bump — sent → ready, beleži istoriju i povećava reviziju', async () => {
    // Kloniramo `before` jer store vraća referencu na živi red (mutira se nakon bump-a).
    const before = { ...store._table(schema.orders).find((o: Row) => o.id === ORDER_SENT)! };
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/items/${ITEM_SENT}/bump`,
      {
        orderId: ORDER_SENT,
        toStatus: 'ready',
        employeeId: EMPLOYEE,
      },
      { 'x-tenant-id': TENANT }
    );
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(ORDER_SENT);

    // Mirror na order_items (POS-facing vidljivost) — nepromenjeno.
    const item = store._table(schema.orderItems).find((i: Row) => i.id === ITEM_SENT);
    expect(item.status).toBe('ready');
    expect(item.readyAt).toBeInstanceOf(Date);

    // KDS-facing izvor istine: ProductionTicketItem stvarno promenio status
    // (ne samo order_items) — ovo je suština ove migracije.
    const ticketItem = store
      ._table(schema.productionTicketItems)
      .find((i: Row) => i.id === TICKET_ITEM_SENT);
    expect(ticketItem.status).toBe('ready');
    expect(ticketItem.readyAt).toBeInstanceOf(Date);

    const after = store._table(schema.orders).find((o: Row) => o.id === ORDER_SENT);
    expect(after.revision).toBe(before.revision + 1);

    const history = store._table(schema.orderStatusHistory);
    const bump = history.find((h: Row) => h.orderId === ORDER_SENT && h.note?.includes('KDS bump'));
    expect(bump).toMatchObject({ fromStatus: 'sent', toStatus: 'ready', employeeId: EMPLOYEE });
  });

  it('PATCH /kds/items/:id/bump — idempotentno: već ready → 200 bez izmene revizije', async () => {
    const before = store._table(schema.orders).find((o: Row) => o.id === ORDER_SENT);
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/items/${ITEM_READY}/bump`,
      {
        orderId: ORDER_SENT,
        toStatus: 'ready',
      },
      { 'x-tenant-id': TENANT }
    );
    expect(res.status).toBe(200);
    const after = store._table(schema.orders).find((o: Row) => o.id === ORDER_SENT);
    expect(after.revision).toBe(before.revision);
  });

  it('PATCH /kds/items/:id/bump — nedozvoljen prelazak (ready → preparing) → 400', async () => {
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/items/${ITEM_READY}/bump`,
      {
        orderId: ORDER_SENT,
        toStatus: 'preparing',
      },
      { 'x-tenant-id': TENANT }
    );
    expect(res.status).toBe(400);
    expect(res.body.statusCode).toBe(400);
  });

  it('PATCH /kds/items/:id/bump — kad sve stavke ticket-a postanu ready, status ticket-a se izvodi kao READY (FAZA 3 §20)', async () => {
    // U prethodnim testovima je ITEM_SENT već bump-ovan na 'ready', a
    // ITEM_READY je seed-ovan kao 'ready'. Bump-ujemo i poslednju
    // ('preparing') stavku ticket-a → sve tri stavke su sada ready.
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/items/${ITEM_PREPARING}/bump`,
      {
        orderId: ORDER_SENT,
        toStatus: 'ready',
      },
      { 'x-tenant-id': TENANT }
    );
    expect(res.status).toBe(200);

    const ticketItem = store
      ._table(schema.productionTicketItems)
      .find((i: Row) => i.id === TICKET_ITEM_PREPARING);
    expect(ticketItem.status).toBe('ready');

    const ticket = store._table(schema.productionTickets).find((t: Row) => t.id === TICKET_SENT);
    expect(ticket.status).toBe('ready');
    expect(ticket.readyAt).toBeInstanceOf(Date);
    expect(ticket.version).toBeGreaterThan(1);
  });

  // -------------------------------------------------------------------------
  // Recall (FAZA 3 §27) — ready → preparing, jedini izuzetak od "ready je dead end"
  // -------------------------------------------------------------------------
  it('GET /kds/board — ready stavka je vidljiva u readyItems (recall prozor) odmah pošto je bump-ovana', async () => {
    // TICKET_SENT je sada potpuno READY (prethodni test) — items ostaje
    // prazan (isto kao pre recall funkcionalnosti). ITEM_SENT/ITEM_PREPARING
    // su TEK bump-ovani na ready od strane OVOG test fajla (fresh readyAt) —
    // sigurno unutar RECALL_WINDOW_SECONDS — i treba da se pojave u
    // readyItems. ITEM_READY je seed-ovan sa readyAt ~5min pre početka CELOG
    // test fajla (namerno "davno gotovo" fixture za druge testove), pa mu
    // se ne garantuje da je unutar prozora u ovom trenutku — ne provera se.
    const res = await httpCall(
      app,
      'GET',
      `${BASE}/board?locationId=${LOCATION}&stationId=${STATION}`
    );
    expect(res.status).toBe(200);
    expect(res.body.orders).toHaveLength(1);
    const o = res.body.orders[0];
    expect(o.items).toHaveLength(0);
    const readyIds = o.readyItems.map((i: Row) => i.id);
    expect(readyIds).toContain(ITEM_SENT);
    expect(readyIds).toContain(ITEM_PREPARING);
    expect(o.readyItems.every((i: Row) => i.status === 'ready')).toBe(true);
  });

  it('PATCH /kds/items/:id/recall — odbija recall stavke koja nije ready', async () => {
    // U ovom trenutku SVE tri stavke ORDER_SENT-a su ready — koristimo
    // ORDER_IN_PROGRESS (koji nema ProductionTicketItem uopšte) da izazovemo
    // "nije pronađena" umesto "nije ready"; za "nije ready" bump-ujemo ka
    // nekom drugom itemu bi zahtevalo dodatni seed. Umesto toga, provera
    // "nije ready" se testira jedinično u kds.service.spec.ts (potpunije,
    // bez potrebe da se ovde ponovo kroji seed) — ovde samo provera 404.
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/items/${UNKNOWN}/recall`,
      {
        orderId: ORDER_SENT,
      },
      { 'x-tenant-id': TENANT }
    );
    expect(res.status).toBe(404);
  });

  it('PATCH /kds/items/:id/recall — ready → preparing: item se vraća na aktivni board, ticket nije više ready, revizija narudžbe rastе', async () => {
    // Kloniramo `before` (kao i original bump test iznad) — store vraća
    // referencu na živi red koji se mutira in-place, pa bez kopije
    // `before`/`after` bi bili isti objekat.
    const before = { ...store._table(schema.orders).find((o: Row) => o.id === ORDER_SENT)! };
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/items/${ITEM_SENT}/recall`,
      {
        orderId: ORDER_SENT,
        employeeId: EMPLOYEE,
        reason: 'pogrešan bump',
      },
      { 'x-tenant-id': TENANT }
    );
    expect(res.status).toBe(200);

    const ticketItem = store
      ._table(schema.productionTicketItems)
      .find((i: Row) => i.id === TICKET_ITEM_SENT);
    expect(ticketItem.status).toBe('preparing');
    expect(ticketItem.readyAt).toBeNull();
    expect(ticketItem.recalledAt).toBeInstanceOf(Date);
    expect(ticketItem.recallReason).toBe('pogrešan bump');
    expect(ticketItem.recallCount).toBe(1);

    // Mirror na order_items (POS-facing vidljivost).
    const orderItem = store._table(schema.orderItems).find((i: Row) => i.id === ITEM_SENT);
    expect(orderItem.status).toBe('preparing');
    expect(orderItem.readyAt).toBeNull();

    // Ticket nije više fully-ready (bar jedna stavka je opet preparing) —
    // un-terminated, readyAt obrisan (re-arms the exactly-once order:ready
    // detection for the NEXT genuine ready transition).
    const ticket = store._table(schema.productionTickets).find((t: Row) => t.id === TICKET_SENT);
    expect(ticket.status).not.toBe('ready');
    expect(ticket.readyAt).toBeNull();

    const after = store._table(schema.orders).find((o: Row) => o.id === ORDER_SENT);
    expect(after.revision).toBe(before.revision + 1);

    const history = store._table(schema.orderStatusHistory);
    const recall = history.find(
      (h: Row) => h.orderId === ORDER_SENT && h.note?.includes('KDS recall')
    );
    // Order-enum values: the history column is `order_status`, which has no 'preparing'
    // (test/postgres/kds-status-history.postgres.spec.ts pins this against real Postgres).
    expect(recall).toMatchObject({
      fromStatus: 'ready',
      toStatus: 'in_progress',
      employeeId: EMPLOYEE,
    });

    // Board-level: item je opet u `items` (aktivan), ne više u `readyItems`.
    const board = await httpCall(
      app,
      'GET',
      `${BASE}/board?locationId=${LOCATION}&stationId=${STATION}`
    );
    const orderRow = board.body.orders[0];
    expect(orderRow.items.map((i: Row) => i.id)).toContain(ITEM_SENT);
    expect(orderRow.readyItems.map((i: Row) => i.id)).not.toContain(ITEM_SENT);
  });

  it('PATCH /kds/items/:id/recall — re-bump nakon recall-a na ready radi normalno (exactly-once detekcija je re-arm-ovana, ne zaglavljena)', async () => {
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/items/${ITEM_SENT}/bump`,
      {
        orderId: ORDER_SENT,
        toStatus: 'ready',
      },
      { 'x-tenant-id': TENANT }
    );
    expect(res.status).toBe(200);

    const ticket = store._table(schema.productionTickets).find((t: Row) => t.id === TICKET_SENT);
    expect(ticket.status).toBe('ready');
    expect(ticket.readyAt).toBeInstanceOf(Date);
  });

  it('PATCH /kds/items/:id/recall — nedozvoljeno na zatvorenoj narudžbi → 400', async () => {
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/items/${ITEM_SENT}/recall`,
      {
        orderId: ORDER_CLOSED,
      },
      { 'x-tenant-id': TENANT }
    );
    expect(res.status).toBe(400);
  });

  it('PATCH /kds/items/:id/recall — narudžba drugog tenanta → 404 (tenant scoping)', async () => {
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/items/${ITEM_SENT}/recall`,
      {
        orderId: ORDER_OTHER_TENANT,
      },
      { 'x-tenant-id': TENANT }
    );
    expect(res.status).toBe(404);
  });

  it('PATCH /kds/items/:id/bump — zatvorena narudžba → 400', async () => {
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/items/${ITEM_SENT}/bump`,
      {
        orderId: ORDER_CLOSED,
        toStatus: 'ready',
      },
      { 'x-tenant-id': TENANT }
    );
    expect(res.status).toBe(400);
    expect(res.body.statusCode).toBe(400);
  });

  it('PATCH /kds/items/:id/bump — zastarela revizija (expectedRevision) → 409', async () => {
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/items/${ITEM_SENT}/bump`,
      {
        orderId: ORDER_SENT,
        toStatus: 'preparing',
        expectedRevision: 1, // stvarna revizija je već veća
      },
      { 'x-tenant-id': TENANT }
    );
    expect(res.status).toBe(409);
    expect(res.body.statusCode).toBe(409);
  });

  it('PATCH /kds/items/:id/bump — narudžba drugog tenanta → 404 (tenant scoping)', async () => {
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/items/${ITEM_SENT}/bump`,
      {
        orderId: ORDER_OTHER_TENANT,
        toStatus: 'ready',
      },
      { 'x-tenant-id': TENANT }
    );
    expect(res.status).toBe(404);
    expect(res.body.statusCode).toBe(404);
  });

  it('PATCH /kds/items/:id/bump — nepoznata stavka → 404', async () => {
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/items/${UNKNOWN}/bump`,
      {
        orderId: ORDER_SENT,
        toStatus: 'ready',
      },
      { 'x-tenant-id': TENANT }
    );
    expect(res.status).toBe(404);
    expect(res.body.statusCode).toBe(404);
  });

  it('PATCH /kds/items/:id/bump — validacija tela: nevalidan toStatus → 400', async () => {
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/items/${ITEM_SENT}/bump`,
      {
        orderId: ORDER_SENT,
        toStatus: 'done',
      },
      { 'x-tenant-id': TENANT }
    );
    expect(res.status).toBe(400);
  });

  it('PATCH /kds/items/:id/bump — validacija tela: nevalidan UUID orderId → 400', async () => {
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/items/${ITEM_SENT}/bump`,
      {
        orderId: 'nije-uuid',
        toStatus: 'ready',
      },
      { 'x-tenant-id': TENANT }
    );
    expect(res.status).toBe(400);
  });

  // -------------------------------------------------------------------------
  // Expo (FAZA 3 §52-56) — cross-station aggregation
  // -------------------------------------------------------------------------
  it('GET /kds/expo — validacija: nedostaje locationId → 400', async () => {
    const res = await httpCall(app, 'GET', `${BASE}/expo`);
    expect(res.status).toBe(400);
  });

  it('GET /kds/expo — ORDER_SENT je allReady:true jer je jedina njegova stanica (STATION) sada READY (posle prethodnih bump-ova)', async () => {
    // Prethodni bump testovi su doveli TICKET_SENT (jedini ticket za ORDER_SENT)
    // do statusa 'ready' — pa je Expo overall state za ovu narudžbu takođe READY.
    const res = await httpCall(app, 'GET', `${BASE}/expo?locationId=${LOCATION}`, undefined, {
      'x-tenant-id': TENANT,
    });
    expect(res.status).toBe(200);
    const order = res.body.orders.find((o: Row) => o.orderId === ORDER_SENT);
    expect(order).toBeDefined();
    expect(order.allReady).toBe(true);
    expect(order.overallState).toBe('READY');
    expect(order.stations).toHaveLength(1);
    expect(order.stations[0]).toMatchObject({ stationId: STATION, status: 'ready' });
  });

  it('GET /kds/expo — multi-station narudžba je allReady:false dok SVAKA stanica nije ready', async () => {
    const MULTI_ORDER = '19191919-1919-4199-8919-191919191919';
    const MULTI_TICKET_HOT = '20202020-2020-4200-8020-202020202020';
    const MULTI_TICKET_COLD = '21212121-2121-4211-8121-212121212121';
    const MULTI_STATION_COLD = '23232323-2323-4233-8323-232323232323';
    const past = new Date(Date.now() - 60_000);

    store._table(schema.orders).push({
      id: MULTI_ORDER,
      tenantId: TENANT,
      locationId: LOCATION,
      status: 'sent',
      type: 'dine_in',
      orderNumber: 9,
      guestCount: 2,
      revision: 1,
      openedAt: past,
    });
    store._table(schema.kitchenStations).push({
      id: MULTI_STATION_COLD,
      tenantId: TENANT,
      locationId: LOCATION,
      code: 'Cold',
      name: 'Hladna kuhinja',
      displayOrder: 3,
      settings: {},
      isActive: true,
    });
    store._table(schema.productionTickets).push(
      {
        id: MULTI_TICKET_HOT,
        tenantId: TENANT,
        locationId: LOCATION,
        stationId: STATION,
        sourceOrderId: MULTI_ORDER,
        sourceOrderNumber: 9,
        sourceRoundId: '24242424-2424-4244-8424-242424242424',
        orderTypeSnapshot: 'dine_in',
        tableId: null,
        tableDisplayNameSnapshot: null,
        operatorId: null,
        priority: 'normal',
        status: 'ready',
        sentAt: past,
        firstStartedAt: past,
        readyAt: past,
        completedAt: null,
        version: 1,
        createdAt: past,
        updatedAt: past,
      },
      {
        id: MULTI_TICKET_COLD,
        tenantId: TENANT,
        locationId: LOCATION,
        stationId: MULTI_STATION_COLD,
        sourceOrderId: MULTI_ORDER,
        sourceOrderNumber: 9,
        sourceRoundId: '25252525-2525-4255-8525-252525252525',
        orderTypeSnapshot: 'dine_in',
        tableId: null,
        tableDisplayNameSnapshot: null,
        operatorId: null,
        priority: 'normal',
        status: 'preparing',
        sentAt: past,
        firstStartedAt: past,
        readyAt: null,
        completedAt: null,
        version: 1,
        createdAt: past,
        updatedAt: past,
      }
    );

    const res = await httpCall(
      app,
      'GET',
      `${BASE}/expo?locationId=${LOCATION}&orderId=${MULTI_ORDER}`,
      undefined,
      { 'x-tenant-id': TENANT }
    );
    expect(res.status).toBe(200);
    expect(res.body.orders).toHaveLength(1);
    const order = res.body.orders[0];
    expect(order.allReady).toBe(false);
    expect(order.overallState).toBe('IN_PROGRESS');
    const hot = order.stations.find((s: Row) => s.stationId === STATION);
    const cold = order.stations.find((s: Row) => s.stationId === MULTI_STATION_COLD);
    expect(hot.status).toBe('ready');
    expect(cold.status).toBe('preparing');
  });
});
