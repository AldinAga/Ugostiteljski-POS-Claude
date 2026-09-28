import type { DashboardStats } from '../types';
import type { LocationMetrics } from '../api/dashboardApi';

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
