import type { DashboardStats } from '../types';
import type { LocationMetrics } from '../api/dashboardApi';
import type { SalesByItemRow } from '../api/analyticsApi';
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

/**
 * Average bill in major units (the dashboard API's unit). One location uses
 * its own server-computed averageTicket; all locations derive it from the
 * totals. Zero orders gives 0, never NaN/Infinity. null = nothing to show.
 */
export function averageBill(
  stats: DashboardStats | null,
  byLocation: LocationMetrics[] | undefined,
  scope: 'all' | string
): number | null {
  if (!stats) return null;
  if (scope !== 'all') {
    const loc = byLocation?.find((l) => l.locationId === scope);
    return loc && Number.isFinite(loc.averageTicket) ? loc.averageTicket : null;
  }
  return stats.ordersToday > 0 ? stats.totalRevenue / stats.ordersToday : 0;
}

/** „x / y“ for occupied tables; null when the venue has no tables (total 0). */
export function occupiedTables(stats: DashboardStats | null): string | null {
  const t = stats?.activeTables;
  if (!t || !(t.total > 0)) return null;
  return `${t.active} / ${t.total}`;
}

export interface TopItem {
  key: string;
  name: string;
  quantity: number;
  revenueMinor: number;
}

/**
 * Merges per-location sales-by-item rows by product (productId, or the name
 * when the id is null), then returns the best sellers by revenue. Ties fall
 * back to quantity, then name, so the order is stable between refreshes.
 */
export function topItems(rowSets: SalesByItemRow[][], limit = 5): TopItem[] {
  const merged = new Map<string, TopItem>();
  for (const row of rowSets.flat()) {
    const key = row.productId ?? `name:${row.productName}`;
    const cur = merged.get(key);
    if (cur) {
      cur.quantity += row.quantitySold;
      cur.revenueMinor += row.revenueMinor;
    } else {
      merged.set(key, {
        key,
        name: row.productName,
        quantity: row.quantitySold,
        revenueMinor: row.revenueMinor,
      });
    }
  }
  return [...merged.values()]
    .sort(
      (a, b) =>
        b.revenueMinor - a.revenueMinor || b.quantity - a.quantity || a.name.localeCompare(b.name)
    )
    .slice(0, limit);
}

export interface LocationRow {
  id: string;
  name: string;
  revenue: string;
  change: string;
  tone: DeltaTone;
}

export function locationRows(
  byLocation: LocationMetrics[] | undefined,
  formatMoney: (n: number) => string
): LocationRow[] {
  return (byLocation ?? []).map((l) => ({
    id: l.locationId,
    name: l.locationName,
    revenue: formatMoney(l.revenue),
    change: l.revenueChangePct,
    tone: deltaTone(l.revenueChangePct),
  }));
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
