import * as crypto from 'node:crypto';
import { and, count, eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import {
  IdempotencyService,
  IN_FLIGHT_STALE_MS,
} from '../../src/common/idempotency/idempotency.service';
import { PaymentController } from '../../src/modules/payments/payment.controller';
import {
  PaymentService,
  paymentIdForIdempotencyKey,
} from '../../src/modules/payments/payment.service';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * POST /payments is @Idempotent('payment.capture'). The interceptor's row is reserved BEFORE the
 * handler runs and answered AFTER it, so a duplicate that finds it without a response (in flight,
 * or the process died between the payment commit and storeResponse) runs the handler again.
 * What stops a second payment is the payment id derived from the key (primary key = the claim).
 *
 * The order total (10000) allows two 3000 payments, so a duplicate that got through would NOT be
 * stopped by the overpayment claim: only the idempotency claim can refuse it.
 */
describe('Payment capture idempotency under concurrency (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let idem: IdempotencyService;
  let controller: PaymentController;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    idem = new IdempotencyService(db);
    controller = new PaymentController(new PaymentService(db));
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function seed() {
    const suffix = `capidem-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: `t-${suffix}` })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [loc] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenant.id,
        legalEntityId: le.id,
        name: `L ${suffix}`,
        code: `l-${suffix}`,
      })
      .returning();
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: tenant.id,
        locationId: loc.id,
        orderNumber: 1,
        businessDate: '2026-09-30',
        totalMinor: 10000,
      })
      .returning();
    return {
      tenantId: tenant.id as string,
      locationId: loc.id as string,
      orderId: order.id as string,
    };
  }

  /** What IdempotencyInterceptor + the route do for one request, minus Nest's plumbing. */
  async function post(
    s: Awaited<ReturnType<typeof seed>>,
    key: string,
    opts: { skipStore?: boolean; pauseMs?: number } = {}
  ) {
    const body = {
      tenantId: s.tenantId,
      locationId: s.locationId,
      orderId: s.orderId,
      methodType: 'cash',
      amountMinor: 3000,
    } as any;
    const reserved = await idem.checkAndReserve(
      s.tenantId,
      key,
      'payment.capture',
      idem.hashRequestBody(body),
      { replaySafe: true }
    );
    if (reserved.cached) return reserved.cached.body as any;
    // Keeps every caller "in flight" (reserved, no response yet) at once: the window the race needs.
    if (opts.pauseMs) await new Promise((r) => setTimeout(r, opts.pauseMs));
    const res = await controller.capturePayment(body, {
      tenantId: s.tenantId,
      headers: { 'idempotency-key': key },
    });
    if (!opts.skipStore) await idem.storeResponse(s.tenantId, key, 201, res);
    return res as any;
  }

  const payments = async (s: Awaited<ReturnType<typeof seed>>) => {
    const [r] = await db
      .select({ n: count() })
      .from(schema.payments)
      .where(and(eq(schema.payments.orderId, s.orderId), eq(schema.payments.tenantId, s.tenantId)));
    return Number(r.n);
  };
  const paid = async (s: Awaited<ReturnType<typeof seed>>) =>
    (await db.select().from(schema.orders).where(eq(schema.orders.id, s.orderId)))[0].paidMinor;

  it('a retry after the payment committed but before the response was stored replays it', async () => {
    const s = await seed();
    const key = crypto.randomUUID();

    const first = await post(s, key, { skipStore: true }); // process "dies" here
    // Right away the key still looks in flight: the client is told to wait, nothing runs twice.
    await expect(post(s, key)).rejects.toThrow('IDEMPOTENCY_REQUEST_IN_PROGRESS');
    // Once the reservation is abandoned (past the stale limit) the retry takes it over and replays.
    await db
      .update(schema.idempotencyKeys)
      .set({ createdAt: new Date(Date.now() - IN_FLIGHT_STALE_MS - 5000) })
      .where(eq(schema.idempotencyKeys.idempotencyKey, key));
    const retry = await post(s, key);

    expect(retry.id).toBe(first.id);
    expect(await payments(s)).toBe(1);
    expect(await paid(s)).toBe(3000);
  });

  it('a duplicate arriving while the first is stored as completed gets the cached answer', async () => {
    const s = await seed();
    const key = crypto.randomUUID();
    const first = await post(s, key);
    const again = await post(s, key);
    expect(again.id).toBe(first.id);
    expect(await payments(s)).toBe(1);
  });

  it('a different key is a different payment (two 3000 payments fit in 10000)', async () => {
    const s = await seed();
    await post(s, crypto.randomUUID());
    await post(s, crypto.randomUUID());
    expect(await payments(s)).toBe(2);
    expect(await paid(s)).toBe(6000);
  });

  it('the same key in another tenant is not a replay of this tenant payment', async () => {
    const a = await seed();
    const b = await seed();
    const key = crypto.randomUUID();
    const pa = await post(a, key);
    const pb = await post(b, key);
    expect(pb.id).not.toBe(pa.id);
    expect(await payments(a)).toBe(1);
    expect(await payments(b)).toBe(1);
  });

  describe('after a genuine licence expiry (lapsedFinish)', () => {
    const body = (s: Awaited<ReturnType<typeof seed>>) => ({
      id: crypto.randomUUID(),
      tenantId: s.tenantId,
      locationId: s.locationId,
      orderId: s.orderId,
      methodType: 'cash',
      amountMinor: 3000,
      enforceRemaining: true,
      lapsedFinish: true,
    });

    it('an open bill (items not sent, e.g. drinks only) can still be paid', async () => {
      const s = await seed();
      await db.update(schema.orders).set({ status: 'open' }).where(eq(schema.orders.id, s.orderId));
      await new PaymentService(db).capturePayment(body(s));
      expect(await payments(s)).toBe(1);
    });

    it('a draft bill (not started) cannot be paid (402), nothing is written', async () => {
      const s = await seed();
      await db
        .update(schema.orders)
        .set({ status: 'draft' })
        .where(eq(schema.orders.id, s.orderId));
      await expect(new PaymentService(db).capturePayment(body(s))).rejects.toMatchObject({
        status: 402,
      });
      expect(await payments(s)).toBe(0);
    });

    it('a bill already sent can still be paid', async () => {
      const s = await seed();
      await db.update(schema.orders).set({ status: 'sent' }).where(eq(schema.orders.id, s.orderId));
      await new PaymentService(db).capturePayment(body(s));
      expect(await payments(s)).toBe(1);
    });
  });

  describe('replay must be the SAME payment', () => {
    const base = (s: Awaited<ReturnType<typeof seed>>, id: string) => ({
      id,
      tenantId: s.tenantId,
      locationId: s.locationId,
      orderId: s.orderId,
      methodType: 'cash',
      amountMinor: 3000,
    });

    it('same id with another amount is a 409, nothing is written', async () => {
      const s = await seed();
      const svc = new PaymentService(db);
      const id = crypto.randomUUID();
      await svc.capturePayment(base(s, id));

      await expect(svc.capturePayment({ ...base(s, id), amountMinor: 2000 })).rejects.toMatchObject(
        { status: 409 }
      );
      await expect(
        svc.capturePayment({ ...base(s, id), methodType: 'card' })
      ).rejects.toMatchObject({ status: 409 });
      expect(await payments(s)).toBe(1);
      expect(await paid(s)).toBe(3000);
    });

    it('same id on another order is a 409', async () => {
      const s = await seed();
      const other = await seed();
      const svc = new PaymentService(db);
      const id = crypto.randomUUID();
      await svc.capturePayment(base(s, id));

      await expect(
        svc.capturePayment({ ...base(s, id), orderId: other.orderId, locationId: other.locationId })
      ).rejects.toMatchObject({ status: 409 });
    });

    it('the identical retry still replays', async () => {
      const s = await seed();
      const svc = new PaymentService(db);
      const id = crypto.randomUUID();
      const first = await svc.capturePayment(base(s, id));
      const again = await svc.capturePayment(base(s, id));
      expect(again.id).toBe(first.id);
    });

    it('a unique violation of ANOTHER constraint is thrown unchanged, not turned into a replay', async () => {
      const s = await seed();
      const svc = new PaymentService(db);
      const id = crypto.randomUUID();
      await svc.capturePayment(base(s, id));
      // Same id again, but the INSERT "fails" on some other unique index.
      const other = Object.assign(new Error('duplicate key value violates other_idx'), {
        code: '23505',
        constraint: 'other_idx',
      });
      jest.spyOn(svc as any, 'captureInTransaction').mockRejectedValueOnce(other);
      jest.spyOn(svc as any, 'findPayment');
      // Skip the early replay by pretending the id is new.
      const spy = jest.spyOn(db as any, 'select');
      spy.mockImplementationOnce(() => ({
        from: () => ({ where: () => ({ limit: async () => [] }) }),
      }));

      await expect(svc.capturePayment(base(s, id))).rejects.toBe(other);
      jest.restoreAllMocks();
    });
  });

  describe('paymentIdForIdempotencyKey', () => {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

    it('is deterministic, a valid v5-shaped UUID and different per tenant and key', () => {
      const a = paymentIdForIdempotencyKey('tenant-a', 'k1');
      expect(a).toBe(paymentIdForIdempotencyKey('tenant-a', 'k1'));
      expect(a).toMatch(uuid);
      expect(paymentIdForIdempotencyKey('tenant-b', 'k1')).not.toBe(a);
      expect(paymentIdForIdempotencyKey('tenant-a', 'k2')).not.toBe(a);
    });

    it('refuses an empty tenant or key instead of colliding unrelated requests', () => {
      expect(() => paymentIdForIdempotencyKey('', 'k')).toThrow();
      expect(() => paymentIdForIdempotencyKey('t', '')).toThrow();
    });
  });

  describe('real concurrency', () => {
    it('the loser is SURE to reach the primary-key catch: both pass the pre-read before either inserts', async () => {
      const s = await seed();
      const svc = new PaymentService(db);
      const id = crypto.randomUUID();
      let arrived = 0;
      let open!: () => void;
      const gate = new Promise<void>((r) => (open = r));
      const real = (svc as any).ensureOrder.bind(svc);
      // ensureOrder runs after the pre-read and before the INSERT: hold both callers there.
      jest.spyOn(svc as any, 'ensureOrder').mockImplementation(async (...a: any[]) => {
        if (++arrived === 2) open();
        await gate;
        return real(...a);
      });
      const call = () =>
        svc.capturePayment({
          id,
          tenantId: s.tenantId,
          locationId: s.locationId,
          orderId: s.orderId,
          methodType: 'cash',
          amountMinor: 3000,
        });

      const results = await Promise.allSettled([call(), call()]);
      jest.restoreAllMocks();

      expect(arrived).toBe(2);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(await payments(s)).toBe(1);
    });

    beforeAll(() => requireRealConcurrency());

    it('many simultaneous captures with one payment id: all fulfilled, ONE payment (PK loser replays)', async () => {
      const s = await seed();
      const svc = new PaymentService(db);
      const id = crypto.randomUUID();
      const call = () =>
        svc.capturePayment({
          id,
          tenantId: s.tenantId,
          locationId: s.locationId,
          orderId: s.orderId,
          methodType: 'cash',
          amountMinor: 3000,
        });

      const results = await Promise.allSettled(Array.from({ length: 12 }, call));

      expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
      expect(await payments(s)).toBe(1);
      expect(await paid(s)).toBe(3000);
    });

    it('two simultaneous requests with one key make ONE payment; the others are told to wait and then get it', async () => {
      const s = await seed();
      const key = crypto.randomUUID();

      const slow = { pauseMs: 150 };
      const results = await Promise.allSettled([
        post(s, key, slow),
        post(s, key, slow),
        post(s, key, slow),
      ]);

      const won = results.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>[];
      const waiting = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(won).toHaveLength(1);
      for (const w of waiting) expect(w.reason.message).toBe('IDEMPOTENCY_REQUEST_IN_PROGRESS');
      // Their retry after the first finished replays the same payment.
      const replay = await post(s, key);
      expect(replay.id).toBe(won[0].value.id);
      expect(await payments(s)).toBe(1);
      expect(await paid(s)).toBe(3000);
    });
  });
});
