import type { DashboardStats } from '../types';
import type { LocationMetrics } from '../api/dashboardApi';
import { formatMinorExact } from './index';

export type DeltaTone = 'positive' | 'negative' | 'neutral';

export interface StatCardModel {
  label: string;
  value: string;
  change: string;
  tone: DeltaTone;
}

/**
 * Colour intent of a "+12%" / "-3%" / "0%" delta string from cloud-api.
 * No change is neutral, not good news: painting "0%" green told the owner a
 * dead day was going well.
 */
export function deltaTone(change: string | null | undefined): DeltaTone {
  const n = Number.parseFloat(String(change ?? '').replace(',', '.'));
  if (!Number.isFinite(n) || n === 0) return 'neutral';
  return n > 0 ? 'positive' : 'negative';
}

/**
 * Stat tiles for the current location scope. For one location they come from
 * `byLocation`, and the rating tile is dropped: the API has no per-location
 * rating, and showing the tenant-wide one under a single site's name would
 * misattribute it. "Aktivni stolovi" is gone everywhere — the live tiles
 * from GET /owner/live replace it with a real, current count.
 *
 * The rating tile is also dropped when there are no ratings (averageRating 0):
 * cloud-api has no reviews table yet and always sends 0, and "0.0" reads as
 * "guests hate us" rather than "no data".
 */
export interface CashCardSplit {
  cashValue: string;
  cardValue: string;
  /** Card's share of cash + card, 0..1. Cash-vs-card, not vs total revenue. */
  cardShare: number;
}

/**
 * „Gotovina · Kartice“ tile for today. Only for the all-locations scope:
 * `byLocation` carries no cash/card split, and showing the tenant-wide split
 * under one site's name would misattribute it (same reason the rating tile is
 * dropped for a single location). Also hidden when the server sent no split.
 *
 * The API sends major units; converting back to minor units for display is
 * exact for para-precision amounts and keeps the „1.234,00 RSD“ formatting
 * shared with the rest of the money screens.
 */
export function cashCardSplit(
  stats: DashboardStats | null,
  scope: 'all' | string
): CashCardSplit | null {
  if (!stats || scope !== 'all') return null;
  const { cashRevenue, cardRevenue } = stats;
  if (!Number.isFinite(cashRevenue) || !Number.isFinite(cardRevenue)) return null;
  const cash = cashRevenue as number;
  const card = cardRevenue as number;
  const sum = cash + card;
  return {
    cashValue: formatMinorExact(Math.round(cash * 100)),
    cardValue: formatMinorExact(Math.round(card * 100)),
    cardShare: sum > 0 ? card / sum : 0,
  };
}

export function scopedStatCards(
  stats: DashboardStats | null,
  byLocation: LocationMetrics[] | undefined,
  scope: 'all' | string,
  formatMoney: (n: number) => string
): StatCardModel[] {
  if (!stats) return [];
  if (scope !== 'all') {
    const loc = byLocation?.find((l) => l.locationId === scope);
    if (!loc) return [];
    return [
      {
        label: 'Ukupni prihod',
        value: formatMoney(loc.revenue),
        change: loc.revenueChangePct,
        tone: deltaTone(loc.revenueChangePct),
      },
      { label: 'Porudžbine danas', value: String(loc.orderCount), change: '', tone: 'neutral' },
    ];
  }
  const cards: StatCardModel[] = [
    {
      label: 'Ukupni prihod',
      value: formatMoney(stats.totalRevenue),
      change: stats.revenueChange,
      tone: deltaTone(stats.revenueChange),
    },
    {
      label: 'Porudžbine danas',
      value: String(stats.ordersToday),
      change: stats.ordersChange,
      tone: deltaTone(stats.ordersChange),
    },
  ];
  if (stats.averageRating > 0) {
    cards.push({
      label: 'Prosečna ocena',
      value: stats.averageRating.toFixed(1),
      change: stats.ratingChange,
      tone: deltaTone(stats.ratingChange),
    });
  }
  return cards;
}
