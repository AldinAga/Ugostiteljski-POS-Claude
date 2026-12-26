import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../api/client', () => ({ apiClient: { get: vi.fn() } }));

import { buildAllLocationsReport } from './locationsReport';
import { applyLocationView, DEFAULT_COMPARISON_VIEW, sumVisible } from './locationComparison';
import { formatShare, DailySalesRow } from '../api/analyticsApi';
import { reportAllKey, reportKey } from './resourceKeys';
import { snapshotKey } from './snapshotScope';
import { clearSnapshots, readSnapshot, writeSnapshot } from './snapshotCache';

const row = (
  businessDate: string,
  orderCount: number,
  grossRevenueMinor: number
): DailySalesRow => ({
  businessDate,
  orderCount,
  grossRevenueMinor,
  taxMinor: 0,
  discountMinor: 0,
  tipMinor: 0,
});

const numbers = (value: unknown): number[] =>
  value !== null && typeof value === 'object'
    ? Object.values(value).flatMap(numbers)
    : typeof value === 'number'
      ? [value]
      : [];

describe('zero-sales locations: no NaN, no Infinity, no fake percentage', () => {
  it('every location open but with 0 bills (closed days) stays finite and shows 0.0%', () => {
    const report = buildAllLocationsReport([
      { locationId: 'a', locationName: 'A', rows: [row('2026-12-20', 0, 0)] },
      { locationId: 'b', locationName: 'B', rows: [] },
    ]);
    expect(numbers(report).every(Number.isFinite)).toBe(true);
    expect(report.locations.map((l) => formatShare(l.share))).toEqual(['0.0%', '0.0%']);
    expect(report.totals.averageOrderMinor).toBe(0);
  });

  it('a location opened mid-period (fewer days) gets its share from its own rows only', () => {
    const report = buildAllLocationsReport([
      {
        locationId: 'old',
        locationName: 'Stara',
        rows: [row('2026-12-19', 2, 30_000), row('2026-12-20', 2, 30_000)],
      },
      { locationId: 'new', locationName: 'Nova', rows: [row('2026-12-20', 1, 20_000)] },
    ]);
    expect(report.days.map((d) => d.businessDate)).toEqual(['2026-12-20', '2026-12-19']);
    expect(report.locations.map((l) => [l.locationId, l.share])).toEqual([
      ['old', 0.75],
      ['new', 0.25],
    ]);
  });
});

describe('sort and filter on an empty list and on a single location', () => {
  const only = {
    locationId: 'x',
    locationName: 'Jedina',
    totals: {
      orderCount: 2,
      grossRevenueMinor: 500,
      taxMinor: 0,
      discountMinor: 0,
      tipMinor: 0,
      averageOrderMinor: 250,
    },
    share: 1,
  };

  it('returns an empty list for every filter, sort key and direction', () => {
    for (const filter of ['all', 'withSales', 'belowAverage'] as const)
      for (const sortKey of ['revenue', 'orders', 'average', 'name'] as const)
        for (const direction of ['asc', 'desc'] as const)
          expect(
            applyLocationView([], { ...DEFAULT_COMPARISON_VIEW, filter, sortKey, direction })
          ).toEqual([]);
    expect(sumVisible([])).toEqual({ grossRevenueMinor: 0, orderCount: 0 });
  });

  it('a single location is never "below average" of itself, but is kept by all/withSales', () => {
    const view = DEFAULT_COMPARISON_VIEW;
    expect(applyLocationView([only], { ...view, filter: 'belowAverage' })).toEqual([]);
    expect(applyLocationView([only], { ...view, filter: 'withSales' })).toEqual([only]);
    expect(applyLocationView([only], { ...view, sortKey: 'name', direction: 'asc' })).toEqual([
      only,
    ]);
  });

  it('when every location has 0 revenue nothing is below average and nothing has sales', () => {
    const zero = {
      ...only,
      totals: { ...only.totals, grossRevenueMinor: 0, orderCount: 0, averageOrderMinor: 0 },
    };
    const rows = [zero, { ...zero, locationId: 'y', locationName: 'Druga' }];
    expect(applyLocationView(rows, { ...DEFAULT_COMPARISON_VIEW, filter: 'belowAverage' })).toEqual(
      []
    );
    expect(applyLocationView(rows, { ...DEFAULT_COMPARISON_VIEW, filter: 'withSales' })).toEqual(
      []
    );
  });
});

describe('all-locations cache key isolation', () => {
  beforeEach(() => clearSnapshots());
  const A = { tenantId: 't1', id: 'u1' };

  it('changes with each location in the set, the from date and the to date', () => {
    const base = reportAllKey('a,b', '2026-12-01', '2026-12-07');
    expect(reportAllKey('a', '2026-12-01', '2026-12-07')).not.toBe(base);
    expect(reportAllKey('a,b', '2026-12-02', '2026-12-07')).not.toBe(base);
    expect(reportAllKey('a,b', '2026-12-01', '2026-12-08')).not.toBe(base);
  });

  it('never equals the single-location key of any of its locations', () => {
    expect(reportAllKey('a', '2026-12-01', '2026-12-07')).not.toBe(
      reportKey('daily', 'a', '2026-12-01', '2026-12-07')
    );
  });

  it('another tenant or user cannot read the all-locations snapshot', () => {
    const key = reportAllKey('a,b', '2026-12-01', '2026-12-07');
    writeSnapshot(snapshotKey(A, key)!, { totals: 1 });
    expect(readSnapshot(snapshotKey(A, key)!)).not.toBeNull();
    expect(readSnapshot(snapshotKey({ tenantId: 't2', id: 'u1' }, key)!)).toBeNull();
    expect(readSnapshot(snapshotKey({ tenantId: 't1', id: 'u2' }, key)!)).toBeNull();
  });
});
