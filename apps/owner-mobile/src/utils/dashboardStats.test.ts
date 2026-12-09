import { describe, expect, it } from 'vitest';
import {
  averageBill,
  cashCardSplit,
  deltaTone,
  locationRows,
  occupiedTables,
  scopedStatCards,
  topItems,
} from './dashboardStats';
import type { DashboardStats } from '../types';

const stats: DashboardStats = {
  totalRevenue: 1000,
  ordersToday: 10,
  activeTables: { active: 1, total: 5 },
  averageRating: 4.5,
  revenueChange: '+5%',
  ordersChange: '-2%',
  ratingChange: '+0.1',
};
const byLocation = [
  {
    locationId: 'a',
    locationName: 'A',
    revenue: 300,
    orderCount: 3,
    averageTicket: 100,
    revenueChangePct: '-10%',
  },
];
const money = (n: number) => `${n} RSD`;

describe('scopedStatCards', () => {
  it('uses tenant totals for all locations, without the table tile', () => {
    const cards = scopedStatCards(stats, byLocation, 'all', money);
    expect(cards.map((c) => c.value)).toEqual(['1000 RSD', '10', '4.5']);
    expect(cards.some((c) => c.label === 'Aktivni stolovi')).toBe(false);
  });

  it('uses that location’s own numbers for one location and drops the tenant-wide rating', () => {
    const cards = scopedStatCards(stats, byLocation, 'a', money);
    expect(cards.map((c) => c.value)).toEqual(['300 RSD', '3']);
    expect(cards[0]).toMatchObject({ change: '-10%', tone: 'negative' });
  });

  it('hides the rating tile when there are no ratings (cloud-api sends 0)', () => {
    const cards = scopedStatCards(
      { ...stats, averageRating: 0, ratingChange: '0%' },
      byLocation,
      'all',
      money
    );
    expect(cards.map((c) => c.label)).toEqual(['Ukupni prihod', 'Porudžbine danas']);
  });
});

describe('cashCardSplit', () => {
  const withSplit: DashboardStats = { ...stats, cashRevenue: 1234, cardRevenue: 50.5 };

  it('formats cash and card from major units as „1.234,00 RSD“ and gives the card share', () => {
    const split = cashCardSplit(withSplit, 'all');
    expect(split).not.toBeNull();
    expect(split!.cashValue).toBe('1.234,00 RSD');
    expect(split!.cardValue).toBe('50,50 RSD');
    // 50.5 / (1234 + 50.5) = 3.93 % — the bar is cash-vs-card, not vs total revenue.
    expect(split!.cardShare).toBeCloseTo(50.5 / 1284.5, 5);
  });

  it('is hidden for a single location: the API has no per-location cash/card split', () => {
    expect(cashCardSplit(withSplit, 'a')).toBeNull();
  });

  it('is hidden when the server (or an old cached snapshot) sent no split', () => {
    expect(cashCardSplit(stats, 'all')).toBeNull();
    expect(cashCardSplit(null, 'all')).toBeNull();
  });

  it('shows zeros and an empty bar on a day without payments instead of NaN', () => {
    const split = cashCardSplit({ ...stats, cashRevenue: 0, cardRevenue: 0 }, 'all');
    expect(split).toMatchObject({ cashValue: '0,00 RSD', cardValue: '0,00 RSD', cardShare: 0 });
  });
});

describe('averageBill', () => {
  it('divides total revenue by orders for all locations', () => {
    expect(averageBill(stats, byLocation, 'all')).toBe(100);
  });

  it('is 0, not NaN/Infinity, with zero orders', () => {
    expect(averageBill({ ...stats, ordersToday: 0 }, byLocation, 'all')).toBe(0);
    expect(averageBill({ ...stats, ordersToday: 0, totalRevenue: 0 }, byLocation, 'all')).toBe(0);
  });

  it('uses the selected location’s averageTicket, null when it has no row', () => {
    expect(averageBill(stats, [{ ...byLocation[0], averageTicket: 77 }], 'a')).toBe(77);
    expect(averageBill(stats, byLocation, 'zzz')).toBeNull();
    expect(averageBill(null, byLocation, 'all')).toBeNull();
  });
});

describe('occupiedTables', () => {
  it('formats active / total', () => {
    expect(occupiedTables(stats)).toBe('1 / 5');
  });

  it('is null when there are no tables, so the caller falls back to the live tile', () => {
    expect(occupiedTables({ ...stats, activeTables: { active: 0, total: 0 } })).toBeNull();
    expect(occupiedTables(null)).toBeNull();
  });
});

describe('topItems', () => {
  const row = (productId: string | null, productName: string, q: number, r: number) => ({
    productId,
    productName,
    quantitySold: q,
    revenueMinor: r,
  });

  it('is empty for no rows', () => {
    expect(topItems([])).toEqual([]);
    expect(topItems([[]])).toEqual([]);
  });

  it('sorts by revenue desc and keeps only the top 5', () => {
    const rows = Array.from({ length: 7 }, (_, i) => row(`p${i}`, `P${i}`, 1, (i + 1) * 100));
    const top = topItems([rows]);
    expect(top).toHaveLength(5);
    expect(top.map((t) => t.key)).toEqual(['p6', 'p5', 'p4', 'p3', 'p2']);
  });

  it('breaks revenue ties by quantity, then name', () => {
    const top = topItems([[row('b', 'B', 1, 100), row('a', 'A', 1, 100), row('c', 'C', 5, 100)]]);
    expect(top.map((t) => t.key)).toEqual(['c', 'a', 'b']);
  });

  it('merges the same product across locations', () => {
    const top = topItems([
      [row('p', 'Pivo', 2, 400), row('q', 'Sok', 1, 500)],
      [row('p', 'Pivo', 3, 600), row(null, 'Kafa', 1, 100), row(null, 'Kafa', 1, 100)],
    ]);
    expect(top[0]).toMatchObject({ key: 'p', quantity: 5, revenueMinor: 1000 });
    expect(top.find((t) => t.name === 'Kafa')).toMatchObject({ quantity: 2, revenueMinor: 200 });
  });
});

describe('locationRows', () => {
  it('maps name, formatted revenue and delta tone', () => {
    expect(locationRows(byLocation, money)).toEqual([
      { id: 'a', name: 'A', revenue: '300 RSD', change: '-10%', tone: 'negative' },
    ]);
    expect(locationRows(undefined, money)).toEqual([]);
  });
});

describe('deltaTone', () => {
  it('treats no change as neutral, not good news', () => {
    expect(deltaTone('0%')).toBe('neutral');
    expect(deltaTone('+0%')).toBe('neutral');
    expect(deltaTone('0,0%')).toBe('neutral');
    expect(deltaTone('')).toBe('neutral');
    expect(deltaTone(undefined)).toBe('neutral');
  });

  it('colours real movement by its sign', () => {
    expect(deltaTone('+5%')).toBe('positive');
    expect(deltaTone('12.5%')).toBe('positive');
    expect(deltaTone('-2%')).toBe('negative');
  });

  it('shows nothing rather than tenant totals when the location has no metrics row', () => {
    expect(scopedStatCards(stats, byLocation, 'zzz', money)).toEqual([]);
  });
});
