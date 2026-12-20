import { describe, it, expect, vi } from 'vitest';

// Type-only import chain still resolves analyticsApi in some setups; keep the HTTP client out.
vi.mock('../api/client', () => ({ apiClient: { get: vi.fn() } }));

import {
  applyLocationView,
  DEFAULT_COMPARISON_VIEW,
  isComparisonViewActive,
  sumVisible,
  LocationComparisonView,
} from './locationComparison';
import type { LocationComparisonRow } from './locationsReport';

const loc = (
  name: string,
  revenue: number,
  orders: number,
  average: number
): LocationComparisonRow => ({
  locationId: name,
  locationName: name,
  share: 0,
  totals: {
    orderCount: orders,
    grossRevenueMinor: revenue,
    taxMinor: 0,
    discountMinor: 0,
    tipMinor: 0,
    averageOrderMinor: average,
  },
});

const rows = [
  loc('Beograd', 500000, 50, 10000),
  loc('Ćetinje', 100000, 40, 2500),
  loc('Niš', 0, 0, 0),
  loc('Zagreb', 300000, 10, 30000),
];
const view = (patch: Partial<LocationComparisonView>): LocationComparisonView => ({
  ...DEFAULT_COMPARISON_VIEW,
  ...patch,
});
const names = (r: LocationComparisonRow[]) => r.map((x) => x.locationName);

describe('applyLocationView sorting', () => {
  it('sorts by revenue desc and asc', () => {
    expect(names(applyLocationView(rows, view({})))).toEqual([
      'Beograd',
      'Zagreb',
      'Ćetinje',
      'Niš',
    ]);
    expect(names(applyLocationView(rows, view({ direction: 'asc' })))).toEqual([
      'Niš',
      'Ćetinje',
      'Zagreb',
      'Beograd',
    ]);
  });
  it('sorts by orders and by average', () => {
    expect(names(applyLocationView(rows, view({ sortKey: 'orders' })))).toEqual([
      'Beograd',
      'Ćetinje',
      'Zagreb',
      'Niš',
    ]);
    expect(names(applyLocationView(rows, view({ sortKey: 'average' })))).toEqual([
      'Zagreb',
      'Beograd',
      'Ćetinje',
      'Niš',
    ]);
  });
  it('sorts by name with diacritics in Serbian order', () => {
    expect(names(applyLocationView(rows, view({ sortKey: 'name', direction: 'asc' })))).toEqual([
      'Beograd',
      'Ćetinje',
      'Niš',
      'Zagreb',
    ]);
  });
  it('keeps input order on ties in both directions and does not mutate input', () => {
    const tied = [loc('B', 100, 1, 100), loc('A', 100, 1, 100)];
    expect(names(applyLocationView(tied, view({})))).toEqual(['B', 'A']);
    expect(names(applyLocationView(tied, view({ direction: 'asc' })))).toEqual(['B', 'A']);
    expect(names(tied)).toEqual(['B', 'A']);
  });
});

describe('applyLocationView filtering', () => {
  it('withSales drops zero-revenue locations', () => {
    expect(names(applyLocationView(rows, view({ filter: 'withSales' })))).not.toContain('Niš');
  });
  it('belowAverage uses the mean of ALL locations (225000), strict', () => {
    expect(names(applyLocationView(rows, view({ filter: 'belowAverage' })))).toEqual([
      'Ćetinje',
      'Niš',
    ]);
    // exactly at the mean is not below it: 2 locations, 100 and 300 -> mean 200
    const edge = [loc('x', 100, 1, 1), loc('y', 200, 1, 1), loc('z', 300, 1, 1)];
    expect(names(applyLocationView(edge, view({ filter: 'belowAverage' })))).toEqual(['x']);
  });
  it('search ignores case and diacritics', () => {
    expect(names(applyLocationView(rows, view({ query: ' cetinje ' })))).toEqual(['Ćetinje']);
    expect(names(applyLocationView(rows, view({ query: 'NIS' })))).toEqual(['Niš']);
  });
  it('combines filter and search, and can return nothing', () => {
    expect(applyLocationView(rows, view({ filter: 'withSales', query: 'niš' }))).toEqual([]);
  });
});

describe('helpers', () => {
  it('isComparisonViewActive ignores sort and blank query', () => {
    expect(isComparisonViewActive(view({ sortKey: 'name', query: '  ' }))).toBe(false);
    expect(isComparisonViewActive(view({ filter: 'withSales' }))).toBe(true);
    expect(isComparisonViewActive(view({ query: 'a' }))).toBe(true);
  });
  it('sumVisible adds integer minor units', () => {
    expect(sumVisible(rows)).toEqual({ grossRevenueMinor: 900000, orderCount: 100 });
    expect(sumVisible([])).toEqual({ grossRevenueMinor: 0, orderCount: 0 });
  });
});
