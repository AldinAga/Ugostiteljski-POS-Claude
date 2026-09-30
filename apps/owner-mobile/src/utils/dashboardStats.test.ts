import { describe, expect, it } from 'vitest';
import { cashCardSplit, deltaTone, scopedStatCards } from './dashboardStats';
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
