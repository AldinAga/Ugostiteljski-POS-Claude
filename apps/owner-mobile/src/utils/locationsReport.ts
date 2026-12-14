import { totalDailySales, revenueShare, DailySalesRow, DailyTotals } from '../api/analyticsApi';

export interface LocationDailyRows {
  locationId: string;
  locationName: string;
  rows: DailySalesRow[];
}

export interface LocationComparisonRow {
  locationId: string;
  locationName: string;
  totals: DailyTotals;
  /** Share of the tenant-wide gross revenue, 0..1 (0 on a closed period). */
  share: number;
}

export interface AllLocationsReport {
  totals: DailyTotals;
  /** Highest revenue first; ties keep the order locations were given in. */
  locations: LocationComparisonRow[];
  /** One row per business day, summed over every location, newest first. */
  days: DailySalesRow[];
}

/**
 * Folds the per-location daily series into one tenant-wide report. The
 * analytics endpoint is per location by contract, so the "all locations"
 * view is the sum of those series rather than a separate server query — the
 * same data admin-web's /locations/compare page reads from /owner/dashboard.
 * Everything stays in integer minor units; shares are the only ratios.
 */
export function buildAllLocationsReport(entries: LocationDailyRows[]): AllLocationsReport {
  const dayMap = new Map<string, DailySalesRow>();
  for (const { rows } of entries) {
    for (const row of rows) {
      const acc = dayMap.get(row.businessDate);
      if (!acc) {
        dayMap.set(row.businessDate, { ...row });
        continue;
      }
      acc.orderCount += row.orderCount;
      acc.grossRevenueMinor += row.grossRevenueMinor;
      acc.taxMinor += row.taxMinor;
      acc.discountMinor += row.discountMinor;
      acc.tipMinor += row.tipMinor;
    }
  }
  const days = [...dayMap.values()].sort((a, b) => b.businessDate.localeCompare(a.businessDate));
  const totals = totalDailySales(days);

  const locations = entries
    .map<LocationComparisonRow>(({ locationId, locationName, rows }) => {
      const own = totalDailySales(rows);
      return {
        locationId,
        locationName,
        totals: own,
        share: revenueShare(own.grossRevenueMinor, totals.grossRevenueMinor),
      };
    })
    // Array.prototype.sort is stable, so equal revenue keeps the given order.
    .sort((a, b) => b.totals.grossRevenueMinor - a.totals.grossRevenueMinor);

  return { totals, locations, days };
}
