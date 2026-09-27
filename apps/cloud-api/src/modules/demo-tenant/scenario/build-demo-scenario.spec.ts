import { calculateOrderItemTotals, sumTotals } from '../../orders/order-pricing';
import { buildDemoScenario, DEMO_SEED_VERSION, localBusinessDate } from './build-demo-scenario';

// 2026-09-27 17:30 in Belgrade (UTC+2 in September).
const NOW = new Date('2026-09-27T15:30:00.000Z');
const SEED = 42;

describe('buildDemoScenario', () => {
  it('is deterministic for a fixed now and seed', () => {
    expect(buildDemoScenario(NOW, SEED)).toEqual(buildDemoScenario(NOW, SEED));
  });

  it('changes with the seed (the seed is actually used)', () => {
    const a = buildDemoScenario(NOW, 1).orders.map((o) => o.items.map((i) => i.productKey));
    const b = buildDemoScenario(NOW, 2).orders.map((o) => o.items.map((i) => i.productKey));
    expect(a).not.toEqual(b);
  });

  it('stamps the seed version and the local business date', () => {
    const s = buildDemoScenario(NOW, SEED);
    expect(s.seedVersion).toBe(DEMO_SEED_VERSION);
    expect(s.businessDate).toBe('2026-09-27');
    expect(localBusinessDate(new Date('2026-09-27T22:30:00Z'), 'Europe/Belgrade')).toBe(
      '2026-09-28'
    );
  });

  it('has 60 paid orders split 12 breakfast / 27 lunch / 21 dinner', () => {
    const paid = buildDemoScenario(NOW, SEED).orders.filter((o) => o.status === 'closed');
    expect(paid).toHaveLength(60);
    const byBand = paid.reduce<Record<string, number>>((acc, o) => {
      acc[o.band] = (acc[o.band] ?? 0) + 1;
      return acc;
    }, {});
    expect(byBand).toEqual({ breakfast: 12, lunch: 27, dinner: 21 });
  });

  it('never puts an order or payment in the future', () => {
    const s = buildDemoScenario(NOW, SEED);
    for (const o of s.orders) {
      expect(o.openedAt.getTime()).toBeLessThanOrEqual(NOW.getTime());
      if (o.closedAt) expect(o.closedAt.getTime()).toBeLessThanOrEqual(NOW.getTime());
      for (const p of o.payments) expect(p.capturedAt.getTime()).toBeLessThanOrEqual(NOW.getTime());
    }
  });

  it('computes every line and order total with the live pricing code', () => {
    const s = buildDemoScenario(NOW, SEED);
    for (const o of s.orders) {
      for (const it of o.items) {
        expect(it.totals).toEqual(
          calculateOrderItemTotals({
            quantity: it.quantity,
            unitPriceMinor: it.unitPriceMinor,
            taxRateBps: it.taxRateBps,
            modifiers: it.modifiers.map((m) => ({
              priceDeltaMinor: m.priceDeltaMinor,
              quantity: 1,
            })),
          })
        );
      }
      const { tipMinor: _tip, ...expected } = sumTotals(o.items.map((i) => i.totals));
      expect(o.totals).toEqual(expected);
    }
  });

  it('pays every closed order exactly, and no open order at all', () => {
    for (const o of buildDemoScenario(NOW, SEED).orders) {
      const paid = o.payments.reduce((sum, p) => sum + p.amountMinor, 0);
      expect(paid).toBe(o.status === 'closed' ? o.totals.totalMinor : 0);
      for (const p of o.payments) expect(Number.isInteger(p.amountMinor)).toBe(true);
    }
  });

  it('has 6 open tables, 3 of them with a queued / preparing / ready Kitchen ticket', () => {
    const s = buildDemoScenario(NOW, SEED);
    const open = s.orders.filter((o) => o.status !== 'closed');
    expect(open).toHaveLength(6);
    expect(new Set(open.map((o) => o.tableKey)).size).toBe(6);
    expect(s.productionTickets.map((t) => t.status)).toEqual(['queued', 'preparing', 'ready']);
    for (const t of s.productionTickets) {
      expect(t.stationKey).toBe('Kitchen');
      expect(t.itemKeys.length).toBeGreaterThan(0);
      const order = open.find((o) => o.key === t.orderKey)!;
      for (const k of t.itemKeys) {
        expect(order.items.find((i) => i.key === k)!.kitchenStation).toBe('Kitchen');
      }
    }
  });

  it('has one open „request_bill" guest request on an open table', () => {
    const s = buildDemoScenario(NOW, SEED);
    expect(s.guestRequests).toHaveLength(1);
    expect(s.guestRequests[0].type).toBe('request_bill');
    const openTables = s.orders.filter((o) => o.status !== 'closed').map((o) => o.tableKey);
    expect(openTables).toContain(s.guestRequests[0].tableKey);
  });

  it('has a closed morning cash session that reconciles to zero variance and an open evening one', () => {
    const s = buildDemoScenario(NOW, SEED);
    const [morning, evening] = s.cashSessions;
    expect(morning.status).toBe('closed');
    expect(evening.status).toBe('open');
    const cashIn = (key: string) =>
      s.orders
        .flatMap((o) => o.payments)
        .filter((p) => p.cashSessionKey === key)
        .reduce((sum, p) => sum + p.amountMinor, 0);
    expect(morning.expectedCashMinor).toBe(morning.openingFloatMinor + cashIn(morning.key));
    expect(morning.closingCountMinor).toBe(morning.expectedCashMinor);
    expect(morning.varianceMinor).toBe(0);
    expect(evening.closedAt).toBeNull();
    for (const p of s.orders.flatMap((o) => o.payments)) {
      expect(p.cashSessionKey === null).toBe(p.method !== 'CASH');
    }
  });

  it('has exactly 3 inventory items below their reorder level', () => {
    const below = buildDemoScenario(NOW, SEED).inventory.items.filter(
      (i) => i.onHand < i.reorderLevel
    );
    expect(below.map((i) => i.sku).sort()).toEqual(['INV-KACK', 'INV-KAFA', 'INV-MLEKO']);
  });

  it('uses the required modifier groups defaults and only modifiers from assigned groups', () => {
    const s = buildDemoScenario(NOW, SEED);
    const groups = new Map(s.modifierGroups.map((g) => [g.key, g]));
    for (const it of s.orders.flatMap((o) => o.items)) {
      const product = s.products.find((p) => p.key === it.productKey)!;
      for (const m of it.modifiers) expect(product.modifierGroupKeys).toContain(m.groupKey);
      for (const gk of product.modifierGroupKeys) {
        const g = groups.get(gk)!;
        const chosen = it.modifiers.filter((m) => m.groupKey === gk).length;
        expect(chosen).toBeGreaterThanOrEqual(g.minSelect);
        expect(chosen).toBeLessThanOrEqual(g.maxSelect);
      }
    }
  });

  it('works early in the morning (before 09:00 local) without future timestamps', () => {
    const early = new Date('2026-09-27T05:10:00.000Z'); // 07:10 Belgrade
    const s = buildDemoScenario(early, SEED);
    expect(s.businessDate).toBe('2026-09-27');
    for (const o of s.orders) expect(o.openedAt.getTime()).toBeLessThanOrEqual(early.getTime());
  });
});
