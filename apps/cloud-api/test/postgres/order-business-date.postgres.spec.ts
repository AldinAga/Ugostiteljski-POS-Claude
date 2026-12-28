import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { OrderService } from '../../src/modules/orders/order.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * An order made without a client-supplied businessDate (an API key, or an older till) gets the
 * restaurant's day, not UTC's. The analytics group by this column, so 00:30 Belgrade time must not
 * land on yesterday. Only Date is faked: the database work needs real timers.
 */
describe('order business date follows the location timezone (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let orders: OrderService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    orders = new OrderService(db, undefined, { consumeForOrder: jest.fn() } as any);
  }, 180_000);
  afterAll(async () => {
    jest.useRealTimers();
    await closePostgresTestDb();
  });
  afterEach(() => jest.useRealTimers());

  async function location(timezone?: string) {
    const suffix = `bd-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: suffix, slug: suffix })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: suffix, isDefault: true })
      .returning();
    const [loc] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenant.id,
        legalEntityId: le.id,
        name: suffix,
        code: suffix,
        ...(timezone ? { timezone } : {}),
      })
      .returning();
    return { tenantId: tenant.id as string, locationId: loc.id as string };
  }

  const createAt = async (iso: string, s: { tenantId: string; locationId: string }, extra = {}) => {
    jest.useFakeTimers({
      now: new Date(iso),
      doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'],
    });
    const o = await orders.create({ ...s, type: 'dine_in', ...extra } as any);
    jest.useRealTimers();
    return (await db.select().from(schema.orders).where(eq(schema.orders.id, o.id)))[0];
  };

  it('00:30 Belgrade (23:30 UTC) is the new day', async () => {
    const o = await createAt('2026-12-27T23:30:00Z', await location());
    expect(o.businessDate).toBe('2026-12-28');
  });

  it('22:59 UTC in winter is still the old Belgrade day (23:59 local)', async () => {
    const o = await createAt('2026-12-27T22:59:00Z', await location());
    expect(o.businessDate).toBe('2026-12-27');
  });

  it("a location's own timezone wins over Belgrade", async () => {
    const o = await createAt('2026-12-27T23:30:00Z', await location('America/New_York'));
    expect(o.businessDate).toBe('2026-12-27');
  });

  it('a date sent by the till is kept as it is', async () => {
    const o = await createAt('2026-12-27T23:30:00Z', await location(), {
      businessDate: '2026-12-20',
    });
    expect(o.businessDate).toBe('2026-12-20');
  });

  it('the numbering counter uses the same day: two orders either side of local midnight both start a day', async () => {
    const s = await location();
    const a = await createAt('2026-12-27T22:59:00Z', s);
    const b = await createAt('2026-12-27T23:01:00Z', s);
    expect([a.businessDate, b.businessDate]).toEqual(['2026-12-27', '2026-12-28']);
    expect(a.orderNumber).toBe(b.orderNumber);
  });
});
