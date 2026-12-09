/**
 * `POST /orders/:id/send-to-kitchen` — CONCURRENCY (TOCTOU) e2e spec.
 *
 * Proves the fix for the duplicate-kitchen-ticket race in
 * `OrderService.sendItemsToKitchen`: before it, the "only items still
 * 'pending' get a production ticket" guard was a plain unlocked SELECT, so
 * under Postgres' default READ COMMITTED two overlapping transactions both
 * read 'pending', both computed a non-empty `newlySentIds`, and both called
 * `createProductionTickets` — one round of food, two kitchen tickets, and
 * nothing anywhere surfacing the problem (the UPDATEs serialize, neither
 * transaction aborts). That is not theoretical: `SyncService` deliberately
 * applies the business effect BEFORE its inbox dedup insert, and the
 * Gateway's outbox worker retries, so concurrent duplicate delivery of one
 * `order.sent_to_kitchen.offline` event is a real path.
 *
 * The in-memory store below is the usual Drizzle-like stand-in (same
 * predicate parser as order.e2e-spec.ts) with ONE addition that makes this
 * spec meaningful: it models Postgres row-level locking.
 *   - `db.transaction(cb)` scopes a lock set; locks are released when the
 *     callback settles (= commit/rollback).
 *   - `.for('update')` on a select acquires an exclusive lock on every
 *     matched row, BLOCKING while another transaction holds it, and then
 *     RE-READS the rows — mirroring READ COMMITTED's re-check of the latest
 *     committed row version after the lock is granted (EvalPlanQual).
 *   - a select WITHOUT `.for('update')` never blocks and resolves on a
 *     microtask, so two overlapping callers genuinely interleave.
 * Consequently this spec fails (two ticket sets) if `.for('update')` is
 * removed from `sendItemsToKitchen`, and passes with it — which is exactly
 * the property under test, not a restatement of the implementation.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { WsAdapter } from '@nestjs/platform-ws';
import * as http from 'http';
import { and, eq } from 'drizzle-orm';
import * as schema from '../../database/schema';
import { OrdersModule } from './orders.module';
import { OrderService } from './order.service';
import { ConfigModule } from '@nestjs/config';
import { MetricsModule } from '../metrics/metrics.module';
import { StorageModule } from '../storage/storage.module';
import { DatabaseModule, DRIZZLE_DB, DATABASE_CONNECTION } from '../../database/database.module';
import { ErrorFilter } from '../../common/filters/error.filter';

type Row = Record<string, any>;

const TENANT = '11111111-1111-4111-8111-111111111111';
const LOCATION = '22222222-2222-4222-8222-222222222222';
const STATION = '33333333-3333-4333-8333-333333333333';
const ORDER = '44444444-4444-4444-8444-444444444444';
const ITEM_A = '55555555-5555-4555-8555-555555555555';
const ITEM_B = '66666666-6666-4666-8666-666666666666';
const EMPLOYEE = '77777777-7777-4777-8777-777777777777';

// ---------------------------------------------------------------------------
// Drizzle SQL predicate parser (eq / and / isNull / inArray) — same technique
// as order.e2e-spec.ts: read `queryChunks`, each leaf carries one column and
// its value(s).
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
    for (const key of Object.keys(table)) if (table[key] === col) return key;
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
      } else if (isColumnChunk(chunk)) col = jsColumnName(chunk);
      else if (isParamChunk(chunk)) values.push(chunk.value);
      else if (chunk && typeof chunk.getSQL === 'function' && chunk.constructor?.name === 'SQL')
        walk(chunk);
      else if (isStringChunk(chunk)) {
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
function sqlText(s: any): string {
  return (s?.queryChunks ?? [])
    .map((c: any) => (isStringChunk(c) ? c.value.join('') : ''))
    .join(' ');
}
function colOf(s: any): string | null {
  for (const c of s?.queryChunks ?? []) if (isColumnChunk(c)) return jsColumnName(c);
  return null;
}

// ---------------------------------------------------------------------------
// In-memory Drizzle-like store WITH row-level locking
// ---------------------------------------------------------------------------
function createStore() {
  const data = new Map<any, Row[]>();

  /** rowKey -> id of the transaction currently holding the exclusive lock. */
  const heldBy = new Map<string, symbol>();
  /** transaction id -> the rowKeys it holds (released when it settles). */
  const heldByTx = new Map<symbol, Set<string>>();
  /** Resolvers waiting for ANY lock release (a simple, fair-enough wake-all). */
  const releaseWaiters = new Set<() => void>();

  const rowKey = (table: any, row: Row): string =>
    `${(table as any)?.[Symbol.for('drizzle:Name')] ?? 'table'}:${row.id}`;
  const notifyRelease = (): void => {
    const listeners = Array.from(releaseWaiters);
    releaseWaiters.clear();
    for (const l of listeners) l();
  };
  const waitForRelease = (): Promise<void> =>
    new Promise<void>((resolve) => releaseWaiters.add(resolve));

  async function lockRows(txId: symbol | null, table: any, rows: Row[]): Promise<void> {
    if (!txId) return; // outside a transaction there is nothing to hold the lock for
    const mine = heldByTx.get(txId) ?? new Set<string>();
    heldByTx.set(txId, mine);
    for (const row of rows) {
      const key = rowKey(table, row);
      let guard = 0;
      while (heldBy.has(key) && heldBy.get(key) !== txId) {
        if (++guard > 1000) throw new Error(`lock wait exceeded for ${key} (deadlock?)`);
        await waitForRelease();
      }
      heldBy.set(key, txId);
      mine.add(key);
    }
  }

  function releaseTx(txId: symbol): void {
    for (const key of heldByTx.get(txId) ?? []) heldBy.delete(key);
    heldByTx.delete(txId);
    notifyRelease();
  }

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

  const projectRows = (rows: Row[], projection?: any): Row[] => {
    if (!projection) return rows;
    return rows.map((src) => {
      const out: Row = {};
      for (const [k, v] of Object.entries(projection)) {
        // NOTE: a plain drizzle Column also has getSQL(), so it must be matched
        // BEFORE the SQL-expression branch — otherwise `select({ id: col })`
        // falls through to the aggregate handling, colOf() finds no queryChunks,
        // and every projected column silently resolves to 0.
        if (isColumnChunk(v)) {
          out[k] = src[jsColumnName(v)];
        } else if (v && typeof v === 'object' && typeof (v as any).getSQL === 'function') {
          const text = sqlText(v);
          const col = colOf(v);
          if (/\bcount\s*\(/i.test(text)) out[k] = rows.length;
          else if (/MAX\s*\(/i.test(text))
            out[k] = rows.length ? Math.max(...rows.map((x) => Number(x[col ?? ''] ?? 0))) : 0;
          else out[k] = col ? src[col] : 0;
        } else out[k] = v;
      }
      return out;
    });
  };

  const selectResult = (txId: symbol | null, table: any, cond: any, projection?: any): any => {
    const opts: { limit?: number; offset?: number; forUpdate?: boolean } = {};
    const resolve = async (): Promise<Row[]> => {
      if (opts.forUpdate) {
        // Lock every row the predicate matches right now, blocking on any
        // conflicting holder…
        await lockRows(txId, table, matching(table, cond));
      }
      // …then re-evaluate the predicate against the CURRENT row versions —
      // Postgres re-checks the latest committed version once the lock is
      // granted, which is exactly why the loser of the race sees 'sent'.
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
    q.for = (strength: string) => {
      if (strength !== 'update')
        throw new Error(`unsupported lock strength in test store: ${strength}`);
      opts.forUpdate = true;
      return q;
    };
    return q;
  };

  const client = (txId: symbol | null): any => ({
    transaction: async (cb: (tx: any) => any) => {
      // Nested transaction (savepoint) — reuse the same lock owner.
      if (txId) return cb(client(txId));
      const id = Symbol('tx');
      heldByTx.set(id, new Set());
      try {
        return await cb(client(id));
      } finally {
        releaseTx(id);
      }
    },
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
          const cs = collectConstraints(cond);
          const matched = list.filter((r) => cs.every((c) => matchRow(r, c)));
          for (const r of matched) applySet(r, fields);
          return thenable(matched);
        },
      }),
    }),
    select: (projection?: any) => ({
      from: (table: any) => ({
        where: (cond: any) => selectResult(txId, table, cond, projection),
      }),
    }),
    query: {
      locations: {
        findFirst: ({ where }: any) =>
          matching(schema.locations, where(schema.locations, { and, eq }))[0],
      },
      products: {
        findFirst: ({ where }: any) =>
          matching(schema.products, where(schema.products, { and, eq }))[0],
      },
      productVariants: {
        findFirst: ({ where }: any) =>
          matching(schema.productVariants, where(schema.productVariants, { and, eq }))[0],
      },
      tables: {
        findFirst: ({ where }: any) =>
          matching(schema.tables, where(schema.tables, { and, eq }))[0],
      },
      orders: { findMany: jest.fn().mockResolvedValue([]) },
    },
  });

  const store: any = client(null);
  store._seed = (table: any, rows: Row[]) => data.set(table, rows.slice());
  store._table = (table: any) => data.get(table) ?? [];
  return store;
}

function seedStore(store: any): void {
  const now = new Date();
  store._seed(schema.locations, [{ id: LOCATION, tenantId: TENANT, code: 'LOC1' }]);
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
  store._seed(schema.tables, []);
  store._seed(schema.orders, [
    {
      id: ORDER,
      tenantId: TENANT,
      locationId: LOCATION,
      tableId: null,
      status: 'open',
      type: 'dine_in',
      orderNumber: 1,
      guestCount: 2,
      revision: 1,
      openedAt: now,
      businessDate: '2026-08-22',
      subtotalMinor: 800,
      taxMinor: 0,
      discountMinor: 0,
      tipMinor: 0,
      totalMinor: 800,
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
      taxMinor: 0,
      discountMinor: 0,
      lineTotalMinor: 500,
      status: 'pending',
      kitchenStation: 'Kitchen',
      course: 1,
      displayOrder: 1,
      sentAt: null,
      voidedAt: null,
      createdAt: now,
    },
    {
      id: ITEM_B,
      orderId: ORDER,
      productName: 'Salata',
      quantity: 1,
      unitPriceMinor: 300,
      taxRateBps: 0,
      taxMinor: 0,
      discountMinor: 0,
      lineTotalMinor: 300,
      status: 'pending',
      kitchenStation: 'Kitchen',
      course: 1,
      displayOrder: 2,
      sentAt: null,
      voidedAt: null,
      createdAt: now,
    },
  ]);
  store._seed(schema.orderItemModifiers, []);
  store._seed(schema.orderStatusHistory, []);
  store._seed(schema.productionTickets, []);
  store._seed(schema.productionTicketItems, []);
}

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

// ---------------------------------------------------------------------------
// Spec
// ---------------------------------------------------------------------------
describe('sendItemsToKitchen — concurrency (pravi app + in-memory baza sa row lock-ovima)', () => {
  let app: INestApplication;
  let store: any;
  let service: OrderService;

  beforeEach(async () => {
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
      .compile();

    app = moduleRef.createNestApplication();
    // OrdersModule imports KdsModule (shared KdsEventsService), so KdsGateway is
    // part of this module graph and Nest needs a WS adapter even though this spec
    // only drives HTTP.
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
    service = app.get(OrderService);
  });

  afterEach(async () => {
    await app.close();
  });

  it('TWO genuinely concurrent sendItemsToKitchen calls for the same items create EXACTLY ONE set of production tickets', async () => {
    const [first, second] = await Promise.all([
      service.sendItemsToKitchen(ORDER, [ITEM_A, ITEM_B], {
        tenantId: TENANT,
        employeeId: EMPLOYEE,
      }),
      service.sendItemsToKitchen(ORDER, [ITEM_A, ITEM_B], {
        tenantId: TENANT,
        employeeId: EMPLOYEE,
      }),
    ]);

    // Neither call fails — the loser is a no-op, not an error (the caller is a
    // retrying outbox worker, not a human; failing it would just retry again).
    expect(first).toBeDefined();
    expect(second).toBeDefined();

    const tickets = store._table(schema.productionTickets);
    expect(tickets).toHaveLength(1);
    expect(tickets[0]).toMatchObject({
      stationId: STATION,
      sourceOrderId: ORDER,
      status: 'queued',
    });

    // …and exactly one production task per sent item, not two.
    const ticketItems = store._table(schema.productionTicketItems);
    expect(ticketItems).toHaveLength(2);
    expect(ticketItems.map((i: Row) => i.sourceOrderItemId).sort()).toEqual(
      [ITEM_A, ITEM_B].sort()
    );
    expect(ticketItems.every((i: Row) => i.productionTicketId === tickets[0].id)).toBe(true);

    // Both items really are sent (the winner's UPDATE stands).
    expect(store._table(schema.orderItems).every((i: Row) => i.status === 'sent')).toBe(true);
  });

  it('two concurrent "send everything still pending" calls (itemIds undefined) also produce exactly one ticket set', async () => {
    await Promise.all([
      service.sendItemsToKitchen(ORDER, undefined, { tenantId: TENANT, employeeId: EMPLOYEE }),
      service.sendItemsToKitchen(ORDER, undefined, { tenantId: TENANT, employeeId: EMPLOYEE }),
    ]);

    expect(store._table(schema.productionTickets)).toHaveLength(1);
    expect(store._table(schema.productionTicketItems)).toHaveLength(2);
  });

  it('two concurrent POST /orders/:id/send-to-kitchen requests over real HTTP create exactly one kitchen ticket', async () => {
    const [a, b] = await Promise.all([
      httpCall(app, 'POST', `/api/v1/orders/${ORDER}/send-to-kitchen`, {
        itemIds: [ITEM_A, ITEM_B],
        employeeId: EMPLOYEE,
      }),
      httpCall(app, 'POST', `/api/v1/orders/${ORDER}/send-to-kitchen`, {
        itemIds: [ITEM_A, ITEM_B],
        employeeId: EMPLOYEE,
      }),
    ]);

    expect([a.status, b.status]).toEqual([201, 201]);
    expect(store._table(schema.productionTickets)).toHaveLength(1);
    expect(store._table(schema.productionTicketItems)).toHaveLength(2);
  });

  it('a SEQUENTIAL redelivery of the same round is still a no-op (the pre-existing idempotency guarantee is unchanged)', async () => {
    await service.sendItemsToKitchen(ORDER, [ITEM_A, ITEM_B], {
      tenantId: TENANT,
      employeeId: EMPLOYEE,
    });
    await service.sendItemsToKitchen(ORDER, [ITEM_A, ITEM_B], {
      tenantId: TENANT,
      employeeId: EMPLOYEE,
    });

    expect(store._table(schema.productionTickets)).toHaveLength(1);
    expect(store._table(schema.productionTicketItems)).toHaveLength(2);
  });

  it('a genuinely NEW round after the first one still gets its own ticket (the lock does not swallow real second rounds)', async () => {
    await service.sendItemsToKitchen(ORDER, [ITEM_A], { tenantId: TENANT, employeeId: EMPLOYEE });
    expect(store._table(schema.productionTickets)).toHaveLength(1);

    await service.sendItemsToKitchen(ORDER, [ITEM_B], { tenantId: TENANT, employeeId: EMPLOYEE });
    const tickets = store._table(schema.productionTickets);
    expect(tickets).toHaveLength(2);
    // Different rounds → different sourceRoundId (this is exactly why the
    // (source_round_id, station_id) unique index cannot defend against the
    // concurrent case: each call mints a fresh round id).
    expect(tickets[0].sourceRoundId).not.toEqual(tickets[1].sourceRoundId);
  });

  /**
   * `itemIds` is caller-supplied, so it must never be able to pull a row that does not
   * belong to the order named in the path. Before the orderId predicate was added to both
   * the locking select and createProductionTickets' lookup, passing a foreign item id here
   * snapshotted THAT item's name/quantity/note onto a ticket owned by this order's tenant
   * and location — another business's line items rendered on our KDS board.
   */
  it('ignores an itemId belonging to a DIFFERENT order and never snapshots it onto this order-s ticket', async () => {
    const FOREIGN_ORDER = '99999999-9999-4999-8999-999999999999';
    const FOREIGN_ITEM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    store._table(schema.orders).push({
      id: FOREIGN_ORDER,
      tenantId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      locationId: LOCATION,
      tableId: null,
      status: 'open',
      type: 'dine_in',
      orderNumber: 99,
      guestCount: 1,
      revision: 1,
      openedAt: new Date(),
      businessDate: '2026-08-22',
      subtotalMinor: 0,
      taxMinor: 0,
      discountMinor: 0,
      tipMinor: 0,
      totalMinor: 0,
      paidMinor: 0,
    });
    store._table(schema.orderItems).push({
      id: FOREIGN_ITEM,
      orderId: FOREIGN_ORDER,
      productName: 'TUĐA STAVKA',
      quantity: 7,
      unitPriceMinor: 100,
      taxRateBps: 0,
      taxMinor: 0,
      discountMinor: 0,
      lineTotalMinor: 700,
      status: 'pending',
      kitchenStation: 'Kitchen',
      course: 1,
      displayOrder: 1,
      sentAt: null,
      voidedAt: null,
      createdAt: new Date(),
    });

    await service.sendItemsToKitchen(ORDER, [ITEM_A, FOREIGN_ITEM], {
      tenantId: TENANT,
      employeeId: EMPLOYEE,
    });

    // The foreign item is untouched…
    const foreign = store._table(schema.orderItems).find((r: Row) => r.id === FOREIGN_ITEM);
    expect(foreign.status).toBe('pending');
    // …and nothing of it reached a ticket on this location's board.
    const ticketItems = store._table(schema.productionTicketItems);
    expect(ticketItems.map((t: Row) => t.sourceOrderItemId)).toEqual([ITEM_A]);
    expect(ticketItems.some((t: Row) => t.nameSnapshot === 'TUĐA STAVKA')).toBe(false);
  });
});
