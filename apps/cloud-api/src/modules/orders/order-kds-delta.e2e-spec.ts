import { LicenceStateService } from '../licence/licence-state.service';
/**
 * Orders → KDS delta events — e2e (integration) spec.
 *
 * Closes the "Cancel / change delta events" item from
 * docs/superpowers/specs/2026-08-18-production-ticket-model.md §10: this
 * verifies the FULL path — `OrderService.voidItem`/`updateItemQuantity`
 * (via the real `POST /api/v1/orders/:id/items/:itemId/void` and
 * `PATCH /api/v1/orders/:id/items/:itemId/quantity` HTTP endpoints) ->
 * `KdsEventsService` (shared singleton, see `orders.module.ts`) ->
 * `KdsGateway` -> a live `board:sync` WebSocket push to a subscribed KDS
 * client — not just that the DB rows changed.
 *
 * Boots a real Nest app with `OrdersModule` only. `OrdersModule` imports
 * `KdsModule` (to share `KdsEventsService` with `KdsGateway`), and Nest
 * registers every controller/gateway found anywhere in the module graph —
 * so `KdsController`/`KdsGateway` are live on this app too, without this
 * test module listing `KdsModule` itself.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { WsAdapter } from '@nestjs/platform-ws';
import * as http from 'http';
import { WebSocket } from 'ws';
import * as schema from '../../database/schema';
import { OrdersModule } from './orders.module';
import * as itemBalances from './item-balances';
import { ConfigModule } from '@nestjs/config';
import { MetricsModule } from '../metrics/metrics.module';
import { StorageModule } from '../storage/storage.module';
import { DatabaseModule, DRIZZLE_DB, DATABASE_CONNECTION } from '../../database/database.module';
import { ErrorFilter } from '../../common/filters/error.filter';
import { AuthTokenService } from '../auth/auth-token.service';
import { RbacService } from '../auth/rbac.service';

type Row = Record<string, any>;

const TENANT = '11111111-1111-4111-8111-111111111111';
const LOCATION = '22222222-2222-4222-8222-222222222222';
const STATION = '33333333-3333-4333-8333-333333333333';
const ORDER = '44444444-4444-4444-8444-444444444444';
const ITEM_A = '55555555-5555-4555-8555-555555555555';
const ITEM_B = '66666666-6666-4666-8666-666666666666';
const EMPLOYEE = '77777777-7777-4777-8777-777777777777';
const TICKET = '88888888-8888-4888-8888-888888888888';
const TICKET_ITEM_A = '99999999-9999-4999-8999-999999999999';
const TICKET_ITEM_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

// ---------------------------------------------------------------------------
// In-memory Drizzle-like store — same trimmed technique/predicate parser as
// kds.gateway.e2e-spec.ts (eq/and/isNull/inArray over queryChunks).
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
function isStringChunk(c: any): boolean {
  return !!c && typeof c === 'object' && Array.isArray(c.value);
}
function jsColumnName(col: any): string {
  const table = col?.table;
  if (table && typeof table === 'object') {
    for (const key of Object.keys(table)) if (table[key] === col) return key;
  }
  return col?.name;
}
interface Constraint {
  col: string;
  op: 'eq' | 'in' | 'isNull' | 'notIn';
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
      } else if (isColumnChunk(chunk)) col = jsColumnName(chunk);
      else if (isParamChunk(chunk)) values.push(chunk.value);
      else if (chunk && typeof chunk.getSQL === 'function' && chunk.constructor?.name === 'SQL')
        walk(chunk);
      else if (isStringChunk(chunk)) {
        const text = chunk.value.join('');
        if (/is null/i.test(text)) op = 'isNull';
        // `orderIsOpen()`: status NOT IN ('closed', …) with the literals inline. Without
        // this the claim on the order row never matched and every item change got 400.
        const notIn = /not in\s*\(([^)]*)\)/i.exec(text);
        if (notIn) {
          op = 'notIn';
          for (const lit of notIn[1].match(/'[^']*'/g) ?? []) values.push(lit.slice(1, -1));
        }
        // `status <> 'voided'` (voidItem's claim on the item row). Unparsed, it read as an
        // `eq` with no value and matched nothing, so every void 404'd.
        const ne = /<>\s*'([^']*)'/.exec(text);
        if (ne) {
          op = 'notIn';
          values.push(ne[1]);
        }
      }
    }
    if (col !== null) out.push({ col, op, values });
  }
}
function matchRow(row: Row, c: Constraint): boolean {
  if (c.op === 'isNull') return row[c.col] == null;
  if (c.op === 'notIn') return !c.values.includes(row[c.col]);
  if (c.op === 'in') return c.values.some((v) => v === row[c.col]);
  return c.values.length > 0 && c.values[0] === row[c.col];
}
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
      if (v && typeof v === 'object' && typeof (v as any).getSQL === 'function')
        row[k] = (Number(row[k]) || 0) + 1;
      else row[k] = v;
    }
  };
  const selectResult = (rows: Row[]): any => {
    const opts: { limit?: number } = {};
    const resolve = () => (opts.limit !== undefined ? rows.slice(0, opts.limit) : rows.slice());
    const p = Promise.resolve().then(resolve);
    const q: any = { then: p.then.bind(p), catch: p.catch.bind(p), finally: p.finally.bind(p) };
    q.limit = (n: number) => {
      opts.limit = n;
      return q;
    };
    q.offset = () => q;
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
      from: (table: any) => ({
        where: (cond: any) => selectResult(matching(table, cond)),
      }),
    }),
    query: {
      locations: { findFirst: jest.fn() },
      orders: { findMany: jest.fn().mockResolvedValue([]) },
    },
  };
  return store;
}

function seedStore(store: any): void {
  const past = new Date(Date.now() - 60_000);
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
  ]);
  store._seed(schema.orders, [
    {
      id: ORDER,
      tenantId: TENANT,
      locationId: LOCATION,
      tableId: null,
      status: 'sent',
      type: 'dine_in',
      orderNumber: 1,
      guestCount: 2,
      revision: 1,
      openedAt: past,
      subtotalMinor: 0,
      taxMinor: 0,
      discountMinor: 0,
      tipMinor: 0,
      totalMinor: 0,
      paidMinor: 0,
    },
  ]);
  store._seed(schema.orderItems, [
    {
      id: ITEM_A,
      orderId: ORDER,
      productName: 'Pica',
      quantity: 1,
      unitPriceMinor: 500,
      taxRateBps: 0,
      discountMinor: 0,
      lineTotalMinor: 500,
      status: 'sent',
      kitchenStation: 'Kitchen',
      course: 1,
      displayOrder: 1,
      sentAt: past,
      createdAt: past,
    },
    {
      id: ITEM_B,
      orderId: ORDER,
      productName: 'Salata',
      quantity: 1,
      unitPriceMinor: 300,
      taxRateBps: 0,
      discountMinor: 0,
      lineTotalMinor: 300,
      status: 'sent',
      kitchenStation: 'Kitchen',
      course: 1,
      displayOrder: 2,
      sentAt: past,
      createdAt: past,
    },
  ]);
  store._seed(schema.orderItemModifiers, []);
  store._seed(schema.orderStatusHistory, []);
  store._seed(schema.productionTickets, [
    {
      id: TICKET,
      tenantId: TENANT,
      locationId: LOCATION,
      stationId: STATION,
      sourceOrderId: ORDER,
      sourceOrderNumber: 1,
      sourceRoundId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      orderTypeSnapshot: 'dine_in',
      tableId: null,
      tableDisplayNameSnapshot: 'Sto 5',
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
      id: TICKET_ITEM_A,
      productionTicketId: TICKET,
      sourceOrderItemId: ITEM_A,
      catalogItemId: null,
      nameSnapshot: 'Pica',
      variantNameSnapshot: null,
      quantitySnapshot: 1,
      modifierSnapshot: [],
      noteSnapshot: null,
      seatNumberSnapshot: null,
      courseSnapshot: 1,
      displayOrderSnapshot: 1,
      status: 'preparing',
      queuedAt: past,
      startedAt: past,
      readyAt: null,
      completedAt: null,
      cancelledAt: null,
      recalledAt: null,
      recallReason: null,
      recallCount: 0,
      cancelReason: null,
      version: 1,
      createdAt: past,
      updatedAt: past,
    },
    {
      id: TICKET_ITEM_B,
      productionTicketId: TICKET,
      sourceOrderItemId: ITEM_B,
      catalogItemId: null,
      nameSnapshot: 'Salata',
      variantNameSnapshot: null,
      quantitySnapshot: 1,
      modifierSnapshot: [],
      noteSnapshot: null,
      seatNumberSnapshot: null,
      courseSnapshot: 1,
      displayOrderSnapshot: 2,
      status: 'ready',
      queuedAt: past,
      startedAt: past,
      readyAt: past,
      completedAt: null,
      cancelledAt: null,
      recalledAt: null,
      recallReason: null,
      recallCount: 0,
      cancelReason: null,
      version: 1,
      createdAt: past,
      updatedAt: past,
    },
  ]);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function httpCall(
  app: INestApplication,
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; body: any }> {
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
        res.on('data', (c) => (data += c));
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
function waitForOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
}
function collectMessages(ws: WebSocket): { type: string; payload: unknown }[] {
  const messages: { type: string; payload: unknown }[] = [];
  ws.on('message', (raw) => {
    try {
      messages.push(JSON.parse(raw.toString()));
    } catch {
      /* ignore */
    }
  });
  return messages;
}
async function waitUntil(predicate: () => boolean, timeoutMs = 2000, stepMs = 25): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out');
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

// ---------------------------------------------------------------------------
// Spec
// ---------------------------------------------------------------------------
describe('Orders → KDS delta events — e2e (pravi app + in-memory baza)', () => {
  let app: INestApplication;
  let store: any;
  let tokenService: AuthTokenService;
  let wsBase: string;

  beforeAll(async () => {
    // This in-memory store has no joins, and voidItem now asks "is this line paid?" with a
    // payment_allocations JOIN payments. Nothing here is paid; the real query is exercised
    // against Postgres in test/postgres/split-by-items.postgres.spec.ts.
    jest.spyOn(itemBalances, 'itemAllocatedMinor').mockResolvedValue(0);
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
      // The in-memory store has no roles; this spec's WS client is a kitchen
      // screen that holds kds.orders.view. Refusals: kds.gateway.permissions.spec.ts.
      .overrideProvider(RbacService)
      .useValue({ canAccess: async () => true })
      // The in-memory store has no licence rows; the socket reads the licence like REST does.
      .overrideProvider(LicenceStateService)
      .useValue({ getForTenant: async () => ({ state: 'VALID', modules: new Set() }) })
      .compile();

    app = moduleRef.createNestApplication();
    app.useWebSocketAdapter(new WsAdapter(app));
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
      // The authenticated employee, likewise standing in for JwtAuthGuard: voiding an item
      // already sent to the kitchen is decided for the principal (orders.cancel_sent_item), and
      // with no principal it is refused.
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

    const addr = app.getHttpServer().address();
    const port = typeof addr === 'object' && addr ? addr.port : 3000;
    wsBase = `ws://127.0.0.1:${port}/ws/kds`;

    tokenService = app.get(AuthTokenService);
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app.close();
  });

  it('POST /orders/:id/items/:itemId/void na već-poslatoj stavci otkazuje njen ProductionTicketItem I odmah pushuje board:sync WS klijentu (live, ne samo na sledeći poll)', async () => {
    const { token } = tokenService.issueAccessToken(EMPLOYEE, TENANT);
    const ws = new WebSocket(`${wsBase}?token=${token}`);
    await waitForOpen(ws);
    const messages = collectMessages(ws);

    ws.send(
      JSON.stringify({
        type: 'board:subscribe',
        payload: { locationId: LOCATION, stationId: STATION },
      })
    );
    await waitUntil(() => messages.length >= 1);
    expect(messages[0].type).toBe('board:sync');
    expect((messages[0].payload as any).orders[0].items.map((i: Row) => i.id).sort()).toEqual(
      [ITEM_A].sort()
    );
    messages.length = 0;

    const res = await httpCall(app, 'PATCH', `/api/v1/orders/${ORDER}/items/${ITEM_A}/void`, {
      reason: 'gost otkazao',
    });
    expect(res.status).toBe(200);

    // DB-level: ProductionTicketItem je cancelled (audit — ne obrisan).
    const ticketItem = store
      ._table(schema.productionTicketItems)
      .find((i: Row) => i.id === TICKET_ITEM_A);
    expect(ticketItem.status).toBe('cancelled');
    expect(ticketItem.cancelledAt).toBeInstanceOf(Date);
    expect(ticketItem.cancelReason).toBe('gost otkazao');

    // WS-level: kuhinja odmah vidi promenu (board:sync push, fire-and-forget posle commit-a).
    await waitUntil(() => messages.length >= 1);
    expect(messages[0].type).toBe('board:sync');
    const board = messages[0].payload as any;
    // ITEM_A je otkazan → van board-a potpuno (ni u items ni u readyItems).
    // ITEM_B je već 'ready' (seed-ovan 60s unazad, unutar recall prozora) →
    // van aktivnog `items` (queued/preparing only), ali VIDLJIV u `readyItems`
    // (FAZA 3 §27 recall lane) — pa narudžba i dalje ima jedan red na board-u,
    // samo bez aktivnih stavki.
    expect(board.orders).toHaveLength(1);
    expect(board.orders[0].items).toHaveLength(0);
    expect(board.orders[0].readyItems.map((i: Row) => i.id)).toEqual([ITEM_B]);
    expect(board.orders[0].items.some((i: Row) => i.id === ITEM_A)).toBe(false);
    expect(board.orders[0].readyItems.some((i: Row) => i.id === ITEM_A)).toBe(false);

    ws.close();
  });

  it('PATCH /orders/:id/items/:itemId/quantity menja quantitySnapshot na ProductionTicketItem-u i pushuje board:sync preko WS', async () => {
    const { token } = tokenService.issueAccessToken(EMPLOYEE, TENANT);
    const ws = new WebSocket(`${wsBase}?token=${token}`);
    await waitForOpen(ws);
    const messages = collectMessages(ws);

    ws.send(
      JSON.stringify({
        type: 'board:subscribe',
        payload: { locationId: LOCATION, stationId: STATION },
      })
    );
    await waitUntil(() => messages.length >= 1);
    messages.length = 0;

    // ITEM_B je jedina preostala aktivna... ali je 'ready' (van board-a). Umesto
    // toga testiramo izmenu na ITEM_A koji je upravo cancelled u prethodnom
    // testu — pa koristimo svež item: re-seed jedne dodatne aktivne stavke.
    const NEW_ITEM = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const NEW_TICKET_ITEM = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const past = new Date(Date.now() - 30_000);
    store._table(schema.orderItems).push({
      id: NEW_ITEM,
      orderId: ORDER,
      productName: 'Testo',
      quantity: 2,
      unitPriceMinor: 400,
      taxRateBps: 0,
      discountMinor: 0,
      lineTotalMinor: 800,
      status: 'sent',
      kitchenStation: 'Kitchen',
      course: 1,
      displayOrder: 3,
      sentAt: past,
      createdAt: past,
    });
    store._table(schema.productionTicketItems).push({
      id: NEW_TICKET_ITEM,
      productionTicketId: TICKET,
      sourceOrderItemId: NEW_ITEM,
      catalogItemId: null,
      nameSnapshot: 'Testo',
      variantNameSnapshot: null,
      quantitySnapshot: 2,
      modifierSnapshot: [],
      noteSnapshot: null,
      seatNumberSnapshot: null,
      courseSnapshot: 1,
      displayOrderSnapshot: 3,
      status: 'preparing',
      queuedAt: past,
      startedAt: past,
      readyAt: null,
      completedAt: null,
      cancelledAt: null,
      recalledAt: null,
      recallReason: null,
      recallCount: 0,
      cancelReason: null,
      version: 1,
      createdAt: past,
      updatedAt: past,
    });

    const res = await httpCall(app, 'PATCH', `/api/v1/orders/${ORDER}/items/${NEW_ITEM}/quantity`, {
      quantity: 7,
    });
    expect(res.status).toBe(200);

    const ticketItem = store
      ._table(schema.productionTicketItems)
      .find((i: Row) => i.id === NEW_TICKET_ITEM);
    expect(ticketItem.quantitySnapshot).toBe(7);

    await waitUntil(() => messages.length >= 1);
    const board = messages[0].payload as any;
    const boardItem = board.orders[0].items.find((i: Row) => i.id === NEW_ITEM);
    expect(boardItem).toMatchObject({ quantity: 7 });

    ws.close();
  });
});
