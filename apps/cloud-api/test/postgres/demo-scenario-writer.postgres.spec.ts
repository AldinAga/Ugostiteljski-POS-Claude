import { and, eq, lt, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { buildDemoScenario } from '../../src/modules/demo-tenant/scenario/build-demo-scenario';
import {
  hashDemoSecrets,
  writeDemoScenario,
} from '../../src/modules/demo-tenant/demo-scenario.writer';
import { OrderService } from '../../src/modules/orders/order.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';
import { countTenantRows, createTenantShell } from './demo-fixtures';

describe('writeDemoScenario (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  const now = new Date('2026-09-27T15:30:00.000Z');

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('writes exactly the rows it reports, all scoped to the tenant', async () => {
    const { tenantId, locationId } = await createTenantShell(db, 'writer', true);
    const scenario = buildDemoScenario(now, 7);
    const secrets = await hashDemoSecrets(scenario);
    const result = await db.transaction((tx) =>
      writeDemoScenario(tx as any, { tenantId, locationId, scenario, secrets })
    );
    const counts = await countTenantRows(db, tenantId);
    for (const [table, n] of Object.entries(result.counts)) {
      expect({ table, n: counts[table] }).toEqual({ table, n });
    }
    expect(result.counts.orders).toBe(67); // 60 paid + 6 open + the split bill
    expect(result.counts.production_tickets).toBe(3);
    expect(result.counts.guest_requests).toBe(1);
    expect(result.counts.cash_sessions).toBe(2);
  });

  it('stores order totals equal to the sum of their items', async () => {
    const { tenantId, locationId } = await createTenantShell(db, 'totals', true);
    const scenario = buildDemoScenario(now, 7);
    await db.transaction(async (tx) =>
      writeDemoScenario(tx as any, {
        tenantId,
        locationId,
        scenario,
        secrets: await hashDemoSecrets(scenario),
      })
    );
    const { rows } = (await db.execute(sql`
      select o.id from orders o
      where o.tenant_id = ${tenantId}
        and o.total_minor <> (select coalesce(sum(line_total_minor), 0) from order_items i where i.order_id = o.id)
    `)) as unknown as { rows: unknown[] };
    expect(rows).toEqual([]);
  });

  it('settles the split bill line by line through PaymentService, by cash and by card', async () => {
    const { tenantId, locationId } = await createTenantShell(db, 'split', true);
    const scenario = buildDemoScenario(now, 7);
    await db.transaction(async (tx) =>
      writeDemoScenario(tx as any, {
        tenantId,
        locationId,
        scenario,
        secrets: await hashDemoSecrets(scenario),
      })
    );
    const [order] = await db
      .select()
      .from(schema.orders)
      .where(
        and(
          eq(schema.orders.tenantId, tenantId),
          eq(schema.orders.orderNumber, scenario.splitBill.order.orderNumber)
        )
      );
    expect(order.status).toBe('closed');
    expect(order.paidMinor).toBe(order.totalMinor);
    expect(order.totalMinor).toBe(scenario.splitBill.order.totals.totalMinor);

    const pays = await db
      .select()
      .from(schema.payments)
      .where(and(eq(schema.payments.orderId, order.id), eq(schema.payments.tenantId, tenantId)));
    expect(pays.map((p) => p.methodType).sort()).toEqual(['card', 'card', 'cash']);
    expect(pays.every((p) => p.status === 'captured' && Number.isInteger(p.amountMinor))).toBe(
      true
    );

    const allocs = await db
      .select()
      .from(schema.paymentAllocations)
      .where(
        and(
          eq(schema.paymentAllocations.orderId, order.id),
          eq(schema.paymentAllocations.tenantId, tenantId)
        )
      );
    // every allocation names a line (a whole-amount row would mean the lines were bypassed)
    expect(allocs.length).toBe(5); // pasta, water, cevapi x2 (cash half, card half), dessert
    expect(allocs.every((a) => a.orderItemId !== null)).toBe(true);
    const byLine = new Map<string, Set<string>>();
    for (const a of allocs) {
      byLine.set(a.orderItemId!, (byLine.get(a.orderItemId!) ?? new Set()).add(a.paymentId));
    }
    expect([...byLine.values()].map((s) => s.size).sort()).toEqual([1, 1, 1, 2]);

    // the service's own view of the bill: nothing left on any line
    const balances = await new OrderService(db as any).getItemBalances(order.id, tenantId);
    expect(balances).toHaveLength(4);
    expect(
      balances.every((b) => b.remainingMinor === 0 && b.allocatedMinor === b.lineTotalMinor)
    ).toBe(true);

    // the cash share went into the open drawer of this tenant
    const cash = pays.find((p) => p.methodType === 'cash')!;
    const moves = await db
      .select()
      .from(schema.cashMovements)
      .where(eq(schema.cashMovements.paymentId, cash.id));
    expect(moves).toHaveLength(1);
    expect(moves[0].cashSessionId).toBe(cash.cashSessionId);
  });

  it('leaves exactly three inventory levels below their reorder level', async () => {
    const { tenantId, locationId } = await createTenantShell(db, 'stock', true);
    const scenario = buildDemoScenario(now, 7);
    await db.transaction(async (tx) =>
      writeDemoScenario(tx as any, {
        tenantId,
        locationId,
        scenario,
        secrets: await hashDemoSecrets(scenario),
      })
    );
    const below = await db
      .select({ id: schema.inventoryLevels.id })
      .from(schema.inventoryLevels)
      .innerJoin(
        schema.inventoryProducts,
        eq(schema.inventoryProducts.id, schema.inventoryLevels.inventoryProductId)
      )
      .where(
        and(
          eq(schema.inventoryLevels.tenantId, tenantId),
          lt(schema.inventoryLevels.quantityOnHand, schema.inventoryProducts.reorderLevel)
        )
      );
    expect(below).toHaveLength(3);
  });
});
