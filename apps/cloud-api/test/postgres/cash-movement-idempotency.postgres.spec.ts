import { and, eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { PaymentService } from '../../src/modules/payments/payment.service';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Cash movement idempotency key (migration 0053). The till sends a key derived from the storno
 * document id for the refund cash-out, so a lost response or a second tap cannot pay the cashier
 * twice. The unique index is the claim; these run the real index, which no fake-DB harness
 * evaluates.
 */
describe('Cash movements: idempotency key (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let payments: PaymentService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    payments = new PaymentService(db);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function seedTenant() {
    const suffix = `cm-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Tenant ${suffix}`, slug: `tenant-${suffix}` })
      .returning();
    const [legalEntity] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [location] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenant.id,
        legalEntityId: legalEntity.id,
        name: `Location ${suffix}`,
        code: `loc-${suffix}`,
      })
      .returning();
    const session = await payments.openCashSession({
      tenantId: tenant.id,
      locationId: location.id,
    });
    return {
      tenantId: tenant.id as string,
      sessionId: session.id as string,
      locationId: location.id as string,
    };
  }

  const refundOut = (
    s: { tenantId: string; sessionId: string },
    over: Record<string, unknown> = {}
  ) =>
    payments.createCashMovement({
      cashSessionId: s.sessionId,
      tenantId: s.tenantId,
      type: 'refund',
      amountMinor: 5000,
      note: 'Povracaj',
      idempotencyKey: 'fiscal-refund-cashout:doc-1',
      ...over,
    } as any);

  async function refundRows(tenantId: string) {
    return db
      .select({ id: schema.cashMovements.id })
      .from(schema.cashMovements)
      .innerJoin(
        schema.cashSessions,
        eq(schema.cashMovements.cashSessionId, schema.cashSessions.id)
      )
      .where(
        and(eq(schema.cashSessions.tenantId, tenantId), eq(schema.cashMovements.type, 'refund'))
      );
  }

  it('a repeated request returns the ORIGINAL movement and writes no second row', async () => {
    const s = await seedTenant();
    const first = await refundOut(s);
    const again = await refundOut(s);

    expect(again.id).toBe(first.id);
    expect(again.amountMinor).toBe(5000);
    expect(await refundRows(s.tenantId)).toHaveLength(1);
  });

  it('requests without a key are never merged (behaviour unchanged)', async () => {
    const s = await seedTenant();
    await refundOut(s, { idempotencyKey: undefined });
    await refundOut(s, { idempotencyKey: undefined });
    expect(await refundRows(s.tenantId)).toHaveLength(2);
  });

  it('the same key in two different tenants gives two movements', async () => {
    const a = await seedTenant();
    const b = await seedTenant();
    const fromA = await refundOut(a);
    const fromB = await refundOut(b);

    expect(fromB.id).not.toBe(fromA.id);
    expect(await refundRows(a.tenantId)).toHaveLength(1);
    expect(await refundRows(b.tenantId)).toHaveLength(1);
    // A repeat is answered from its OWN tenant's movement, never from the other tenant's row.
    expect((await refundOut(a)).id).toBe(fromA.id);
    expect((await refundOut(b)).id).toBe(fromB.id);
  });

  // A replay is only a replay when it is the SAME request: same shift, same location, same
  // employee. Anything else is a different request wearing a known key, and answering it with the
  // original movement would hand another shift's row (or its amount and note) to the caller.
  it('the same key on another shift of the same location is a 409, not the first movement', async () => {
    const s = await seedTenant();
    await refundOut(s);
    await payments.closeCashSession(s.sessionId, { closingCountMinor: 0 }, s.tenantId);
    const next = await payments.openCashSession({
      tenantId: s.tenantId,
      locationId: s.locationId,
    });

    await expect(refundOut({ tenantId: s.tenantId, sessionId: next.id })).rejects.toMatchObject({
      status: 409,
      response: { code: 'IDEMPOTENCY_KEY_REUSED' },
    });
    expect(await refundRows(s.tenantId)).toHaveLength(1);
  });

  it('the same key on another location of the same tenant is a 409', async () => {
    const s = await seedTenant();
    await refundOut(s);
    const [le] = await db
      .select({ id: schema.legalEntities.id })
      .from(schema.legalEntities)
      .where(eq(schema.legalEntities.tenantId, s.tenantId));
    const [other] = await db
      .insert(schema.locations)
      .values({
        tenantId: s.tenantId,
        legalEntityId: le.id,
        name: 'Druga lokacija',
        code: `loc2-${Date.now()}`,
      })
      .returning();
    const otherSession = await payments.openCashSession({
      tenantId: s.tenantId,
      locationId: other.id,
    });

    await expect(
      refundOut({ tenantId: s.tenantId, sessionId: otherSession.id })
    ).rejects.toMatchObject({ status: 409, response: { code: 'IDEMPOTENCY_KEY_REUSED' } });
    expect(await refundRows(s.tenantId)).toHaveLength(1);
  });

  it('the same key from another employee is a 409; the same employee gets the original', async () => {
    const s = await seedTenant();
    const mk = async (firstName: string) =>
      (
        await db
          .insert(schema.employees)
          .values({ tenantId: s.tenantId, firstName, lastName: 'T' })
          .returning()
      )[0].id as string;
    const [e1, e2] = [await mk('Prvi'), await mk('Drugi')];
    const first = await refundOut(s, { employeeId: e1 });

    expect((await refundOut(s, { employeeId: e1 })).id).toBe(first.id);
    await expect(refundOut(s, { employeeId: e2 })).rejects.toMatchObject({
      status: 409,
      response: { code: 'IDEMPOTENCY_KEY_REUSED' },
    });
    // Leaving the employee out is a different request too, not "anyone".
    await expect(refundOut(s)).rejects.toMatchObject({ status: 409 });
    expect(await refundRows(s.tenantId)).toHaveLength(1);
  });

  it('refuses the same key with a different amount or type instead of returning a lookalike', async () => {
    const s = await seedTenant();
    await refundOut(s);

    await expect(refundOut(s, { amountMinor: 9000 })).rejects.toMatchObject({
      status: 409,
      response: { code: 'IDEMPOTENCY_KEY_REUSED' },
    });
    await expect(refundOut(s, { type: 'pay_out' })).rejects.toMatchObject({ status: 409 });
    expect(await refundRows(s.tenantId)).toHaveLength(1);
  });

  it('a session of another tenant is still refused before any claim (tenant predicate)', async () => {
    const a = await seedTenant();
    const b = await seedTenant();
    await expect(refundOut({ tenantId: b.tenantId, sessionId: a.sessionId })).rejects.toMatchObject(
      { status: 404 }
    );
    expect(await refundRows(a.tenantId)).toHaveLength(0);
    expect(await refundRows(b.tenantId)).toHaveLength(0);
  });

  describe('under real concurrency', () => {
    beforeAll(() => {
      requireRealConcurrency();
    });

    it('two identical requests at the same instant: one movement, both get it', async () => {
      const s = await seedTenant();
      const results = await Promise.all([
        refundOut(s, {}),
        new PaymentService(db).createCashMovement({
          cashSessionId: s.sessionId,
          tenantId: s.tenantId,
          type: 'refund',
          amountMinor: 5000,
          note: 'Povracaj',
          idempotencyKey: 'fiscal-refund-cashout:doc-1',
        } as any),
      ]);

      expect(results[0].id).toBe(results[1].id);
      expect(await refundRows(s.tenantId)).toHaveLength(1);
    });
  });
});
