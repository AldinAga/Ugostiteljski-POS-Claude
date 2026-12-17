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
  /**
   * Locations whose series could not be loaded (403, network, ...). Their sales
   * are NOT in totals/days, so the UI must say the sum is partial.
   */
  unavailable: Array<{ locationId: string; locationName: string }>;
}

/**
 * Folds the per-location daily series into one tenant-wide report. The
 * analytics endpoint is per location by contract, so the "all locations"
 * view is the sum of those series rather than a separate server query — the
 * same data admin-web's /locations/compare page reads from /owner/dashboard.
 * Everything stays in integer minor units; shares are the only ratios.
 */
export function buildAllLocationsReport(
  entries: LocationDailyRows[],
  unavailable: AllLocationsReport['unavailable'] = []
): AllLocationsReport {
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

  return { totals, locations, days, unavailable };
}

/**
 * Splits per-location fetch results into loaded series and failed locations.
 * One location the owner cannot read must not blank the whole report, but the
 * result must never look complete: failures are returned so the screen can
 * flag the sum as partial. If EVERY location failed there is nothing honest to
 * show, so the first error is rethrown (keeps the screen's error/403 handling).
 */
export function settleLocationReports(
  locations: Array<{ id: string; name: string }>,
  results: PromiseSettledResult<DailySalesRow[]>[]
): { entries: LocationDailyRows[]; unavailable: AllLocationsReport['unavailable'] } {
  const entries: LocationDailyRows[] = [];
  const unavailable: AllLocationsReport['unavailable'] = [];
  results.forEach((result, i) => {
    const { id, name } = locations[i];
    if (result.status === 'fulfilled') {
      entries.push({ locationId: id, locationName: name, rows: result.value });
    } else {
      unavailable.push({ locationId: id, locationName: name });
    }
  });
  if (entries.length === 0 && results.length > 0) {
    const first = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    throw first?.reason ?? new Error('Nijedna lokacija nije dostupna.');
  }
  return { entries, unavailable };
}
