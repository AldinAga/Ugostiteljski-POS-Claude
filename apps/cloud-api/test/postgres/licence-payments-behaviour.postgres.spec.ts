/**
 * Licence behaviour of POST /payments, the till's "pay what is open" route, through the real
 * LicenceGuard, ModuleGuard, PaymentController and PaymentService over real SQL.
 *
 * Owner rule: under a genuine expiry, a block (suspended/revoked/cancelled) and a parent 'none' the
 * till still takes money for a bill that is already open; it never takes money for a bill that was
 * not started (draft), and a tenant that never had a licence cannot pay at all. licence-lifecycle
 * proves the service with hand-made flags; this spec proves the controller derives them from the
 * stored licence state, which is the part that decides in production.
 */
import { ExecutionContext, HttpException, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { ModuleGuard } from '../../src/common/guards/module.guard';
import { collectDependencyChain } from '../../src/common/guards/module-access';
import { PaymentController } from '../../src/modules/payments/payment.controller';
import { PaymentService } from '../../src/modules/payments/payment.service';
import { LicenceGuard } from '../../src/modules/licence/licence.guard';
import { LicenceStateService } from '../../src/modules/licence/licence-state.service';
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

const MODULES = [
  ...new Set(['orders', 'payments', 'cash'].flatMap((m) => collectDependencyChain(m as any))),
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

const STATES: Record<StateName, { verdict?: LicenceVerdict; code?: string }> = {
  VALID: { verdict: paid(20 * DAY, 27 * DAY) },
  GRACE: { verdict: paid(-2 * DAY, 5 * DAY) },
  EXPIRED: {
    verdict: { ...paid(-9 * DAY, -2 * DAY), status: 'expired' },
    code: 'subscription_expired',
  },
  suspended: { verdict: { status: 'suspended', modules: [], limits: {} }, code: 'licence_blocked' },
  revoked: { verdict: paid(10 * DAY, 17 * DAY, 'revoked'), code: 'licence_blocked' },
  cancelled: { verdict: paid(10 * DAY, 17 * DAY, 'cancelled'), code: 'licence_blocked' },
  'parent-none': { verdict: { status: 'none', modules: [], limits: {} }, code: 'no_entitlement' },
  'never-licensed': { code: 'no_entitlement' },
};
const ALL = Object.keys(STATES) as StateName[];
const OPEN: StateName[] = ['VALID', 'GRACE'];
/** Everything but a never-licensed tenant may take money for a bill that is already open. */
const TILL = ALL.filter((s) => s !== 'never-licensed');
const LOCKED_FOR_DRAFT = ALL.filter((s) => !OPEN.includes(s));

function findHandler(verb: string, urlPath: string) {
  const proto = PaymentController.prototype as unknown as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(proto)) {
    const fn = proto[name];
    if (typeof fn !== 'function' || Reflect.getMetadata(PATH_METADATA, fn) === undefined) continue;
    if (RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn) as number] !== verb) continue;
    if (String(Reflect.getMetadata(PATH_METADATA, fn)) === urlPath) return fn as any;
  }
  throw new Error(`route not found: ${verb} ${urlPath}`);
}

describe('POST /payments under every licence state (real guards, controller, service, SQL)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let controller: PaymentController;
  let licenceGuard: LicenceGuard;
  let moduleGuard: ModuleGuard;
  const tenants = {} as Record<StateName, { tenantId: string; locationId: string }>;
  const handler = {} as Record<string, any>;
  let orderNo = 0;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    controller = new PaymentController(new PaymentService(db));
    licenceGuard = new LicenceGuard(new Reflector(), new LicenceStateService(db));
    moduleGuard = new ModuleGuard(new Reflector(), db);
    handler.capture = findHandler('POST', '/');
    handler.void = findHandler('POST', ':id/void');
    handler.discount = findHandler('POST', 'discounts');
    handler.method = findHandler('POST', 'methods');
    handler.cashMove = findHandler('POST', 'cash-sessions/:id/movements');

    const parent = new FakeParent();
    const sync = new ParentSyncService(db as any, parent, null as any);
    for (const name of ALL) {
      const tenantId = randomUUID();
      await db.execute(
        sql`insert into tenants (id, name, slug) values (${tenantId}, ${'Pay ' + name}, ${'pay-' + tenantId})`
      );
      const [le] = await db
        .insert(schema.legalEntities)
        .values({ tenantId, name: `LE ${name}`, isDefault: true })
        .returning();
      const [loc] = await db
        .insert(schema.locations)
        .values({ tenantId, legalEntityId: le.id, name: `L ${name}`, code: `p-${tenantId}` })
        .returning();
      tenants[name] = { tenantId, locationId: loc.id };
      if (STATES[name].verdict) {
        parent.verdict = STATES[name].verdict!;
        await sync.refreshLicence(tenantId, randomUUID());
      }
    }
  }, 120000);

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function chain(fn: unknown, state: StateName) {
    const request: any = { tenantId: tenants[state].tenantId, headers: {} };
    const context = {
      getHandler: () => fn,
      getClass: () => PaymentController,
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

  async function newOrder(state: StateName, status: string, paidMinor = 0) {
    const t = tenants[state];
    const [o] = await db
      .insert(schema.orders)
      .values({
        tenantId: t.tenantId,
        locationId: t.locationId,
        orderNumber: ++orderNo,
        businessDate: '2026-12-23',
        totalMinor: 10000,
        paidMinor,
        status: status as any,
      })
      .returning();
    return o.id as string;
  }

  const paymentsOf = async (orderId: string) =>
    db.select().from(schema.payments).where(eq(schema.payments.orderId, orderId));
  const orderRow = async (id: string) =>
    (await db.select().from(schema.orders).where(eq(schema.orders.id, id)))[0];

  /** The guard chain, then the real controller method, exactly as a request would reach it. */
  async function pay(state: StateName, orderId: string, amountMinor: number) {
    const { request, error } = await chain(handler.capture, state);
    if (error) throw error;
    return controller.capturePayment(
      {
        locationId: tenants[state].locationId,
        orderId,
        amountMinor,
        methodType: 'cash',
      } as any,
      request
    );
  }

  const refusal = (state: StateName) => ({
    status: 402,
    response: expect.objectContaining({ code: STATES[state].code }),
  });

  describe('a bill that is already open is paid, whatever the subscription says', () => {
    it.each(TILL)('%s: a sent bill is paid in full', async (state) => {
      const orderId = await newOrder(state, 'sent');
      await pay(state, orderId, 10000);
      expect(await paymentsOf(orderId)).toHaveLength(1);
      expect((await orderRow(orderId)).paidMinor).toBe(10000);
    });

    it.each(TILL)('%s: an open bill (drinks not sent to the kitchen) is paid', async (state) => {
      const orderId = await newOrder(state, 'open');
      await pay(state, orderId, 10000);
      expect(await paymentsOf(orderId)).toHaveLength(1);
    });

    it.each(TILL)('%s: paying more than the bill is refused, nothing is written', async (state) => {
      const orderId = await newOrder(state, 'sent', 4000);
      await expect(pay(state, orderId, 7000)).rejects.toMatchObject({ status: 409 });
      expect(await paymentsOf(orderId)).toHaveLength(0);
      expect((await orderRow(orderId)).paidMinor).toBe(4000);
    });
  });

  describe('a tenant that never had a licence cannot take money at all', () => {
    it('never-licensed: refused with no_entitlement, no payment row', async () => {
      const orderId = await newOrder('never-licensed', 'sent');
      await expect(pay('never-licensed', orderId, 10000)).rejects.toMatchObject(
        refusal('never-licensed')
      );
      expect(await paymentsOf(orderId)).toHaveLength(0);
      expect((await orderRow(orderId)).paidMinor).toBe(0);
    });
  });

  describe('a bill that was never started (draft) is not paid outside a valid licence', () => {
    it.each(OPEN)('%s: a draft is paid like any other bill', async (state) => {
      const orderId = await newOrder(state, 'draft');
      await pay(state, orderId, 10000);
      expect(await paymentsOf(orderId)).toHaveLength(1);
    });

    it.each(LOCKED_FOR_DRAFT.filter((s) => s !== 'never-licensed'))(
      '%s: a draft is refused, no payment row, paid_minor untouched',
      async (state) => {
        const orderId = await newOrder(state, 'draft');
        await expect(pay(state, orderId, 10000)).rejects.toMatchObject({ status: 402 });
        expect(await paymentsOf(orderId)).toHaveLength(0);
        expect((await orderRow(orderId)).paidMinor).toBe(0);
      }
    );
  });

  describe('every other payment route stays locked outside a valid licence', () => {
    it.each(['void', 'discount', 'method', 'cashMove'])(
      '%s: refused in every state except VALID and GRACE, passes the guards there',
      async (key) => {
        for (const state of ALL) {
          const { error } = await chain(handler[key], state);
          if (OPEN.includes(state)) {
            expect([key, state, error]).toEqual([key, state, undefined]);
          } else {
            expect([key, state, error]).toEqual([key, state, expect.anything()]);
            expect(error).toMatchObject(refusal(state));
          }
        }
      }
    );
  });
});
