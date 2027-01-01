import { and, eq } from 'drizzle-orm';
import * as crypto from 'node:crypto';
import * as schema from '../../src/database/schema';
import {
  IdempotencyService,
  IN_FLIGHT_STALE_MS,
} from '../../src/common/idempotency/idempotency.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * A repeat of a request whose first run is still going must not run the handler again (a surplus
 * order). Real SQL: the unique index is the arbiter between parallel requests.
 */
describe('Idempotency while the first request is still running (real Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let tenantId: string;
  beforeAll(async () => {
    db = await getPostgresTestDb();
    const suffix = `idem-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: `t-${suffix}` })
      .returning();
    tenantId = tenant.id;
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  const service = () => new IdempotencyService(db);
  const key = () => `k-${crypto.randomUUID()}`;
  const reserve = (k: string) => service().checkAndReserve(tenantId, k, 'order.create', 'hash-a');

  it('of eight parallel requests with one key exactly one runs, the rest are told to wait', async () => {
    const k = key();
    const outcomes = await Promise.allSettled(Array.from({ length: 8 }, () => reserve(k)));
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    const lost = outcomes.filter((o) => o.status === 'rejected') as PromiseRejectedResult[];
    expect(lost).toHaveLength(7);
    for (const l of lost) expect(l.reason.message).toBe('IDEMPOTENCY_REQUEST_IN_PROGRESS');
  });

  it('after the first finished, a repeat gets the stored response', async () => {
    const k = key();
    await reserve(k);
    await service().storeResponse(tenantId, k, 201, { id: 'order-1' });
    const again = await reserve(k);
    expect(again.cached).toEqual({ status: 201, body: { id: 'order-1' } });
  });

  it('a failed first request releases the key so the retry runs', async () => {
    const k = key();
    await reserve(k);
    await service().release(tenantId, k);
    expect((await reserve(k)).cached).toBeNull();
  });

  it('release never removes a reservation that already has a response', async () => {
    const k = key();
    await reserve(k);
    await service().storeResponse(tenantId, k, 201, { id: 'order-2' });
    await service().release(tenantId, k);
    expect((await reserve(k)).cached?.status).toBe(201);
  });

  it('an abandoned reservation is taken over by exactly one of two parallel retries', async () => {
    const k = key();
    await reserve(k);
    await db
      .update(schema.idempotencyKeys)
      .set({ createdAt: new Date(Date.now() - IN_FLIGHT_STALE_MS - 5000) })
      .where(
        and(
          eq(schema.idempotencyKeys.tenantId, tenantId),
          eq(schema.idempotencyKeys.idempotencyKey, k)
        )
      );
    const outcomes = await Promise.allSettled([reserve(k), reserve(k)]);
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
  });
});
