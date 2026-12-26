/**
 * Behaviour proof for the routes that mutating-route-classification.spec.ts and
 * licence-route-matrix.spec.ts only classify. Those two prove which marker a route carries and
 * that the guards answer each class; they never run the route's own code. This file runs the REAL
 * guard chain (LicenceGuard, then ModuleGuard) from a REAL stored licence row, then the REAL
 * controller method and service against real SQL, and reads the database afterwards.
 *
 * Owner rules checked here, per licence state:
 *  - genuine expiry: the kitchen and the till see and finish existing work, nothing new starts
 *  - suspended / revoked / cancelled: the till sees, pays and closes an OPEN bill (and runs the
 *    shift); the kitchen (bump, status moves) and every new order or item is locked
 *  - the parent's 'none' (cancelled subscription) behaves like a block; a never-licensed tenant is
 *    locked completely
 *  - GET /licence/status and GET /auth/me answer in every state
 *  - a QR guest is refused (402, no reason) under a block or no licence, and nothing is created
 *
 * Not decided here (PENDING OWNER DECISION, see the classification spec): POST /sync/events,
 * POST /sync/orders/:orderId/adopt and POST /delivery/:platform/webhook under a block.
 */
import { randomUUID } from 'node:crypto';
import { ExecutionContext, HttpException, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { and, eq } from 'drizzle-orm';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from '../../src/database/schema';
import { ModuleGuard } from '../../src/common/guards/module.guard';
import { collectDependencyChain } from '../../src/common/guards/module-access';
import { KdsController } from '../../src/modules/kds/kds.controller';
import { KdsService } from '../../src/modules/kds/kds.service';
import { OrderController } from '../../src/modules/orders/order.controller';
import { OrderService } from '../../src/modules/orders/order.service';
import { PaymentController } from '../../src/modules/payments/payment.controller';
import { PaymentService } from '../../src/modules/payments/payment.service';
import { GuestService } from '../../src/modules/guest/guest.service';
import { LicenceGuard } from '../../src/modules/licence/licence.guard';
import { LicenceStateService } from '../../src/modules/licence/licence-state.service';
import { LicenceStatusService } from '../../src/modules/licence/licence-status.service';
import {
  ParentLinkClient,
  type LicenceVerdict,
} from '../../src/modules/parent-link/parent-link.client';
import { ParentSyncService } from '../../src/modules/parent-link/parent-sync.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

const DAY = 86_400_000;
const iso = (ms: number) => new Date(Date.now() + ms).toISOString();

class FakeParent extends ParentLinkClient {
  verdict: LicenceVerdict = { status: 'none', modules: [], limits: {} };
  async changes(): Promise<never> {
    throw new Error('not used');
  }
  async checkLicence(): Promise<LicenceVerdict> {
    return this.verdict;
  }
  async getClient(): Promise<never> {
    throw new Error('not used');
  }
  async requestInstallation(): Promise<never> {
    throw new Error('not used');
  }
  async getOwnerInvite(): Promise<never> {
    throw new Error('not used');
  }
  async claimOwnerInvite(): Promise<never> {
    throw new Error('not used');
  }
}

// Every module these routes need, with its dependency chain (identity, production, ...).
const MODULES = [
  ...new Set(
    ['orders', 'payments', 'kds', 'cash', 'production', 'identity'].flatMap((m) =>
      collectDependencyChain(m as any)
    )
  ),
] as string[];
const paid = (
  periodEndMs: number,
  graceMs: number,
  subscriptionStatus = 'active'
): LicenceVerdict => ({
  status: 'active',
  subscriptionStatus,
  modules: MODULES,
  limits: {},
  currentPeriodEnd: iso(periodEndMs),
  graceUntil: iso(graceMs),
});

type StateName =
  | 'VALID'
  | 'GRACE'
  | 'EXPIRED'
  | 'suspended'
  | 'revoked'
  | 'cancelled'
  | 'parent-none'
  | 'never-licensed';

interface StateDef {
  /** undefined = no tenant_licence_state row at all. */
  verdict?: LicenceVerdict;
  /** What a refused route answers with. */
  refusal?: { code: string; reason?: string };
}

const STATES: Record<StateName, StateDef> = {
  VALID: { verdict: paid(20 * DAY, 27 * DAY) },
  GRACE: { verdict: paid(-2 * DAY, 5 * DAY) },
  EXPIRED: {
    verdict: { ...paid(-9 * DAY, -2 * DAY), status: 'expired' },
    refusal: { code: 'subscription_expired', reason: 'expired' },
  },
  suspended: {
    verdict: { status: 'suspended', modules: [], limits: {} },
    refusal: { code: 'licence_blocked', reason: 'suspended' },
  },
  revoked: {
    verdict: paid(10 * DAY, 17 * DAY, 'revoked'),
    refusal: { code: 'licence_blocked', reason: 'revoked' },
  },
  cancelled: {
    verdict: paid(10 * DAY, 17 * DAY, 'cancelled'),
    refusal: { code: 'licence_blocked', reason: 'cancelled' },
  },
  'parent-none': {
    verdict: { status: 'none', modules: [], limits: {} },
    refusal: { code: 'no_entitlement' },
  },
  'never-licensed': { refusal: { code: 'no_entitlement' } },
};

const ALL = Object.keys(STATES) as StateName[];
const OPEN: StateName[] = ['VALID', 'GRACE'];
const BLOCKED: StateName[] = ['suspended', 'revoked', 'cancelled'];
const NONE: StateName[] = ['parent-none', 'never-licensed'];
/** The till set (see, pay, close an open bill, run the shift): everything but a never-licensed tenant. */
const TILL: StateName[] = ['VALID', 'GRACE', 'EXPIRED', ...BLOCKED, 'parent-none'];
/** Routes with @AllowLapsedLicence only: answer when licensed or genuinely expired. */
const KITCHEN: StateName[] = ['VALID', 'GRACE', 'EXPIRED'];
const refusedIn = (states: StateName[], allowed: StateName[]) =>
  states.filter((s) => !allowed.includes(s));

interface FoundRoute {
  controller: any;
  handler: (...args: unknown[]) => unknown;
}

function findRoutes(wanted: string[]): Map<string, FoundRoute> {
  const found = new Map<string, FoundRoute>();
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return walk(full);
      return e.name.endsWith('.controller.ts') ? [full] : [];
    });
  for (const file of walk(path.resolve(__dirname, '../../src/modules'))) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const exported = require(file) as Record<string, unknown>;
    for (const ctrl of Object.values(exported)) {
      if (typeof ctrl !== 'function' || Reflect.getMetadata(PATH_METADATA, ctrl) === undefined) {
        continue;
      }
      const base = String(Reflect.getMetadata(PATH_METADATA, ctrl));
      const proto = ctrl.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const fn = proto[name];
        if (name === 'constructor' || typeof fn !== 'function') continue;
        const sub = Reflect.getMetadata(PATH_METADATA, fn);
        if (sub === undefined) continue;
        const verb = RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn) as number];
        for (const s of Array.isArray(sub) ? sub : [sub]) {
          const parts = ['', base, String(s)]
            .map((p) => p.replace(/^\/+|\/+$/g, ''))
            .filter(Boolean);
          const id = `${verb} /${parts.join('/')}`;
          if (wanted.includes(id)) found.set(id, { controller: ctrl, handler: fn as any });
        }
      }
    }
  }
  return found;
}

const R = {
  bump: 'PATCH /kds/items/:itemId/bump',
  recall: 'PATCH /kds/items/:itemId/recall',
  status: 'PATCH /orders/:id/status',
  close: 'POST /orders/:id/close',
  forceClose: 'POST /orders/:id/force-close',
  newOrder: 'POST /orders',
  addItem: 'POST /orders/:id/items',
  send: 'POST /orders/:id/send-to-kitchen',
  cashOpen: 'POST /payments/cash-sessions',
  cashClose: 'POST /payments/cash-sessions/:id/close',
  cashReconcile: 'POST /payments/cash-sessions/:id/reconcile',
  cashMove: 'POST /payments/cash-sessions/:id/movements',
  wsTicket: 'POST /auth/ws-ticket',
  me: 'GET /auth/me',
  licenceStatus: 'GET /licence/status',
} as const;

describe('Licence behaviour of the classified routes (real guards, controllers, services, SQL)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let routes: Map<string, FoundRoute>;
  let licenceGuard: LicenceGuard;
  let moduleGuard: ModuleGuard;
  let controllers: Map<unknown, unknown>;
  const tenants = {} as Record<StateName, { tenantId: string; locationId: string; areaId: string }>;
  let orderNo = 0;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    routes = findRoutes(Object.values(R));
    for (const id of Object.values(R)) {
      if (!routes.has(id)) throw new Error(`route not found: ${id}`);
    }
    licenceGuard = new LicenceGuard(new Reflector(), new LicenceStateService(db));
    moduleGuard = new ModuleGuard(new Reflector(), db);
    controllers = new Map<unknown, unknown>([
      [KdsController, new KdsController(new KdsService(db))],
      [OrderController, new OrderController(new OrderService(db), {} as any)],
      [PaymentController, new PaymentController(new PaymentService(db))],
    ]);

    const parent = new FakeParent();
    const sync = new ParentSyncService(db as any, parent, null as any);
    for (const name of ALL) {
      const tenantId = randomUUID();
      await db.execute(
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        (require('drizzle-orm') as typeof import('drizzle-orm'))
          .sql`insert into tenants (id, name, slug) values (${tenantId}, ${'Behaviour ' + name}, ${'behaviour-' + tenantId})`
      );
      const [le] = await db
        .insert(schema.legalEntities)
        .values({ tenantId, name: `LE ${name}`, isDefault: true })
        .returning();
      const [loc] = await db
        .insert(schema.locations)
        .values({ tenantId, legalEntityId: le.id, name: `L ${name}`, code: `l-${tenantId}` })
        .returning();
      const [area] = await db
        .insert(schema.areas)
        .values({ locationId: loc.id, name: 'Sala', code: 'sala' })
        .returning();
      tenants[name] = { tenantId, locationId: loc.id, areaId: area.id };
      const verdict = STATES[name].verdict;
      if (verdict) {
        parent.verdict = verdict;
        await sync.refreshLicence(tenantId, randomUUID());
      }
    }
  }, 120000);

  afterAll(async () => {
    await closePostgresTestDb();
  });

  /** Real LicenceGuard then real ModuleGuard, exactly as the global chain orders them. */
  async function chain(id: string, state: StateName, extra: Record<string, unknown> = {}) {
    const route = routes.get(id)!;
    const request: any = { tenantId: tenants[state].tenantId, headers: {}, ...extra };
    const context = {
      getHandler: () => route.handler,
      getClass: () => route.controller,
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
    try {
      await licenceGuard.canActivate(context);
      await moduleGuard.canActivate(context);
      return { request, error: undefined as HttpException | undefined };
    } catch (e) {
      return { request, error: e as HttpException };
    }
  }

  /** The guard chain, then the real controller method. A guard refusal is thrown like Nest would. */
  async function call(id: string, state: StateName, args: (request: any) => unknown[]) {
    const { request, error } = await chain(id, state);
    if (error) throw error;
    const route = routes.get(id)!;
    return route.handler.apply(controllers.get(route.controller), args(request));
  }

  const refusal = (state: StateName) => ({
    status: 402,
    response: expect.objectContaining(STATES[state].refusal as object),
  });

  async function newOrder(state: StateName, status: string, extra: { paidMinor?: number } = {}) {
    const t = tenants[state];
    const [o] = await db
      .insert(schema.orders)
      .values({
        tenantId: t.tenantId,
        locationId: t.locationId,
        orderNumber: ++orderNo,
        businessDate: '2026-12-23',
        totalMinor: 10000,
        paidMinor: extra.paidMinor ?? 0,
        status: status as any,
      })
      .returning();
    return o.id as string;
  }
  const orderStatus = async (id: string) =>
    (await db.select().from(schema.orders).where(eq(schema.orders.id, id)))[0].status as string;

  /** An order in the kitchen with one queued ticket item. */
  async function kitchenItem(state: StateName, orderStatusName = 'sent') {
    const t = tenants[state];
    const orderId = await newOrder(state, orderStatusName);
    const [station] = await db
      .insert(schema.kitchenStations)
      .values({
        tenantId: t.tenantId,
        locationId: t.locationId,
        code: `k-${randomUUID().slice(0, 8)}`,
        name: 'Kuhinja',
      })
      .returning();
    const [item] = await db
      .insert(schema.orderItems)
      .values({
        orderId,
        productName: 'Pljeskavica',
        quantity: 1,
        unitPriceMinor: 10000,
        lineTotalMinor: 10000,
        status: 'sent',
      })
      .returning();
    const [ticket] = await db
      .insert(schema.productionTickets)
      .values({
        tenantId: t.tenantId,
        locationId: t.locationId,
        stationId: station.id,
        sourceOrderId: orderId,
        sourceOrderNumber: orderNo,
        sourceRoundId: randomUUID(),
        orderTypeSnapshot: 'dine_in',
        status: 'queued',
      })
      .returning();
    await db.insert(schema.productionTicketItems).values({
      productionTicketId: ticket.id,
      sourceOrderItemId: item.id,
      nameSnapshot: 'Pljeskavica',
      quantitySnapshot: 1,
      status: 'queued',
    });
    return { orderId, itemId: item.id as string };
  }
  const ticketItemStatus = async (itemId: string) =>
    (
      await db
        .select()
        .from(schema.productionTicketItems)
        .where(eq(schema.productionTicketItems.sourceOrderItemId, itemId))
    )[0].status as string;

  // ---------------------------------------------------------------------------------------------
  describe('PATCH /kds/items/:itemId/bump (kitchen: licensed or genuinely expired only)', () => {
    it.each(KITCHEN)('%s: the item moves forward and the move is recorded', async (state) => {
      const { orderId, itemId } = await kitchenItem(state);
      await call(R.bump, state, (r) => [itemId, { orderId, toStatus: 'preparing' }, r]);
      expect(await ticketItemStatus(itemId)).toBe('preparing');
      const history = await db
        .select()
        .from(schema.orderStatusHistory)
        .where(eq(schema.orderStatusHistory.orderId, orderId));
      expect(history.map((h) => [h.fromStatus, h.toStatus])).toEqual([['sent', 'in_progress']]);
    });

    it.each(refusedIn(ALL, KITCHEN))(
      '%s: refused with 402 before the service runs, nothing changes',
      async (state) => {
        const { orderId, itemId } = await kitchenItem(state);
        await expect(
          call(R.bump, state, (r) => [itemId, { orderId, toStatus: 'preparing' }, r])
        ).rejects.toMatchObject(refusal(state));
        expect(await ticketItemStatus(itemId)).toBe('queued');
        expect(
          await db
            .select()
            .from(schema.orderStatusHistory)
            .where(eq(schema.orderStatusHistory.orderId, orderId))
        ).toHaveLength(0);
      }
    );

    it('EXPIRED: an order that is already closed cannot be bumped (finishes work, never reopens it)', async () => {
      const { orderId, itemId } = await kitchenItem('EXPIRED', 'closed');
      await expect(
        call(R.bump, 'EXPIRED', (r) => [itemId, { orderId, toStatus: 'preparing' }, r])
      ).rejects.toMatchObject({ status: 400 });
      expect(await ticketItemStatus(itemId)).toBe('queued');
      expect(await orderStatus(orderId)).toBe('closed');
    });

    it('EXPIRED: a recall (undoing a finish) is locked', async () => {
      expect((await chain(R.recall, 'EXPIRED')).error).toMatchObject(refusal('EXPIRED'));
      expect((await chain(R.recall, 'VALID')).error).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('PATCH /orders/:id/status (lapsed marker only: finishing moves after an expiry, locked under a block)', () => {
    it.each(KITCHEN)('%s: a sent bill moves to in_progress', async (state) => {
      const id = await newOrder(state, 'sent');
      await call(R.status, state, (r) => [id, { status: 'in_progress' }, r]);
      expect(await orderStatus(id)).toBe('in_progress');
    });

    it.each(refusedIn(ALL, KITCHEN))(
      '%s: refused with 402, the bill is unchanged',
      async (state) => {
        const id = await newOrder(state, 'sent');
        await expect(
          call(R.status, state, (r) => [id, { status: 'in_progress' }, r])
        ).rejects.toMatchObject(refusal(state));
        expect(await orderStatus(id)).toBe('sent');
      }
    );

    it('EXPIRED: starting new work is refused with subscription_expired (open to sent, draft to open)', async () => {
      const open = await newOrder('EXPIRED', 'open');
      await expect(
        call(R.status, 'EXPIRED', (r) => [open, { status: 'sent' }, r])
      ).rejects.toMatchObject(refusal('EXPIRED'));
      expect(await orderStatus(open)).toBe('open');
      const draft = await newOrder('EXPIRED', 'draft');
      await expect(
        call(R.status, 'EXPIRED', (r) => [draft, { status: 'open' }, r])
      ).rejects.toMatchObject(refusal('EXPIRED'));
      expect(await orderStatus(draft)).toBe('draft');
    });

    it('EXPIRED: a draft cannot be closed through the status route either', async () => {
      const draft = await newOrder('EXPIRED', 'draft');
      await expect(
        call(R.status, 'EXPIRED', (r) => [draft, { status: 'closed' }, r])
      ).rejects.toMatchObject(refusal('EXPIRED'));
      expect(await orderStatus(draft)).toBe('draft');
    });

    it('EXPIRED: an unpaid bill is not closed by the status route (409, no revenue without money)', async () => {
      const id = await newOrder('EXPIRED', 'sent');
      await expect(
        call(R.status, 'EXPIRED', (r) => [id, { status: 'closed' }, r])
      ).rejects.toMatchObject({ status: 409 });
      expect(await orderStatus(id)).toBe('sent');
    });

    it('EXPIRED: cancelling and voiding never go through this route (403)', async () => {
      const id = await newOrder('EXPIRED', 'sent');
      await expect(
        call(R.status, 'EXPIRED', (r) => [id, { status: 'cancelled' }, r])
      ).rejects.toMatchObject({ status: 403 });
      expect(await orderStatus(id)).toBe('sent');
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('POST /orders/:id/close (till set: a bill paid in full closes under expiry and under a block)', () => {
    it.each(TILL)('%s: a bill paid in full is closed', async (state) => {
      const id = await newOrder(state, 'sent', { paidMinor: 10000 });
      await call(R.close, state, (r) => [id, {}, r]);
      expect(await orderStatus(id)).toBe('closed');
    });

    it.each(NONE.filter((s) => s === 'never-licensed'))(
      '%s: refused with 402 no_entitlement, the bill stays open',
      async (state) => {
        const id = await newOrder(state, 'sent', { paidMinor: 10000 });
        await expect(call(R.close, state, (r) => [id, {}, r])).rejects.toMatchObject(
          refusal(state)
        );
        expect(await orderStatus(id)).toBe('sent');
      }
    );

    it.each(['EXPIRED', 'suspended', 'parent-none'] as StateName[])(
      '%s: a bill that is NOT paid is not closed (409), whatever the licence says',
      async (state) => {
        const id = await newOrder(state, 'sent', { paidMinor: 4000 });
        await expect(call(R.close, state, (r) => [id, {}, r])).rejects.toMatchObject({
          status: 409,
        });
        expect(await orderStatus(id)).toBe('sent');
      }
    );

    it.each(['EXPIRED', 'suspended', 'parent-none'] as StateName[])(
      '%s: a draft (never started) cannot be closed: finishing it would be new work',
      async (state) => {
        const id = await newOrder(state, 'draft');
        await expect(call(R.close, state, (r) => [id, {}, r])).rejects.toMatchObject({
          status: 402,
        });
        expect(await orderStatus(id)).toBe('draft');
      }
    );

    it.each([
      'EXPIRED',
      'suspended',
      'revoked',
      'cancelled',
      'parent-none',
      'never-licensed',
    ] as StateName[])(
      '%s: the manager force-close (ends a bill with no money) is locked',
      async (state) => {
        expect((await chain(R.forceClose, state)).error).toMatchObject(refusal(state));
      }
    );
  });

  // ---------------------------------------------------------------------------------------------
  describe('the till shift: open, close, reconcile (till set); cash movements and the rest stay locked', () => {
    async function freshLocation(state: StateName) {
      const t = tenants[state];
      const [loc] = await db
        .insert(schema.locations)
        .values({
          tenantId: t.tenantId,
          legalEntityId: (
            await db.select().from(schema.locations).where(eq(schema.locations.id, t.locationId))
          )[0].legalEntityId,
          name: `L ${randomUUID().slice(0, 6)}`,
          code: `s-${randomUUID()}`,
        })
        .returning();
      return loc.id as string;
    }
    const sessionStatus = async (id: string) =>
      (await db.select().from(schema.cashSessions).where(eq(schema.cashSessions.id, id)))[0]
        .status as string;

    it.each(TILL)('%s: a shift is opened, closed and reconciled', async (state) => {
      const locationId = await freshLocation(state);
      const opened: any = await call(R.cashOpen, state, (r) => [
        { locationId, openingFloatMinor: 1000 },
        r,
      ]);
      expect(await sessionStatus(opened.id)).toBe('open');
      await call(R.cashClose, state, (r) => [opened.id, { closingCountMinor: 1000 }, r]);
      expect(await sessionStatus(opened.id)).toBe('closed');
      await call(R.cashReconcile, state, (r) => [opened.id, r]);
      expect(await sessionStatus(opened.id)).toBe('reconciled');
    });

    it('never-licensed: no shift can be opened, closed or reconciled, nothing is written', async () => {
      const state: StateName = 'never-licensed';
      const locationId = await freshLocation(state);
      await expect(
        call(R.cashOpen, state, (r) => [{ locationId, openingFloatMinor: 1000 }, r])
      ).rejects.toMatchObject(refusal(state));
      expect(
        await db
          .select()
          .from(schema.cashSessions)
          .where(eq(schema.cashSessions.locationId, locationId))
      ).toHaveLength(0);
      const [row] = await db
        .insert(schema.cashSessions)
        .values({
          tenantId: tenants[state].tenantId,
          locationId,
          status: 'open',
          openingFloatMinor: 0,
        })
        .returning();
      await expect(
        call(R.cashClose, state, (r) => [row.id, { closingCountMinor: 0 }, r])
      ).rejects.toMatchObject(refusal(state));
      expect(await sessionStatus(row.id)).toBe('open');
    });

    it.each(refusedIn(ALL, OPEN))(
      '%s: cash movements (not part of the till set) are locked; licensed tenants pass the guards',
      async (state) => {
        expect((await chain(R.cashMove, state)).error).toMatchObject(refusal(state));
      }
    );
    it.each(OPEN)('%s: cash movements pass the guard chain', async (state) => {
      expect((await chain(R.cashMove, state)).error).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('routes that start new work, or open a live socket, are locked outside a valid licence', () => {
    it.each([R.newOrder, R.addItem, R.send])(
      '%s: refused in every state except VALID and GRACE',
      async (id) => {
        for (const state of ALL) {
          const { error } = await chain(id, state);
          if (OPEN.includes(state)) expect([id, state, error]).toEqual([id, state, undefined]);
          else expect([id, state, error]).toMatchObject([id, state, refusal(state)]);
        }
      }
    );

    it('POST /auth/ws-ticket answers for a valid or genuinely expired licence, never under a block or none', async () => {
      for (const state of ALL) {
        const { error } = await chain(R.wsTicket, state);
        if (KITCHEN.includes(state)) expect([state, error]).toEqual([state, undefined]);
        else expect([state, error]).toMatchObject([state, refusal(state)]);
      }
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('GET /licence/status and GET /auth/me answer in every state', () => {
    it.each(ALL)('%s: both pass the whole guard chain', async (state) => {
      expect((await chain(R.licenceStatus, state)).error).toBeUndefined();
      expect((await chain(R.me, state)).error).toBeUndefined();
    });

    it.each(ALL)('%s: the status route reports the stored state', async (state) => {
      const answer = await new LicenceStatusService(db).getStatus(tenants[state].tenantId);
      const expected: Record<StateName, object> = {
        VALID: { state: 'VALID' },
        GRACE: { state: 'GRACE' },
        EXPIRED: { state: 'EXPIRED', reason: 'expired' },
        suspended: { state: 'EXPIRED', reason: 'suspended' },
        revoked: { state: 'EXPIRED', reason: 'revoked' },
        cancelled: { state: 'EXPIRED', reason: 'cancelled' },
        'parent-none': { state: 'NONE' },
        'never-licensed': { state: 'NONE' },
      };
      expect(answer).toMatchObject(expected[state]);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('POST /guest/session (exempt route, the refusal lives in GuestService)', () => {
    async function redeem(state: StateName) {
      const t = tenants[state];
      const [table] = await db
        .insert(schema.tables)
        .values({ areaId: t.areaId, number: ++orderNo })
        .returning();
      const service = new GuestService(
        db as any,
        { verifyTableToken: () => table.id } as any,
        { issueAccessToken: () => ({ token: 'jwt', expiresIn: 60 }) } as any,
        new LicenceStateService(db)
      );
      return service.redeemTableToken('token');
    }
    const guestEmployees = async (state: StateName) =>
      (
        await db
          .select()
          .from(schema.employees)
          .where(and(eq(schema.employees.tenantId, tenants[state].tenantId)))
      ).length;

    it.each(KITCHEN)(
      '%s: the guest gets a session (a genuine expiry still reads the menu)',
      async (state) => {
        const session = await redeem(state);
        expect(session.accessToken).toBe('jwt');
        expect(await guestEmployees(state)).toBe(1);
      }
    );

    it.each(refusedIn(ALL, KITCHEN))(
      '%s: 402 licence_blocked with no reason, and no guest employee is created',
      async (state) => {
        const before = await guestEmployees(state);
        const error: any = await redeem(state).then(
          () => undefined,
          (e) => e
        );
        expect(error?.getStatus()).toBe(402);
        expect(error.getResponse()).toMatchObject({ code: 'licence_blocked' });
        expect(error.getResponse()).not.toHaveProperty('reason');
        expect(await guestEmployees(state)).toBe(before);
      }
    );
  });

  it('every state in this file really is stored as named (guards against a state that never synced)', async () => {
    const rows = await db.select().from(schema.tenantLicenceState);
    for (const name of ALL) {
      const has = rows.some((r) => r.tenantId === tenants[name].tenantId);
      expect([name, has]).toEqual([name, name !== 'never-licensed']);
    }
    expect(NONE).toContain('never-licensed');
    expect(BLOCKED).toHaveLength(3);
  });
});
