import { describe, it, expect, vi } from 'vitest';

// Same reason as locationsReport.test.ts: analyticsApi imports the React Native HTTP client.
vi.mock('../api/client', () => ({ apiClient: { get: vi.fn() } }));

import { buildAllLocationsReport, settleLocationReports } from './locationsReport';
import { DailySalesRow, presetRange, toBusinessDate } from '../api/analyticsApi';

const day = (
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

describe('all-locations report: edge cases', () => {
  it('keeps a location with no sales at 0 next to one with sales', () => {
    const report = buildAllLocationsReport([
      { locationId: 'quiet', locationName: 'Tiha', rows: [] },
      { locationId: 'busy', locationName: 'Centar', rows: [day('2026-12-09', 4, 80_000)] },
    ]);
    expect(report.locations.map((l) => [l.locationId, l.share])).toEqual([
      ['busy', 1],
      ['quiet', 0],
    ]);
    expect(report.locations[1].totals.averageOrderMinor).toBe(0);
    expect(report.totals.grossRevenueMinor).toBe(80_000);
  });

  it('works for a tenant with exactly one location', () => {
    const report = buildAllLocationsReport([
      { locationId: 'a', locationName: 'Jedina', rows: [day('2026-12-09', 3, 30_000)] },
    ]);
    expect(report.locations).toHaveLength(1);
    expect(report.locations[0].share).toBe(1);
    expect(report.totals.grossRevenueMinor).toBe(30_000);
  });

  it('is single-currency: sums minor units as plain integers, no conversion', () => {
    // The system is RSD-only (integer para). Aggregation never looks at a currency
    // field, so there is no multi-currency support to fake; a sum stays an integer.
    const report = buildAllLocationsReport([
      { locationId: 'a', locationName: 'A', rows: [day('2026-12-09', 1, 12_345)] },
      { locationId: 'b', locationName: 'B', rows: [day('2026-12-09', 1, 67_891)] },
    ]);
    expect(report.totals.grossRevenueMinor).toBe(80_236);
    expect(Number.isInteger(report.totals.grossRevenueMinor)).toBe(true);
    expect(Number.isInteger(report.totals.averageOrderMinor)).toBe(true);
    expect(Object.keys(report.totals)).not.toContain('currency');
  });

  it('reports unavailable locations instead of looking complete', () => {
    const report = buildAllLocationsReport(
      [{ locationId: 'a', locationName: 'A', rows: [day('2026-12-09', 1, 100)] }],
      [{ locationId: 'b', locationName: 'B' }]
    );
    expect(report.unavailable).toEqual([{ locationId: 'b', locationName: 'B' }]);
    expect(buildAllLocationsReport([]).unavailable).toEqual([]);
  });
});

describe('settleLocationReports (one location forbidden)', () => {
  const locs = [
    { id: 'a', name: 'Centar' },
    { id: 'b', name: 'Reka' },
    { id: 'c', name: 'Most' },
  ];
  const forbidden = new Error('403 Forbidden');

  it('keeps the readable locations and names the failed one', () => {
    const { entries, unavailable } = settleLocationReports(locs, [
      { status: 'fulfilled', value: [day('2026-12-09', 1, 100)] },
      { status: 'rejected', reason: forbidden },
      { status: 'fulfilled', value: [] },
    ]);
    expect(entries.map((e) => e.locationId)).toEqual(['a', 'c']);
    expect(unavailable).toEqual([{ locationId: 'b', locationName: 'Reka' }]);
  });

  it('rethrows the first error when every location failed (no fake empty sum)', () => {
    expect(() =>
      settleLocationReports(locs, [
        { status: 'rejected', reason: forbidden },
        { status: 'rejected', reason: new Error('other') },
        { status: 'rejected', reason: new Error('other') },
      ])
    ).toThrow(forbidden);
  });
});

describe('business-date edges (local calendar, device timezone)', () => {
  it('uses the local day just before and just after midnight', () => {
    expect(toBusinessDate(new Date('2026-12-09T23:59:59.999+01:00'))).toBe('2026-12-09');
    expect(toBusinessDate(new Date('2026-12-10T00:00:00.000+01:00'))).toBe('2026-12-10');
  });

  it('crosses the year boundary 31 Dec -> 1 Jan', () => {
    expect(presetRange(7, new Date('2027-01-03T00:00:00.000+01:00'))).toEqual({
      from: '2026-12-28',
      to: '2027-01-03',
    });
    expect(presetRange(1, new Date('2026-12-31T23:59:00.000+01:00'))).toEqual({
      from: '2026-12-31',
      to: '2026-12-31',
    });
  });

  it('includes the leap day 29 Feb in a leap year and skips it otherwise', () => {
    expect(presetRange(7, new Date('2028-03-03T00:00:00.000+01:00'))).toEqual({
      from: '2028-02-26',
      to: '2028-03-03',
    });
    expect(presetRange(7, new Date('2027-03-03T00:00:00.000+01:00'))).toEqual({
      from: '2027-02-25',
      to: '2027-03-03',
    });
    expect(toBusinessDate(new Date('2028-02-29T00:00:00.000+01:00'))).toBe('2028-02-29');
  });

  it('does not skip or repeat a day across DST changes (EU and US dates)', () => {
    // Local-calendar arithmetic must hold even when a day is 23h or 25h long.
    // Shortly after midnight is the worst case for ms-based subtraction.
    expect(presetRange(3, new Date('2026-03-29T00:30:00.000+01:00'))).toEqual({
      from: '2026-03-27',
      to: '2026-03-29',
    });
    expect(presetRange(3, new Date('2026-03-30T00:30:00.000+02:00'))).toEqual({
      from: '2026-03-28',
      to: '2026-03-30',
    });
    expect(presetRange(3, new Date('2026-10-25T00:30:00.000+02:00'))).toEqual({
      from: '2026-10-23',
      to: '2026-10-25',
    });
    expect(presetRange(3, new Date('2026-10-26T00:30:00.000+01:00'))).toEqual({
      from: '2026-10-24',
      to: '2026-10-26',
    });
    expect(presetRange(3, new Date('2026-03-09T00:30:00.000+01:00'))).toEqual({
      from: '2026-03-07',
      to: '2026-03-09',
    });
    expect(presetRange(3, new Date('2026-11-02T00:30:00.000+01:00'))).toEqual({
      from: '2026-10-31',
      to: '2026-11-02',
    });
  });
});
