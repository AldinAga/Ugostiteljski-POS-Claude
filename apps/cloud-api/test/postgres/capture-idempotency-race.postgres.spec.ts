import * as crypto from 'node:crypto';
import { and, count, eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { IdempotencyService } from '../../src/common/idempotency/idempotency.service';
import { PaymentController } from '../../src/modules/payments/payment.controller';
import { PaymentService } from '../../src/modules/payments/payment.service';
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
      idem.hashRequestBody(body)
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

  describe('real concurrency', () => {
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

    it('two simultaneous requests with one key make ONE payment and both get it', async () => {
      const s = await seed();
      const key = crypto.randomUUID();

      const slow = { pauseMs: 150 };
      const results = await Promise.allSettled([
        post(s, key, slow),
        post(s, key, slow),
        post(s, key, slow),
      ]);

      expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
      const ids = new Set(results.map((r) => (r as PromiseFulfilledResult<any>).value.id));
      expect(ids.size).toBe(1);
      expect(await payments(s)).toBe(1);
      expect(await paid(s)).toBe(3000);
    });
  });
});
