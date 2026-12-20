import { calculateOrderItemTotals, sumTotals } from '../../orders/order-pricing';
import {
  DEMO_AREAS,
  DEMO_CATEGORIES,
  DEMO_EMPLOYEES,
  DEMO_INVENTORY,
  DEMO_MODIFIER_GROUPS,
  DEMO_PAYMENT_METHODS,
  DEMO_PRODUCTS,
  DEMO_ROLES,
  DEMO_STATIONS,
  DEMO_TAX_PROFILES,
} from './demo-menu';
import { createRng, pick, type Rng } from './rng';
import type {
  DemoBand,
  DemoCashSession,
  DemoGuestRequest,
  DemoOrder,
  DemoOrderItem,
  DemoOrderItemModifier,
  DemoPayment,
  DemoProduct,
  DemoProductionTicket,
  DemoScenario,
} from './demo-scenario.types';

export { DEMO_EMPLOYEES };

/** Bump when the generated content changes shape; stored in tenants.demo_seed_version. */
export const DEMO_SEED_VERSION = 1;

const MINUTE = 60_000;
const OPENING_HOUR = 7;
/** Longest open→close span of a paid order; bands are placed so closedAt <= now. */
const MAX_VISIT_MINUTES = 75;
const OPENING_FLOAT_MINOR = 2_000_000; // 20 000 RSD

const BANDS: Array<{ band: Exclude<DemoBand, 'open'>; count: number; from: number; to: number }> = [
  { band: 'breakfast', count: 12, from: 0, to: 0.25 },
  { band: 'lunch', count: 27, from: 0.35, to: 0.6 },
  { band: 'dinner', count: 21, from: 0.75, to: 1 },
];

const BREAKFAST_POOL = ['B-ESPR', 'B-CAPP', 'B-LATT', 'B-WATER', 'D-TIRA'];
const KITCHEN_POOL = ['P-MARG', 'P-CAPR', 'G-CEVAP', 'G-PILE'];
const NOTES = ['Bez luka', 'Dobro pečeno', 'Bez ljutog'];

/** YYYY-MM-DD of `now` in `timezone` — the key analytics groups orders by. */
export function localBusinessDate(now: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function localMinutesOfDay(now: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const hour = Number(parts.find((x) => x.type === 'hour')!.value);
  const minute = Number(parts.find((x) => x.type === 'minute')!.value);
  return hour * 60 + minute;
}

/**
 * The trading window the paid orders are spread over: from 07:00 local to now.
 * Before 09:00 there is not enough "today" to show three peaks, so the window
 * falls back to the last 12 hours — timestamps then start yesterday evening, but
 * businessDate stays today (spec: businessDate = today), which is what reports use.
 */
function tradingWindowMinutes(now: Date, timezone: string): number {
  const sinceOpening = localMinutesOfDay(now, timezone) - OPENING_HOUR * 60;
  return sinceOpening >= 120 ? sinceOpening : 12 * 60;
}

function chooseModifiers(rng: Rng, product: DemoProduct): DemoOrderItemModifier[] {
  const chosen: DemoOrderItemModifier[] = [];
  for (const groupKey of product.modifierGroupKeys) {
    const group = DEMO_MODIFIER_GROUPS.find((g) => g.key === groupKey)!;
    const fallback = group.modifiers.find((m) => m.isDefault) ?? group.modifiers[0];
    if (group.isRequired) {
      const m = rng() < 0.3 ? pick(rng, group.modifiers) : fallback;
      chosen.push({
        groupKey,
        modifierKey: m.key,
        name: m.name,
        priceDeltaMinor: m.priceDeltaMinor,
      });
    } else if (rng() < 0.25) {
      const m = pick(
        rng,
        group.modifiers.filter((x) => !x.isDefault)
      );
      chosen.push({
        groupKey,
        modifierKey: m.key,
        name: m.name,
        priceDeltaMinor: m.priceDeltaMinor,
      });
    }
  }
  return chosen;
}

function buildItem(
  rng: Rng,
  orderKey: string,
  index: number,
  sku: string,
  status: DemoOrderItem['status']
): DemoOrderItem {
  const product = DEMO_PRODUCTS.find((x) => x.sku === sku)!;
  const tax = DEMO_TAX_PROFILES.find((t) => t.key === product.taxKey)!;
  const modifiers = chooseModifiers(rng, product);
  const quantity = rng() < 0.2 ? 2 : 1;
  const note = product.kitchenStation === 'Kitchen' && rng() < 0.1 ? pick(rng, NOTES) : null;
  const totals = calculateOrderItemTotals({
    quantity,
    unitPriceMinor: product.basePriceMinor,
    taxRateBps: tax.rateBps,
    modifiers: modifiers.map((m) => ({ priceDeltaMinor: m.priceDeltaMinor, quantity: 1 })),
  });
  return {
    key: `${orderKey}-i${index + 1}`,
    productKey: product.key,
    productName: product.name,
    quantity,
    unitPriceMinor: product.basePriceMinor,
    taxRateBps: tax.rateBps,
    modifiers,
    note,
    kitchenStation: product.kitchenStation,
    status,
    totals,
  };
}

function orderTotals(items: DemoOrderItem[]) {
  const { tipMinor: _tip, ...totals } = sumTotals(items.map((i) => i.totals));
  return totals;
}

/**
 * Four guests, one bill: the first pays cash for the pasta, the water and half of the cevapi;
 * the second pays the other half of the cevapi by card; the third pays the dessert by card.
 * One line shared by two payments is the case that shows why allocations are per line.
 */
function buildSplitBill(
  rng: Rng,
  now: Date,
  orderNumber: number,
  tableKey: string
): DemoScenario['splitBill'] {
  const key = `o${orderNumber}`;
  const items = ['P-MARG', 'G-CEVAP', 'D-TIRA', 'B-WATER'].map((sku, idx) =>
    buildItem(rng, key, idx, sku, 'served')
  );
  const [pasta, cevapi, dessert, water] = items;
  const half = Math.floor(cevapi.totals.totalMinor / 2);
  const line = (it: DemoOrderItem, amountMinor = it.totals.totalMinor) => ({
    itemKey: it.key,
    amountMinor,
  });
  return {
    order: {
      key,
      orderNumber,
      tableKey,
      employeeKey: 'waiter',
      status: 'sent',
      band: 'open',
      guestCount: 4,
      openedAt: new Date(now.getTime() - 50 * MINUTE),
      closedAt: null,
      items,
      totals: orderTotals(items),
      payments: [],
    },
    shares: [
      {
        method: 'CASH',
        reference: null,
        allocations: [line(pasta), line(water), line(cevapi, half)],
      },
      {
        method: 'CARD',
        reference: `AUTH-${String(100000 + orderNumber * 7919).slice(-6)}`,
        allocations: [line(cevapi, cevapi.totals.totalMinor - half)],
      },
      {
        method: 'CARD',
        reference: `AUTH-${String(100000 + orderNumber * 7919 + 1).slice(-6)}`,
        allocations: [line(dessert)],
      },
    ],
  };
}

export function buildDemoScenario(
  now: Date,
  rngSeed: number,
  timezone = 'Europe/Belgrade'
): DemoScenario {
  const rng = createRng(rngSeed);
  const windowMinutes = tradingWindowMinutes(now, timezone);
  const windowStart = new Date(now.getTime() - windowMinutes * MINUTE);
  const span = windowMinutes - MAX_VISIT_MINUTES;
  const midShift = new Date(windowStart.getTime() + (windowMinutes / 2) * MINUTE);
  const allTables = DEMO_AREAS.flatMap((a) => a.tables.map((t) => t.key));
  const openTables = DEMO_AREAS[0].tables.slice(0, 6).map((t) => t.key);

  const orders: DemoOrder[] = [];
  let orderNumber = 0;

  for (const band of BANDS) {
    for (let i = 0; i < band.count; i++) {
      orderNumber += 1;
      const key = `o${orderNumber}`;
      // Evenly spaced inside the band with a little jitter; ordered in time.
      const f = band.from + ((i + 0.2 + rng() * 0.6) / band.count) * (band.to - band.from);
      const openedAt = new Date(windowStart.getTime() + Math.floor(f * span) * MINUTE);
      const closedAt = new Date(openedAt.getTime() + (25 + Math.floor(rng() * 50)) * MINUTE);
      const pool = band.band === 'breakfast' ? BREAKFAST_POOL : DEMO_PRODUCTS.map((x) => x.sku);
      const itemCount = 1 + Math.floor(rng() * 4);
      const items = Array.from({ length: itemCount }, (_, idx) =>
        buildItem(rng, key, idx, pick(rng, pool), 'served')
      );
      const totals = orderTotals(items);
      const method: DemoPayment['method'] = rng() < 0.6 ? 'CARD' : 'CASH';
      const payments: DemoPayment[] = [
        {
          method,
          amountMinor: totals.totalMinor,
          capturedAt: closedAt,
          cashSessionKey:
            method === 'CASH' ? (closedAt < midShift ? 'cs-morning' : 'cs-evening') : null,
          reference:
            method === 'CARD' ? `AUTH-${String(100000 + orderNumber * 7919).slice(-6)}` : null,
        },
      ];
      orders.push({
        key,
        orderNumber,
        tableKey: pick(rng, allTables),
        employeeKey: rng() < 0.5 ? 'waiter' : 'cashier',
        status: 'closed',
        band: band.band,
        guestCount: 1 + Math.floor(rng() * 4),
        openedAt,
        closedAt,
        items,
        totals,
        payments,
      });
    }
  }

  // Six open tables in the dining room; the first three carry a Kitchen item
  // so each can have a KDS ticket.
  openTables.forEach((tableKey, i) => {
    orderNumber += 1;
    const key = `o${orderNumber}`;
    const openedAt = new Date(now.getTime() - (10 + i * 7) * MINUTE);
    const first = i < 3 ? pick(rng, KITCHEN_POOL) : pick(rng, BREAKFAST_POOL);
    const rest = Array.from({ length: Math.floor(rng() * 3) }, () =>
      pick(
        rng,
        DEMO_PRODUCTS.map((x) => x.sku)
      )
    );
    const items = [first, ...rest].map((sku, idx) => buildItem(rng, key, idx, sku, 'sent'));
    orders.push({
      key,
      orderNumber,
      tableKey,
      employeeKey: 'waiter',
      status: 'sent',
      band: 'open',
      guestCount: 2 + Math.floor(rng() * 3),
      openedAt,
      closedAt: null,
      items,
      totals: orderTotals(items),
      payments: [],
    });
  });

  const openOrders = orders.filter((o) => o.status === 'sent');
  const ticketStatuses: DemoProductionTicket['status'][] = ['queued', 'preparing', 'ready'];
  const productionTickets: DemoProductionTicket[] = ticketStatuses.map((status, i) => {
    const order = openOrders[i];
    const sentAt = new Date(order.openedAt.getTime() + 2 * MINUTE);
    return {
      key: `t${i + 1}`,
      orderKey: order.key,
      stationKey: 'Kitchen',
      status,
      sentAt,
      firstStartedAt: status === 'queued' ? null : new Date(sentAt.getTime() + 3 * MINUTE),
      readyAt: status === 'ready' ? new Date(sentAt.getTime() + 8 * MINUTE) : null,
      itemKeys: order.items.filter((it) => it.kitchenStation === 'Kitchen').map((it) => it.key),
    };
  });

  const guestRequests: DemoGuestRequest[] = [
    {
      tableKey: openOrders[3].tableKey!,
      type: 'request_bill',
      createdAt: new Date(now.getTime() - 3 * MINUTE),
    },
  ];

  const cashIn = (key: string) =>
    orders
      .flatMap((o) => o.payments)
      .filter((p) => p.cashSessionKey === key)
      .reduce((s, p) => s + p.amountMinor, 0);
  const expectedMorning = OPENING_FLOAT_MINOR + cashIn('cs-morning');
  const cashSessions: DemoCashSession[] = [
    {
      key: 'cs-morning',
      employeeKey: 'cashier',
      status: 'closed',
      openingFloatMinor: OPENING_FLOAT_MINOR,
      openedAt: new Date(windowStart.getTime() - 15 * MINUTE),
      closedAt: midShift,
      expectedCashMinor: expectedMorning,
      closingCountMinor: expectedMorning,
      varianceMinor: 0,
      note: 'Demo kasa — jutarnja smena',
    },
    {
      key: 'cs-evening',
      employeeKey: 'cashier',
      status: 'open',
      openingFloatMinor: OPENING_FLOAT_MINOR,
      openedAt: new Date(midShift.getTime() + 5 * MINUTE),
      closedAt: null,
      expectedCashMinor: null,
      closingCountMinor: null,
      varianceMinor: null,
      note: 'Demo kasa — večernja smena',
    },
  ];

  // Drawn last, so every order above is identical to what the seed produced before this bill existed.
  const splitBill = buildSplitBill(rng, now, ++orderNumber, allTables[allTables.length - 1]);

  // Deep copy at the boundary: the menu constants are module-level singletons,
  // and a caller (the writer, a test) mutating the returned scenario must never
  // change what the next build — for another tenant — produces.
  return structuredClone({
    seedVersion: DEMO_SEED_VERSION,
    businessDate: localBusinessDate(now, timezone),
    generatedAt: now,
    taxProfiles: DEMO_TAX_PROFILES,
    categories: DEMO_CATEGORIES,
    modifierGroups: DEMO_MODIFIER_GROUPS,
    products: DEMO_PRODUCTS,
    paymentMethods: DEMO_PAYMENT_METHODS,
    roles: DEMO_ROLES,
    employees: DEMO_EMPLOYEES,
    stations: DEMO_STATIONS,
    areas: DEMO_AREAS,
    orders,
    splitBill,
    cashSessions,
    productionTickets,
    guestRequests,
    inventory: DEMO_INVENTORY,
  });
}
