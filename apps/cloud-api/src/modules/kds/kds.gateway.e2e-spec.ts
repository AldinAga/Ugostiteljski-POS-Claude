import { LicenceStateService } from '../licence/licence-state.service';
/**
 * KDS WebSocket gateway — e2e (integration) spec.
 *
 * Boots a real Nest app (KdsModule, which now also pulls in AuthModule for
 * JWT verification) with the `ws`-based WsAdapter wired exactly like
 * main.ts, sharing the HTTP server on an ephemeral port. Uses an in-memory
 * Drizzle-like store instead of real PostgreSQL (same technique as
 * kds.e2e-spec.ts).
 *
 * Covers:
 *  - handshake auth: no/invalid token -> connection is closed (1008);
 *  - `message`-mode auth frame: `{ type: 'auth', payload: { token } }` (the
 *    exact frame apps/{pos,kds}-web/src/utils/wsAuth.ts sends) authenticates a
 *    tokenless upgrade; an invalid token or no frame at all closes 1008, and
 *    frames sent before authentication are ignored;
 *  - board:subscribe -> immediate board:sync snapshot (reuses
 *    KdsService.getBoard, the same method GET /kds/board uses);
 *  - a REST bump broadcasts a fresh board:sync to the subscribed client;
 *  - tenant isolation: a tenant-B client subscribed to a tenant-B station
 *    never receives tenant-A's bump broadcast.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { WsAdapter } from '@nestjs/platform-ws';
import * as http from 'http';
import { WebSocket } from 'ws';
import * as schema from '../../database/schema';
import { KdsModule } from './kds.module';
import { ConfigModule } from '@nestjs/config';
import { MetricsModule } from '../metrics/metrics.module';
import { StorageModule } from '../storage/storage.module';
import { DatabaseModule, DRIZZLE_DB, DATABASE_CONNECTION } from '../../database/database.module';
import { ErrorFilter } from '../../common/filters/error.filter';
import { AuthTokenService } from '../auth/auth-token.service';
import { RbacService } from '../auth/rbac.service';

type Row = Record<string, any>;

// ---------------------------------------------------------------------------
// Seed identifiers — two isolated tenants, each with their own location,
// kitchen station, order and item.
// ---------------------------------------------------------------------------
const TENANT_A = '11111111-1111-4111-8111-111111111111';
/** The tenant an unauthenticated-looking test request is treated as. */
const DEFAULT_TEST_TENANT = TENANT_A;
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const LOCATION_A = '33333333-3333-4333-8333-333333333333';
const LOCATION_B = '44444444-4444-4444-8444-444444444444';
const STATION_A = '55555555-5555-4555-8555-555555555555';
const STATION_B = '66666666-6666-4666-8666-666666666666';
const ORDER_A = '77777777-7777-4777-8777-777777777777';
const ORDER_B = '88888888-8888-4888-8888-888888888888';
const ITEM_A = '99999999-9999-4999-8999-999999999999';
const ITEM_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const EMPLOYEE_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const EMPLOYEE_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TICKET_A = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const TICKET_B = '11111111-2222-4333-8444-555555555555';
const TICKET_ITEM_A = '22222222-3333-4444-8555-666666666666';
const TICKET_ITEM_B = '33333333-4444-4555-8666-777777777777';

// ---------------------------------------------------------------------------
// Minimal in-memory Drizzle-like store (trimmed copy of the pattern used in
// kds.e2e-spec.ts — only the operations KdsService.getBoard/bumpItem need).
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
    for (const key of Object.keys(table)) if (table[key] === col) return key;
  }
  return col?.name;
}
interface Constraint {
  col: string;
  op: 'eq' | 'in';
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
    }
    if (col !== null) out.push({ col, op, values });
  }
}
function matchRow(row: Row, c: Constraint): boolean {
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
      id: STATION_A,
      tenantId: TENANT_A,
      locationId: LOCATION_A,
      code: 'Kitchen',
      name: 'Kuhinja A',
      displayOrder: 1,
      settings: {},
      isActive: true,
    },
    {
      id: STATION_B,
      tenantId: TENANT_B,
      locationId: LOCATION_B,
      code: 'Kitchen',
      name: 'Kuhinja B',
      displayOrder: 1,
      settings: {},
      isActive: true,
    },
  ]);
  store._seed(schema.orders, [
    {
      id: ORDER_A,
      tenantId: TENANT_A,
      locationId: LOCATION_A,
      status: 'sent',
      type: 'dine_in',
      orderNumber: 1,
      guestCount: 2,
      revision: 1,
      openedAt: past,
    },
    {
      id: ORDER_B,
      tenantId: TENANT_B,
      locationId: LOCATION_B,
      status: 'sent',
      type: 'dine_in',
      orderNumber: 1,
      guestCount: 2,
      revision: 1,
      openedAt: past,
    },
  ]);
  store._seed(schema.orderItems, [
    {
      id: ITEM_A,
      orderId: ORDER_A,
      productName: 'Pica',
      quantity: 1,
      status: 'sent',
      kitchenStation: 'Kitchen',
      course: 1,
      displayOrder: 1,
      sentAt: past,
      createdAt: past,
    },
    {
      id: ITEM_B,
      orderId: ORDER_B,
      productName: 'Pica',
      quantity: 1,
      status: 'sent',
      kitchenStation: 'Kitchen',
      course: 1,
      displayOrder: 1,
      sentAt: past,
      createdAt: past,
    },
  ]);
  store._seed(schema.orderStatusHistory, []);

  // ProductionTicket/ProductionTicketItem — getBoard/bumpItem sada čitaju
  // odavde, ne iz order_items.status direktno (FAZA 3 §10-20).
  store._seed(schema.productionTickets, [
    {
      id: TICKET_A,
      tenantId: TENANT_A,
      locationId: LOCATION_A,
      stationId: STATION_A,
      sourceOrderId: ORDER_A,
      sourceOrderNumber: 1,
      sourceRoundId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      orderTypeSnapshot: 'dine_in',
      tableId: null,
      tableDisplayNameSnapshot: null,
      operatorId: null,
      priority: 'normal',
      status: 'queued',
      sentAt: past,
      firstStartedAt: null,
      readyAt: null,
      completedAt: null,
      version: 1,
      createdAt: past,
      updatedAt: past,
    },
    {
      id: TICKET_B,
      tenantId: TENANT_B,
      locationId: LOCATION_B,
      stationId: STATION_B,
      sourceOrderId: ORDER_B,
      sourceOrderNumber: 1,
      sourceRoundId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      orderTypeSnapshot: 'dine_in',
      tableId: null,
      tableDisplayNameSnapshot: null,
      operatorId: null,
      priority: 'normal',
      status: 'queued',
      sentAt: past,
      firstStartedAt: null,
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
      productionTicketId: TICKET_A,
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
      id: TICKET_ITEM_B,
      productionTicketId: TICKET_B,
      sourceOrderItemId: ITEM_B,
      catalogItemId: null,
      nameSnapshot: 'Pica',
      variantNameSnapshot: null,
      quantitySnapshot: 1,
      modifierSnapshot: [],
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

function waitForClose(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => {
    ws.once('close', (code: number) => resolve(code));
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
describe('KDS Gateway — WebSocket e2e (pravi app + in-memory baza)', () => {
  let app: INestApplication;
  let store: any;
  let tokenService: AuthTokenService;
  let port: number;
  let wsBase: string;

  beforeAll(async () => {
    // Keep the unauthenticated-socket grace period short so the timeout test
    // (and the legacy "no token at all" test) don't sit for the 5s default.
    process.env.KDS_WS_AUTH_TIMEOUT_MS = '400';

    store = createStore();
    seedStore(store);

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
      // This spec is about transport, auth modes and tenant isolation; the
      // in-memory store has no roles, so every test employee is granted its
      // subscriptions here. Refusals are pinned in kds.gateway.permissions.spec.ts.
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

    const addr = app.getHttpServer().address();
    port = typeof addr === 'object' && addr ? addr.port : 3000;
    wsBase = `ws://127.0.0.1:${port}/ws/kds`;

    tokenService = app.get(AuthTokenService);
  });

  afterAll(async () => {
    await app.close();
    delete process.env.KDS_WS_AUTH_TIMEOUT_MS;
  });

  it('zatvara konekciju bez tokena (1008) — nema anonimnog pristupa KDS board-u', async () => {
    // `message`-mode upgrade sa tokenom koji nikad ne stigne: socket se drži
    // neautentifikovan do isteka auth timeout-a, pa se zatvara sa 1008.
    const ws = new WebSocket(wsBase);
    const closeCode = await waitForClose(ws);
    expect(closeCode).toBe(1008);
  });

  it('rejeituje handshake sa nevalidnim tokenom (1008)', async () => {
    const ws = new WebSocket(`${wsBase}?token=not-a-real-jwt`);
    const closeCode = await waitForClose(ws);
    expect(closeCode).toBe(1008);
  });

  // -------------------------------------------------------------------------
  // `message` mode — token u prvom frame-u umesto u URL-u (wsAuth.ts migracija)
  // -------------------------------------------------------------------------

  it('auth frame sa validnim tokenom autentifikuje socket bez tokena u URL-u', async () => {
    const { token } = tokenService.issueAccessToken(EMPLOYEE_A, TENANT_A);
    const ws = new WebSocket(wsBase); // NEMA ?token= — kredencijal ne ide u access log
    await waitForOpen(ws);
    const messages = collectMessages(ws);

    // Tačan oblik frame-a koji apps/{pos,kds}-web/src/utils/wsAuth.ts već šalje.
    ws.send(JSON.stringify({ type: 'auth', payload: { token } }));
    ws.send(
      JSON.stringify({
        type: 'board:subscribe',
        payload: { locationId: LOCATION_A, stationId: STATION_A },
      })
    );

    await waitUntil(() => messages.length >= 1);
    expect(messages[0].type).toBe('board:sync');
    expect((messages[0].payload as any).station).toMatchObject({ id: STATION_A });

    // Socket ostaje otvoren i posle auth timeout-a — timer je poništen.
    await new Promise((r) => setTimeout(r, 600));
    expect(ws.readyState).toBe(WebSocket.OPEN);

    ws.close();
  });

  it('serializes immediate auth + subscribe frames while ticket verification is slow', async () => {
    const { ticket } = await tokenService.issueWsTicket(EMPLOYEE_A, TENANT_A);
    const verifyTicket = tokenService.verifyWsTicket.bind(tokenService);
    const verifySpy = jest
      .spyOn(tokenService, 'verifyWsTicket')
      .mockImplementation(async (value) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return verifyTicket(value);
      });
    const ws = new WebSocket(wsBase);

    try {
      await waitForOpen(ws);
      const messages = collectMessages(ws);

      // The clients intentionally send these back-to-back. The subscription
      // must wait behind the Redis-backed ticket consume instead of being lost.
      ws.send(JSON.stringify({ type: 'auth', payload: { token: ticket } }));
      ws.send(
        JSON.stringify({
          type: 'board:subscribe',
          payload: { locationId: LOCATION_A, stationId: STATION_A },
        })
      );

      await waitUntil(() => messages.some((message) => message.type === 'board:sync'));
      expect(messages[0].type).toBe('board:sync');
      expect((messages[0].payload as any).station).toMatchObject({ id: STATION_A });
      expect(verifySpy).toHaveBeenCalledWith(ticket);
    } finally {
      verifySpy.mockRestore();
      ws.close();
    }
  });

  it('auth frame sa nevalidnim tokenom zatvara konekciju (1008)', async () => {
    const ws = new WebSocket(wsBase);
    await waitForOpen(ws);
    const closed = waitForClose(ws);

    ws.send(JSON.stringify({ type: 'auth', payload: { token: 'not-a-real-jwt' } }));

    expect(await closed).toBe(1008);
  });

  it('bez auth frame-a konekcija se zatvara po isteku timeout-a (1008)', async () => {
    const ws = new WebSocket(wsBase);
    await waitForOpen(ws);
    const startedAt = Date.now();

    const closeCode = await waitForClose(ws);

    expect(closeCode).toBe(1008);
    // Upgrade JESTE prihvaćen — socket je živeo do timeout-a, nije oboren odmah.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(300);
  });

  it('poruke pre autentifikacije se ignorišu — board:subscribe ne daje snapshot', async () => {
    const ws = new WebSocket(wsBase);
    await waitForOpen(ws);
    const messages = collectMessages(ws);

    ws.send(
      JSON.stringify({
        type: 'board:subscribe',
        payload: { locationId: LOCATION_A, stationId: STATION_A },
      })
    );
    ws.send(JSON.stringify({ type: 'board:snapshot:request' }));
    ws.send(JSON.stringify({ type: 'order-ready:subscribe', payload: { locationId: LOCATION_A } }));

    // Ništa se ne šalje neautentifikovanom socket-u, i on i dalje ističe sa 1008.
    const closeCode = await waitForClose(ws);
    expect(messages).toHaveLength(0);
    expect(closeCode).toBe(1008);
  });

  it('query-param put i dalje radi nepromenjeno, uz auth frame koji front-end šalje u OBA moda', async () => {
    const { token } = tokenService.issueAccessToken(EMPLOYEE_A, TENANT_A);
    const ws = new WebSocket(`${wsBase}?token=${token}`);
    await waitForOpen(ws);
    const messages = collectMessages(ws);

    // U `query` modu front-end i dalje šalje auth frame — mora biti no-op,
    // a ne razlog za zatvaranje već autentifikovanog socket-a.
    ws.send(JSON.stringify({ type: 'auth', payload: { token } }));
    ws.send(
      JSON.stringify({
        type: 'board:subscribe',
        payload: { locationId: LOCATION_A, stationId: STATION_A },
      })
    );

    await waitUntil(() => messages.length >= 1);
    expect(messages[0].type).toBe('board:sync');
    expect(ws.readyState).toBe(WebSocket.OPEN);

    ws.close();
  });

  it('board:subscribe → odmah šalje board:sync snapshot (isti kod kao GET /kds/board)', async () => {
    const { token } = tokenService.issueAccessToken(EMPLOYEE_A, TENANT_A);
    const ws = new WebSocket(`${wsBase}?token=${token}`);
    await waitForOpen(ws);
    const messages = collectMessages(ws);

    // Board se čita iz seed-ovanog ProductionTicket/Item (TICKET_A/TICKET_ITEM_A),
    // ne iz mock-ovanog upita — getBoard ne zna za order_items.status.
    ws.send(
      JSON.stringify({
        type: 'board:subscribe',
        payload: { locationId: LOCATION_A, stationId: STATION_A },
      })
    );
    await waitUntil(() => messages.length >= 1);

    expect(messages[0].type).toBe('board:sync');
    const payload = messages[0].payload as any;
    expect(payload.station).toMatchObject({ id: STATION_A, code: 'Kitchen' });
    expect(payload.orders).toHaveLength(1);
    expect(payload.orders[0].orderId).toBe(ORDER_A);

    ws.close();
  });

  it('bump na tenantu A šalje board:sync tenant-A klijentu, a NIKAD tenant-B klijentu (tenant isolation)', async () => {
    const { token: tokenA } = tokenService.issueAccessToken(EMPLOYEE_A, TENANT_A);
    const { token: tokenB } = tokenService.issueAccessToken(EMPLOYEE_B, TENANT_B);

    const wsA = new WebSocket(`${wsBase}?token=${tokenA}`);
    const wsB = new WebSocket(`${wsBase}?token=${tokenB}`);
    await Promise.all([waitForOpen(wsA), waitForOpen(wsB)]);
    const messagesA = collectMessages(wsA);
    const messagesB = collectMessages(wsB);

    // Initial snapshots on subscribe for both — čita se iz seed-ovanih
    // ProductionTicket/Item redova (TICKET_A/TICKET_B), ne iz mock-a.
    wsA.send(
      JSON.stringify({
        type: 'board:subscribe',
        payload: { locationId: LOCATION_A, stationId: STATION_A },
      })
    );
    await waitUntil(() => messagesA.length >= 1);

    wsB.send(
      JSON.stringify({
        type: 'board:subscribe',
        payload: { locationId: LOCATION_B, stationId: STATION_B },
      })
    );
    await waitUntil(() => messagesB.length >= 1);

    messagesA.length = 0;
    messagesB.length = 0;

    const res = await httpCall(app, 'PATCH', `/api/v1/kds/items/${ITEM_A}/bump`, {
      orderId: ORDER_A,
      toStatus: 'preparing',
      employeeId: EMPLOYEE_A,
    });
    expect(res.status).toBe(200);

    // Broadcast is fire-and-forget (async, after the HTTP response) — poll for it.
    await waitUntil(() => messagesA.length >= 1);
    expect(messagesA[0]).toMatchObject({ type: 'board:sync' });
    expect((messagesA[0].payload as any).orders[0].items[0].status).toBe('preparing');

    // Give the (nonexistent) cross-tenant broadcast a moment to arrive if it
    // incorrectly would, then assert tenant B saw nothing.
    await new Promise((r) => setTimeout(r, 150));
    expect(messagesB).toHaveLength(0);

    wsA.close();
    wsB.close();
  });

  it('order-ready:subscribe → order:ready se emituje TAČNO JEDNOM kada poslednja stanica narudžbe postane ready', async () => {
    // Nova narudžba/dve stanice: kad HOT postane ready pre COLD, order:ready
    // se NE emituje. Tek kad COLD (poslednja preostala stanica) postane
    // ready, order:ready se emituje — i to samo jednom, ne po svakom bump-u.
    const MULTI_TENANT = TENANT_A;
    const MULTI_ORDER = 'dddddddd-1111-4ddd-8ddd-dddddddddddd';
    const MULTI_STATION_HOT = STATION_A;
    const MULTI_STATION_COLD = 'eeeeeeee-2222-4eee-8eee-eeeeeeeeeeee';
    const MULTI_TICKET_HOT = 'ffffffff-3333-4fff-8fff-ffffffffffff';
    const MULTI_TICKET_COLD = 'aaaaaaaa-4444-4aaa-8aaa-aaaaaaaaaaaa';
    const MULTI_ITEM_HOT = 'bbbbbbbb-5555-4bbb-8bbb-bbbbbbbbbbbb';
    const MULTI_ITEM_COLD = 'cccccccc-6666-4ccc-8ccc-cccccccccccc';
    const MULTI_TICKET_ITEM_HOT = '11111111-7777-4111-8111-111111111177';
    const MULTI_TICKET_ITEM_COLD = '22222222-8888-4222-8222-222222222288';
    const past = new Date(Date.now() - 60_000);

    store._table(schema.orders).push({
      id: MULTI_ORDER,
      tenantId: MULTI_TENANT,
      locationId: LOCATION_A,
      tableId: null,
      status: 'sent',
      type: 'dine_in',
      orderNumber: 42,
      guestCount: 2,
      revision: 1,
      openedAt: past,
    });
    store._table(schema.kitchenStations).push({
      id: MULTI_STATION_COLD,
      tenantId: MULTI_TENANT,
      locationId: LOCATION_A,
      code: 'Cold',
      name: 'Cold',
      displayOrder: 2,
      settings: {},
      isActive: true,
    });
    store._table(schema.orderItems).push(
      {
        id: MULTI_ITEM_HOT,
        orderId: MULTI_ORDER,
        productName: 'Steak',
        quantity: 1,
        status: 'sent',
        kitchenStation: 'Kitchen',
        course: 1,
        displayOrder: 1,
        sentAt: past,
        createdAt: past,
      },
      {
        id: MULTI_ITEM_COLD,
        orderId: MULTI_ORDER,
        productName: 'Salad',
        quantity: 1,
        status: 'sent',
        kitchenStation: 'Cold',
        course: 1,
        displayOrder: 1,
        sentAt: past,
        createdAt: past,
      }
    );
    store._table(schema.productionTickets).push(
      {
        id: MULTI_TICKET_HOT,
        tenantId: MULTI_TENANT,
        locationId: LOCATION_A,
        stationId: MULTI_STATION_HOT,
        sourceOrderId: MULTI_ORDER,
        sourceOrderNumber: 42,
        sourceRoundId: '33333333-9999-4333-8333-333333333399',
        orderTypeSnapshot: 'dine_in',
        tableId: null,
        tableDisplayNameSnapshot: 'Sto 7',
        operatorId: null,
        priority: 'normal',
        status: 'queued',
        sentAt: past,
        firstStartedAt: null,
        readyAt: null,
        completedAt: null,
        version: 1,
        createdAt: past,
        updatedAt: past,
      },
      {
        id: MULTI_TICKET_COLD,
        tenantId: MULTI_TENANT,
        locationId: LOCATION_A,
        stationId: MULTI_STATION_COLD,
        sourceOrderId: MULTI_ORDER,
        sourceOrderNumber: 42,
        sourceRoundId: '44444444-0000-4444-8444-444444440000',
        orderTypeSnapshot: 'dine_in',
        tableId: null,
        tableDisplayNameSnapshot: 'Sto 7',
        operatorId: null,
        priority: 'normal',
        status: 'queued',
        sentAt: past,
        firstStartedAt: null,
        readyAt: null,
        completedAt: null,
        version: 1,
        createdAt: past,
        updatedAt: past,
      }
    );
    store._table(schema.productionTicketItems).push(
      {
        id: MULTI_TICKET_ITEM_HOT,
        productionTicketId: MULTI_TICKET_HOT,
        sourceOrderItemId: MULTI_ITEM_HOT,
        catalogItemId: null,
        nameSnapshot: 'Steak',
        variantNameSnapshot: null,
        quantitySnapshot: 1,
        modifierSnapshot: [],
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
        id: MULTI_TICKET_ITEM_COLD,
        productionTicketId: MULTI_TICKET_COLD,
        sourceOrderItemId: MULTI_ITEM_COLD,
        catalogItemId: null,
        nameSnapshot: 'Salad',
        variantNameSnapshot: null,
        quantitySnapshot: 1,
        modifierSnapshot: [],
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
      }
    );

    const { token } = tokenService.issueAccessToken(EMPLOYEE_A, MULTI_TENANT);
    const wsPos = new WebSocket(`${wsBase}?token=${token}`);
    await waitForOpen(wsPos);
    const messages = collectMessages(wsPos);

    wsPos.send(
      JSON.stringify({ type: 'order-ready:subscribe', payload: { locationId: LOCATION_A } })
    );
    await new Promise((r) => setTimeout(r, 50)); // subscribe has no immediate reply — just give it a moment to register

    // Bump HOT straight to ready — COLD is still queued, so no order:ready yet.
    const res1 = await httpCall(app, 'PATCH', `/api/v1/kds/items/${MULTI_ITEM_HOT}/bump`, {
      orderId: MULTI_ORDER,
      toStatus: 'ready',
      employeeId: EMPLOYEE_A,
    });
    expect(res1.status).toBe(200);
    await new Promise((r) => setTimeout(r, 150));
    expect(messages.filter((m) => m.type === 'order:ready')).toHaveLength(0);

    // Bump COLD to ready too — now every station is ready → order:ready fires exactly once.
    const res2 = await httpCall(app, 'PATCH', `/api/v1/kds/items/${MULTI_ITEM_COLD}/bump`, {
      orderId: MULTI_ORDER,
      toStatus: 'ready',
      employeeId: EMPLOYEE_A,
    });
    expect(res2.status).toBe(200);
    await waitUntil(() => messages.some((m) => m.type === 'order:ready'));
    await new Promise((r) => setTimeout(r, 150)); // let any accidental duplicate arrive

    const readyMessages = messages.filter((m) => m.type === 'order:ready');
    expect(readyMessages).toHaveLength(1);
    expect(readyMessages[0].payload).toMatchObject({
      orderId: MULTI_ORDER,
      orderNumber: 42,
      locationId: LOCATION_A,
      tableDisplayName: 'Sto 7',
    });

    wsPos.close();
  });
});
