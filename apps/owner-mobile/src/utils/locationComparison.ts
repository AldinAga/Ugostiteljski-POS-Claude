import type { LocationComparisonRow } from './locationsReport';

export type LocationSortKey = 'revenue' | 'orders' | 'average' | 'name';
export type SortDirection = 'asc' | 'desc';
export type LocationFilterMode = 'all' | 'withSales' | 'belowAverage';

export interface LocationComparisonView {
  sortKey: LocationSortKey;
  direction: SortDirection;
  filter: LocationFilterMode;
  query: string;
}

export const DEFAULT_COMPARISON_VIEW: LocationComparisonView = {
  sortKey: 'revenue',
  direction: 'desc',
  filter: 'all',
  query: '',
};

export const SORT_KEY_OPTIONS: Array<{ value: LocationSortKey; label: string }> = [
  { value: 'revenue', label: 'Promet' },
  { value: 'orders', label: 'Broj računa' },
  { value: 'average', label: 'Prosečan račun' },
  { value: 'name', label: 'Naziv' },
];

export const FILTER_OPTIONS: Array<{ value: LocationFilterMode; label: string }> = [
  { value: 'all', label: 'Sve' },
  { value: 'withSales', label: 'Sa prometom' },
  { value: 'belowAverage', label: 'Ispod proseka' },
];

/** Lowercase + strip combining marks so "Cetinje" finds "Ćetinje" and vice versa. */
function fold(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase();
}

export function isComparisonViewActive(view: LocationComparisonView): boolean {
  return view.filter !== 'all' || view.query.trim() !== '';
}

function sortValue(row: LocationComparisonRow, key: Exclude<LocationSortKey, 'name'>): number {
  if (key === 'revenue') return row.totals.grossRevenueMinor;
  if (key === 'orders') return row.totals.orderCount;
  return row.totals.averageOrderMinor;
}

/**
 * Filters, then sorts, the per-location comparison rows. Pure: never mutates
 * the input. "Ispod proseka" compares each location's revenue with the mean
 * over ALL given locations (not the filtered subset), using integer
 * cross-multiplication (revenue * n < total) so no float rounding decides it.
 * Ties keep the input order (stable sort), in both directions.
 */
export function applyLocationView(
  rows: LocationComparisonRow[],
  view: LocationComparisonView
): LocationComparisonRow[] {
  const total = rows.reduce((sum, r) => sum + r.totals.grossRevenueMinor, 0);
  const n = rows.length;
  const needle = fold(view.query.trim());

  const kept = rows.filter((r) => {
    if (view.filter === 'withSales' && r.totals.grossRevenueMinor <= 0) return false;
    if (view.filter === 'belowAverage' && !(r.totals.grossRevenueMinor * n < total)) return false;
    return needle === '' || fold(r.locationName).includes(needle);
  });

  const sign = view.direction === 'asc' ? 1 : -1;
  return kept
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      const diff =
        view.sortKey === 'name'
          ? a.row.locationName.localeCompare(b.row.locationName, 'sr-Latn')
          : sortValue(a.row, view.sortKey) - sortValue(b.row, view.sortKey);
      return diff !== 0 ? sign * diff : a.index - b.index;
    })
    .map(({ row }) => row);
}

/** Sum of the shown (filtered) rows, integer minor units. */
export function sumVisible(rows: LocationComparisonRow[]): {
  grossRevenueMinor: number;
  orderCount: number;
} {
  return rows.reduce(
    (acc, r) => ({
      grossRevenueMinor: acc.grossRevenueMinor + r.totals.grossRevenueMinor,
      orderCount: acc.orderCount + r.totals.orderCount,
    }),
    { grossRevenueMinor: 0, orderCount: 0 }
  );
}
