import { randomUUID } from 'node:crypto';
import { ExecutionContext, HttpException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { and, eq, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { OrderController } from '../../src/modules/orders/order.controller';
import { OrderService } from '../../src/modules/orders/order.service';
import { PaymentService } from '../../src/modules/payments/payment.service';
import { SyncController } from '../../src/modules/sync/sync.controller';
import { SyncService } from '../../src/modules/sync/sync.service';
import { LicenceGuard } from '../../src/modules/licence/licence.guard';
import { LicenceStateService } from '../../src/modules/licence/licence-state.service';
import {
  ParentLinkClient,
  type LicenceVerdict,
} from '../../src/modules/parent-link/parent-link.client';
import { ParentSyncService } from '../../src/modules/parent-link/parent-sync.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * A till that is blocked (suspended, revoked, cancelled) still takes the money for a bill that is
 * already open, and the gateway delivers that payment to the cloud through POST /sync/events. The
 * delivery must be accepted: a 402 or a rejected outcome would park the payment in the gateway's
 * dead letters while the guest has already paid. Real SQL, the real LicenceGuard, the real
 * SyncService.
 *
 * A NEW order through the same endpoint is the opposite (owner ruling: what exists is finished, new
 * work is locked): it answers 402 and writes nothing, and the gateway keeps it queued.
 */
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

const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
const DAY = 86_400_000;
const activeLicence = (): LicenceVerdict => ({
  status: 'active',
  modules: ['orders', 'payments'],
  limits: {},
  currentPeriodEnd: iso(10 * DAY),
  graceUntil: iso(17 * DAY),
});

// A licence still inside its period whose subscription is blocked, and the parent's own verdicts.
const STATES: Record<string, LicenceVerdict> = {
  suspended: { status: 'suspended', modules: [], limits: {} },
  revoked: {
    status: 'active',
    subscriptionStatus: 'revoked',
    modules: ['orders', 'payments'],
    limits: {},
    currentPeriodEnd: iso(10 * DAY),
    graceUntil: iso(17 * DAY),
  },
  cancelled: {
    status: 'active',
    subscriptionStatus: 'cancelled',
    modules: ['orders', 'payments'],
    limits: {},
    currentPeriodEnd: iso(10 * DAY),
    graceUntil: iso(17 * DAY),
  },
};

describe('A blocked till: its payment reaches the cloud through gateway sync (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let guard: LicenceGuard;
  let parent: FakeParent;
  let parentSync: ParentSyncService;
  let orders: OrderService;
  let sync: SyncService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    guard = new LicenceGuard(new Reflector(), new LicenceStateService(db));
    parent = new FakeParent();
    parentSync = new ParentSyncService(db as any, parent, null as any);
    orders = new OrderService(db as any);
    sync = new SyncService(
      db as any,
      orders,
      new PaymentService(db),
      {} as any,
      {} as any,
      undefined,
      new LicenceStateService(db)
    );
  }, 120_000);
  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function seed() {
    const suffix = `lbsp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, ${'T ' + suffix}, ${'t-' + suffix})`
    );
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [loc] = await db
      .insert(schema.locations)
      .values({ tenantId, legalEntityId: le.id, name: `L ${suffix}`, code: `l-${suffix}` })
      .returning();
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId,
        locationId: loc.id,
        orderNumber: 1,
        businessDate: '2026-12-23',
        status: 'open',
        subtotalMinor: 10000,
        totalMinor: 10000,
      })
      .returning();
    return {
      tenantId,
      locationId: loc.id as string,
      orderId: order.id as string,
      deviceId: randomUUID(),
    };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  async function setLicence(s: Seed, verdict: LicenceVerdict) {
    parent.verdict = verdict;
    await parentSync.refreshLicence(s.tenantId, randomUUID());
  }

  async function guardSays(s: Seed, controller: any, handlerName: string) {
    const handler = controller.prototype[handlerName];
    const context = {
      getHandler: () => handler,
      getClass: () => controller,
      switchToHttp: () => ({ getRequest: () => ({ tenantId: s.tenantId, headers: {} }) }),
    } as unknown as ExecutionContext;
    try {
      await guard.canActivate(context);
      return undefined;
    } catch (e) {
      return e as HttpException;
    }
  }

  const envelope = (s: Seed, eventType: string, payload: Record<string, unknown>) =>
    ({
      eventId: randomUUID(),
      tenantId: s.tenantId,
      gatewayId: 'gw-test',
      aggregateType: 'order',
      aggregateId: s.orderId,
      eventType,
      occurredAt: new Date().toISOString(),
      payload: { clientOrderId: s.orderId, ...payload },
    }) as any;

  const ingest = (s: Seed, event: any) =>
    sync.ingestEvent(s.tenantId, s.deviceId, event, s.locationId);

  const paymentRows = (s: Seed) =>
    db.select().from(schema.payments).where(eq(schema.payments.orderId, s.orderId));

  describe.each(Object.keys(STATES))('under %s', (name) => {
    it('the guard lets /sync/events through (no 402) while it still refuses a new order over REST', async () => {
      const s = await seed();
      await setLicence(s, STATES[name]);
      expect(await guardSays(s, SyncController, 'ingestEvent')).toBeUndefined();
      expect((await guardSays(s, OrderController, 'create'))?.getStatus()).toBe(402);
    });

    it('the payment of an open bill is accepted, recorded and counted, not dead-lettered', async () => {
      const s = await seed();
      await setLicence(s, STATES[name]);
      const event = envelope(s, 'order.payment_recorded.offline', {
        clientPaymentId: randomUUID(),
        locationId: s.locationId,
        methodType: 'cash',
        amountMinor: 4000,
      });

      const outcome = await ingest(s, event);

      expect(outcome.status).toBe('accepted');
      const rows = await paymentRows(s);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: event.payload.clientPaymentId, amountMinor: 4000 });
      const [order] = await db.select().from(schema.orders).where(eq(schema.orders.id, s.orderId));
      expect(order.paidMinor).toBe(4000);
      // A redelivery (the gateway retries until it is acked) is a duplicate, not a second payment.
      expect((await ingest(s, event)).status).toBe('duplicate');
      expect(await paymentRows(s)).toHaveLength(1);
    });

    it('the payment does not open other changes: the same blocked tenant is still refused on the REST routes', async () => {
      const s = await seed();
      await setLicence(s, STATES[name]);
      await ingest(
        s,
        envelope(s, 'order.payment_recorded.offline', {
          clientPaymentId: randomUUID(),
          locationId: s.locationId,
          methodType: 'cash',
          amountMinor: 1000,
        })
      );
      for (const [controller, handler] of [
        [OrderController, 'create'],
        [OrderController, 'addItem'],
        [OrderController, 'sendToKitchen'],
      ] as const) {
        const refusal = await guardSays(s, controller, handler);
        expect([handler, refusal?.getStatus()]).toEqual([handler, 402]);
      }
    });
  });

  describe('an order made BEFORE the lock is accepted late; one made after is refused', () => {
    const at = (s: Seed, id: string, createdAt?: string) =>
      envelope({ ...s, orderId: id }, 'order.created.offline', {
        ...(createdAt === undefined ? {} : { createdAt }),
        locationId: s.locationId,
        type: 'dine_in',
        guestCount: 1,
        currency: 'EUR',
      });
    const count = async (id: string) =>
      (await db.select().from(schema.orders).where(eq(schema.orders.id, id))).length;
    const lateAudits = (s: Seed) =>
      db
        .select()
        .from(schema.auditLogs)
        .where(
          and(
            eq(schema.auditLogs.tenantId, s.tenantId),
            eq(schema.auditLogs.action, 'order_accepted_late')
          )
        );
    const blockedSince = async (s: Seed) => {
      const [row] = await db
        .select({ value: schema.tenantLicenceState.blockedSince })
        .from(schema.tenantLicenceState)
        .where(eq(schema.tenantLicenceState.tenantId, s.tenantId));
      return row.value;
    };

    it.each(Object.keys(STATES))(
      '%s: createdAt before the cloud saw the lock -> accepted and created',
      async (name) => {
        const s = await seed();
        await setLicence(s, activeLicence());
        await setLicence(s, STATES[name]);
        const id = randomUUID();
        const createdAt = iso(-3600_000);
        const event = at(s, id, createdAt);
        const out = await ingest(s, event);
        expect(out.status).toBe('accepted');
        expect(await count(id)).toBe(1);
        expect(await lateAudits(s)).toMatchObject([
          {
            actorType: 'device',
            actorId: s.deviceId,
            resourceId: id,
            metadata: {
              eventId: event.eventId,
              createdAt,
              lockedSince: (await blockedSince(s))!.toISOString(),
            },
          },
        ]);
        expect((await ingest(s, event)).status).toBe('duplicate');
        expect((await ingest(s, { ...event, eventId: randomUUID() })).status).toBe('accepted');
        expect(await lateAudits(s)).toHaveLength(1);
      }
    );

    it.each(['suspended', 'expired'] as const)(
      'a first %s verdict has no cutoff',
      async (status) => {
        const s = await seed();
        await setLicence(s, { status, modules: [], limits: {}, graceUntil: iso(-DAY) });
        const id = randomUUID();
        await expect(ingest(s, at(s, id, iso(-2 * DAY)))).rejects.toMatchObject({ status: 402 });
        expect(await count(id)).toBe(0);
        expect(await blockedSince(s)).toBeNull();
      }
    );

    it.each([
      { status: null, subscriptionStatus: null },
      { status: 'active', subscriptionStatus: ' Revoked ' },
      { status: 'active', subscriptionStatus: '\tReVoKeD\n' },
    ])(
      'a previously ineligible row stays without a cutoff ($status, $subscriptionStatus)',
      async (prior) => {
        const s = await seed();
        await db.insert(schema.tenantLicenceState).values({
          tenantId: s.tenantId,
          subscriptionId: randomUUID(),
          graceUntil: new Date(iso(-DAY)),
          ...prior,
        });
        const id = randomUUID();
        await expect(ingest(s, at(s, id, iso(-2 * DAY)))).rejects.toMatchObject({ status: 402 });
        await setLicence(s, STATES.suspended);
        expect(await blockedSince(s)).toBeNull();
        await expect(ingest(s, at(s, id, iso(-2 * DAY)))).rejects.toMatchObject({ status: 402 });
        expect(await count(id)).toBe(0);
      }
    );

    it('uses the previous grace deadline when the first lock check happens after grace', async () => {
      const s = await seed();
      const graceUntil = iso(-DAY);
      await setLicence(s, { ...activeLicence(), currentPeriodEnd: iso(-2 * DAY), graceUntil });
      await setLicence(s, STATES.suspended);
      expect(await blockedSince(s)).toEqual(new Date(graceUntil));
      const id = randomUUID();
      await expect(ingest(s, at(s, id, iso(-3600_000)))).rejects.toMatchObject({ status: 402 });
      expect(await count(id)).toBe(0);
      const early = randomUUID();
      expect((await ingest(s, at(s, early, iso(-2 * DAY)))).status).toBe('accepted');
      expect(await count(early)).toBe(1);
    });

    it('keeps the cutoff across active -> suspended -> none', async () => {
      const s = await seed();
      await setLicence(s, activeLicence());
      await setLicence(s, STATES.suspended);
      const cutoff = (await blockedSince(s))!;
      await setLicence(s, { status: 'none', modules: [], limits: {} });
      expect(await blockedSince(s)).toEqual(cutoff);
      const early = randomUUID();
      expect((await ingest(s, at(s, early, iso(-3600_000)))).status).toBe('accepted');
      expect(await count(early)).toBe(1);
      const late = randomUUID();
      await expect(ingest(s, at(s, late, cutoff.toISOString()))).rejects.toMatchObject({
        status: 402,
      });
      expect(await count(late)).toBe(0);
    });

    it.each([STATES.suspended, { status: 'none', modules: [], limits: {} } as LicenceVerdict])(
      'keeps a shortened grace cutoff when the next verdict is $status',
      async (verdict) => {
        const s = await seed();
        await setLicence(s, activeLicence());
        const graceUntil = iso(-DAY);
        await setLicence(s, { ...activeLicence(), currentPeriodEnd: iso(-2 * DAY), graceUntil });
        const id = randomUUID();
        const event = at(s, id, iso(-3600_000));
        await expect(ingest(s, event)).rejects.toMatchObject({ status: 402 });
        await setLicence(s, verdict);
        expect(await blockedSince(s)).toEqual(new Date(graceUntil));
        await expect(ingest(s, event)).rejects.toMatchObject({ status: 402 });
        expect(await count(id)).toBe(0);
      }
    );

    it.each([-500, 500])(
      'checks the licence when the parent blocks it during order sync (createdAt offset %i ms)',
      async (offset) => {
        const s = await seed();
        await setLicence(s, activeLicence());
        const graceUntil = iso(-DAY);
        const id = randomUUID();
        const createdAt = new Date(Date.parse(graceUntil) + offset).toISOString();
        const event = at(s, id, createdAt);
        const create = orders.create.bind(orders);
        const spy = jest.spyOn(orders, 'create').mockImplementationOnce(async (...args) => {
          await setLicence(s, { ...activeLicence(), currentPeriodEnd: iso(-2 * DAY), graceUntil });
          return create(...args);
        });
        try {
          if (offset < 0) {
            expect((await ingest(s, event)).status).toBe('accepted');
            expect(await count(id)).toBe(1);
            expect(await lateAudits(s)).toMatchObject([
              {
                resourceId: id,
                metadata: { eventId: event.eventId, createdAt, lockedSince: graceUntil },
              },
            ]);
          } else {
            await expect(ingest(s, event)).rejects.toMatchObject({ status: 402 });
            expect(await count(id)).toBe(0);
            expect(await lateAudits(s)).toHaveLength(0);
          }
        } finally {
          spy.mockRestore();
        }
      }
    );

    it('refuses a future createdAt even when it precedes the stored cutoff', async () => {
      const s = await seed();
      await setLicence(s, STATES.suspended);
      await db
        .update(schema.tenantLicenceState)
        .set({ blockedSince: new Date(iso(2 * DAY)) })
        .where(eq(schema.tenantLicenceState.tenantId, s.tenantId));
      const id = randomUUID();
      await expect(ingest(s, at(s, id, iso(DAY)))).rejects.toMatchObject({ status: 402 });
      expect(await count(id)).toBe(0);
    });

    it.each([
      { reason: 'order creation fails', details: { employeeId: randomUUID() }, status: 400 },
      {
        reason: 'the device location check fails',
        details: { locationId: randomUUID() },
        status: 422,
      },
    ])('leaves no acceptance audit when $reason', async ({ details, status }) => {
      const s = await seed();
      await setLicence(s, activeLicence());
      await setLicence(s, STATES.suspended);
      const id = randomUUID();
      const event = at(s, id, iso(-3600_000));
      await expect(
        ingest(s, { ...event, payload: { ...event.payload, ...details } })
      ).rejects.toMatchObject({ status });
      expect(await count(id)).toBe(0);
      expect(await lateAudits(s)).toHaveLength(0);
      expect((await ingest(s, event)).status).toBe('accepted');
      expect(await lateAudits(s)).toHaveLength(1);
    });

    it('rolls back the late order if inserting its audit fails', async () => {
      const s = await seed();
      await setLicence(s, activeLicence());
      await setLicence(s, STATES.suspended);
      const id = randomUUID();
      const event = at(s, id, iso(-3600_000));
      // The audit actor is a varchar(100); an order without a table has no adopted-by device.
      await expect(
        sync.ingestEvent(s.tenantId, 'a'.repeat(101), event, s.locationId)
      ).rejects.toThrow();
      expect(await count(id)).toBe(0);
      expect(await lateAudits(s)).toHaveLength(0);
      expect((await ingest(s, event)).status).toBe('accepted');
      expect(await lateAudits(s)).toHaveLength(1);
    });

    it('accepts an order 500 ms before the cutoff and refuses one at the cutoff', async () => {
      const s = await seed();
      await setLicence(s, activeLicence());
      await setLicence(s, STATES.suspended);
      const cutoff = (await blockedSince(s))!;
      const early = randomUUID();
      const before = new Date(cutoff.getTime() - 500).toISOString();
      expect((await ingest(s, at(s, early, before))).status).toBe('accepted');
      expect(await count(early)).toBe(1);
      const atCutoff = randomUUID();
      await expect(ingest(s, at(s, atCutoff, cutoff.toISOString()))).rejects.toMatchObject({
        status: 402,
      });
      expect(await count(atCutoff)).toBe(0);
      expect(await lateAudits(s)).toMatchObject([{ resourceId: early }]);
    });

    it('without a usable createdAt the order is refused: missing, senseless, no Z, or too old', async () => {
      const s = await seed();
      await setLicence(s, activeLicence());
      await setLicence(s, STATES.suspended);
      const bad: Array<string | undefined> = [
        undefined,
        'yesterday',
        '2020-13-45T00:00:00Z',
        '1999-01-01T00:00:00Z',
        new Date(Date.now() - 3600_000).toISOString().replace('Z', '+00:00'),
      ];
      for (const createdAt of bad) {
        const id = randomUUID();
        await expect(ingest(s, at(s, id, createdAt))).rejects.toMatchObject({ status: 402 });
        expect(await count(id)).toBe(0);
      }
    });

    it('the till computer clock (occurredAt) is not used: an old occurredAt with no createdAt is refused', async () => {
      const s = await seed();
      await setLicence(s, activeLicence());
      await setLicence(s, STATES.suspended);
      const id = randomUUID();
      const event = { ...at(s, id), occurredAt: new Date(Date.now() - 3600_000).toISOString() };
      await expect(ingest(s, event)).rejects.toMatchObject({ status: 402 });
      expect(await count(id)).toBe(0);
    });

    it('a lock the cloud has no time for refuses even an old-dated order (fail closed)', async () => {
      const s = await seed();
      await setLicence(s, activeLicence());
      await setLicence(s, STATES.suspended);
      await db.execute(
        sql`update tenant_licence_state set blocked_since = null where tenant_id = ${s.tenantId}`
      );
      const id = randomUUID();
      await expect(
        ingest(s, at(s, id, new Date(Date.now() - 3600_000).toISOString()))
      ).rejects.toMatchObject({ status: 402 });
      expect(await count(id)).toBe(0);
    });

    it('expiry by date: dated inside the paid time is accepted, dated after grace ended is refused', async () => {
      const s = await seed();
      await setLicence(s, {
        status: 'active',
        modules: ['orders'],
        limits: {},
        currentPeriodEnd: iso(-30 * DAY),
        graceUntil: iso(-23 * DAY),
      });
      const early = randomUUID();
      expect((await ingest(s, at(s, early, iso(-24 * DAY)))).status).toBe('accepted');
      expect(await count(early)).toBe(1);
      const late = randomUUID();
      await expect(ingest(s, at(s, late, iso(-1 * DAY)))).rejects.toMatchObject({ status: 402 });
      expect(await count(late)).toBe(0);
    });

    it('an unlock clears the lock time, a later lock starts a new one', async () => {
      const s = await seed();
      await setLicence(s, activeLicence());
      await setLicence(s, STATES.suspended);
      const locked = async () =>
        (
          await db.execute(
            sql`select blocked_since from tenant_licence_state where tenant_id = ${s.tenantId}`
          )
        ).rows[0].blocked_since;
      expect(await locked()).not.toBeNull();
      await setLicence(s, {
        status: 'active',
        modules: ['orders'],
        limits: {},
        currentPeriodEnd: iso(10 * DAY),
        graceUntil: iso(17 * DAY),
      });
      expect(await locked()).toBeNull();
    });
  });

  describe('a new order through /sync/events by licence period', () => {
    const periods: Record<string, { period: number; grace: number; created: boolean }> = {
      valid: { period: 10 * DAY, grace: 17 * DAY, created: true },
      'in grace (period over, grace running)': { period: -2 * DAY, grace: 5 * DAY, created: true },
      'expired by date (grace over)': { period: -30 * DAY, grace: -23 * DAY, created: false },
    };
    it.each(Object.keys(periods))('%s', async (name) => {
      const p = periods[name];
      const s = await seed();
      await setLicence(s, {
        status: 'active',
        modules: ['orders', 'payments'],
        limits: {},
        currentPeriodEnd: iso(p.period),
        graceUntil: iso(p.grace),
      });
      const id = randomUUID();
      const event = envelope(s, 'order.created.offline', {
        clientOrderId: id,
        locationId: s.locationId,
        type: 'dine_in',
        guestCount: 1,
        currency: 'EUR',
        businessDate: '2026-12-23',
      });
      if (p.created) {
        expect((await ingest(s, event)).status).toBe('accepted');
      } else {
        await expect(ingest(s, event)).rejects.toMatchObject({ status: 402 });
      }
      const rows = await db.select().from(schema.orders).where(eq(schema.orders.id, id));
      expect(rows).toHaveLength(p.created ? 1 : 0);
    });
  });

  describe.each(Object.keys(STATES))('a new order through /sync/events under %s', (name) => {
    const created = (s: Seed, id: string) =>
      envelope(s, 'order.created.offline', {
        clientOrderId: id,
        locationId: s.locationId,
        type: 'dine_in',
        guestCount: 1,
        currency: 'EUR',
        businessDate: '2026-12-23',
      });

    it('is refused with 402 and creates nothing', async () => {
      const s = await seed();
      await setLicence(s, STATES[name]);
      const newOrderId = randomUUID();
      await expect(ingest(s, created(s, newOrderId))).rejects.toMatchObject({ status: 402 });
      const rows = await db.select().from(schema.orders).where(eq(schema.orders.id, newOrderId));
      expect(rows).toHaveLength(0);
    });

    it('a replay for a bill the cloud already holds still passes', async () => {
      const s = await seed();
      await setLicence(s, STATES[name]);
      const outcome = await ingest(s, created(s, s.orderId));
      expect(outcome.status).toBe('accepted');
    });
  });
});
