import type { DashboardStats } from '../types';
import type { LocationMetrics } from '../api/dashboardApi';

export interface StatCardModel {
  label: string;
  value: string;
  change: string;
  positive: boolean;
}

const positive = (change: string) => !change.startsWith('-');

/**
 * Stat tiles for the current location scope. For one location they come from
 * `byLocation`, and the rating tile is dropped: the API has no per-location
 * rating, and showing the tenant-wide one under a single site's name would
 * misattribute it. "Aktivni stolovi" is gone everywhere — the live tiles
 * from GET /owner/live replace it with a real, current count.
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
        positive: positive(loc.revenueChangePct),
      },
      { label: 'Porudžbine danas', value: String(loc.orderCount), change: '', positive: true },
    ];
  }
  return [
    {
      label: 'Ukupni prihod',
      value: formatMoney(stats.totalRevenue),
      change: stats.revenueChange,
      positive: positive(stats.revenueChange),
    },
    {
      label: 'Porudžbine danas',
      value: String(stats.ordersToday),
      change: stats.ordersChange,
      positive: positive(stats.ordersChange),
    },
    {
      label: 'Prosečna ocena',
      value: stats.averageRating.toFixed(1),
      change: stats.ratingChange,
      positive: positive(stats.ratingChange),
    },
  ];
}
