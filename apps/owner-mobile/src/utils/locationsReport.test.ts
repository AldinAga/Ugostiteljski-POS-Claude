import { describe, it, expect, vi } from 'vitest';

// The util pulls pure helpers from analyticsApi, which imports the real HTTP client
// (React Native); the pure functions never call it.
vi.mock('../api/client', () => ({ apiClient: { get: vi.fn() } }));

import { buildAllLocationsReport } from './locationsReport';
import { DailySalesRow } from '../api/analyticsApi';

const day = (
  businessDate: string,
  orderCount: number,
  grossRevenueMinor: number
): DailySalesRow => ({
  businessDate,
  orderCount,
  grossRevenueMinor,
  taxMinor: Math.round(grossRevenueMinor / 6),
  discountMinor: 100,
  tipMinor: 0,
});

describe('buildAllLocationsReport', () => {
  const a = {
    locationId: 'a',
    locationName: 'Centar',
    rows: [day('2026-12-08', 10, 100_000), day('2026-12-09', 20, 300_000)],
  };
  const b = {
    locationId: 'b',
    locationName: 'Reka',
    rows: [day('2026-12-09', 5, 100_000)],
  };

  it('sums every location into the tenant totals', () => {
    const report = buildAllLocationsReport([a, b]);
    expect(report.totals.grossRevenueMinor).toBe(500_000);
    expect(report.totals.orderCount).toBe(35);
    expect(report.totals.averageOrderMinor).toBe(Math.round(500_000 / 35));
  });

  it('merges the same business day across locations, newest first', () => {
    const report = buildAllLocationsReport([a, b]);
    expect(report.days.map((d) => d.businessDate)).toEqual(['2026-12-09', '2026-12-08']);
    expect(report.days[0]).toMatchObject({ orderCount: 25, grossRevenueMinor: 400_000 });
  });

  it('ranks locations by revenue and gives each its share', () => {
    const report = buildAllLocationsReport([b, a]);
    expect(report.locations.map((l) => l.locationId)).toEqual(['a', 'b']);
    expect(report.locations[0].share).toBeCloseTo(0.8);
    expect(report.locations[1].share).toBeCloseTo(0.2);
  });

  it('does not mutate the input rows', () => {
    const before = JSON.stringify([a, b]);
    buildAllLocationsReport([a, b]);
    expect(JSON.stringify([a, b])).toBe(before);
  });

  it('survives a period with no sales at all', () => {
    const report = buildAllLocationsReport([
      { locationId: 'a', locationName: 'Centar', rows: [] },
      { locationId: 'b', locationName: 'Reka', rows: [] },
    ]);
    expect(report.totals.grossRevenueMinor).toBe(0);
    expect(report.totals.averageOrderMinor).toBe(0);
    expect(report.locations.map((l) => l.share)).toEqual([0, 0]);
    expect(report.days).toEqual([]);
  });
});
