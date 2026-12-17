import { describe, expect, it } from 'vitest';
import { bpsToPercent, marginPctBps, partitionCogsRows, summarizeCogs } from '../cogs';
import type { CogsReportRow } from '@/types/cogs';

const row = (over: Partial<CogsReportRow>): CogsReportRow => ({
  groupKey: 'k',
  groupLabel: 'Artikl',
  revenueMinor: 10000,
  cogsNetMinor: 4000,
  marginMinor: 6000,
  marginPctBps: 6000,
  costStatus: 'costed',
  estimatedShareBps: 0,
  ...over,
});

describe('bpsToPercent', () => {
  it('formats basis points with a decimal comma', () => {
    expect(bpsToPercent(1234)).toBe('12,34 %');
    expect(bpsToPercent(5)).toBe('0,05 %');
    expect(bpsToPercent(10000)).toBe('100,00 %');
    expect(bpsToPercent(-250)).toBe('-2,50 %');
  });
  it('shows a dash for an unknown share, never 0', () => {
    expect(bpsToPercent(null)).toBe('—');
    expect(bpsToPercent(undefined)).toBe('—');
  });
});

describe('marginPctBps', () => {
  it('is integer basis points rounded half away from zero', () => {
    expect(marginPctBps(6000, 10000)).toBe(6000);
    expect(marginPctBps(1, 3)).toBe(3333);
    expect(marginPctBps(2, 3)).toBe(6667);
    expect(marginPctBps(-1, 3)).toBe(-3333);
  });
  it('never divides by zero or a negative base', () => {
    expect(marginPctBps(500, 0)).toBeNull();
    expect(marginPctBps(500, -100)).toBeNull();
  });
});

describe('summarizeCogs', () => {
  it('computes margin only over rows whose cost is known', () => {
    const s = summarizeCogs([
      row({ revenueMinor: 10000, cogsNetMinor: 4000 }),
      row({ revenueMinor: 99999, cogsNetMinor: null, marginMinor: null, costStatus: 'no_recipe' }),
    ]);
    expect(s.revenueKnownMinor).toBe(10000);
    expect(s.cogsMinor).toBe(4000);
    expect(s.marginMinor).toBe(6000);
    expect(s.marginPctBps).toBe(6000);
    expect(s.unknownCostRows).toBe(1);
  });
  it('has no percentage and no estimate share when no row has a known cost', () => {
    const s = summarizeCogs([
      row({ cogsNetMinor: null, marginMinor: null, costStatus: 'no_recipe' }),
    ]);
    expect(s.marginPctBps).toBeNull();
    expect(s.estimatedShareBps).toBeNull();
  });
  it('weights the estimated share by revenue', () => {
    const s = summarizeCogs([
      row({ revenueMinor: 30000, estimatedShareBps: 0 }),
      row({ revenueMinor: 10000, estimatedShareBps: 10000, costStatus: 'estimated' }),
    ]);
    expect(s.estimatedShareBps).toBe(2500);
  });
});

describe('summarizeCogs — revenue-weighted estimate share', () => {
  it('weights by revenue, not by row count (a plain average would give 50 %)', () => {
    const s = summarizeCogs([
      row({ revenueMinor: 90000, estimatedShareBps: 1000 }),
      row({ revenueMinor: 10000, estimatedShareBps: 9000, costStatus: 'estimated' }),
      // unknown-cost rows never take part in the share
      row({
        revenueMinor: 500000,
        cogsNetMinor: null,
        marginMinor: null,
        estimatedShareBps: 10000,
      }),
    ]);
    expect(s.estimatedShareBps).toBe(1800);
  });
  it('keeps a zero-revenue known row from dividing by zero', () => {
    const s = summarizeCogs([row({ revenueMinor: 0, cogsNetMinor: 500, marginMinor: -500 })]);
    expect(s.marginPctBps).toBeNull();
    expect(s.estimatedShareBps).toBeNull();
  });
});

describe('partitionCogsRows', () => {
  const rows = [
    row({ groupKey: 'a', revenueMinor: 100 }),
    row({ groupKey: 'l1', revenueMinor: 200, costStatus: 'legacy' }),
    row({ groupKey: 'b', revenueMinor: 300, costStatus: 'estimated' }),
    row({ groupKey: 'p', revenueMinor: 400, costStatus: 'pending' }),
    row({ groupKey: 'l2', revenueMinor: 500, costStatus: 'legacy' }),
    row({ groupKey: 'c', revenueMinor: 600, cogsNetMinor: null, costStatus: 'no_recipe' }),
  ];
  const sum = (rs: CogsReportRow[]) => rs.reduce((t, r) => t + r.revenueMinor, 0);

  it('splits legacy from snapshot rows', () => {
    const p = partitionCogsRows(rows);
    expect(p.legacy.map((r) => r.groupKey)).toEqual(['l1', 'l2']);
    expect(p.snapshot.some((r) => r.costStatus === 'legacy')).toBe(false);
  });
  it('keeps the original order inside each side', () => {
    expect(partitionCogsRows(rows).snapshot.map((r) => r.groupKey)).toEqual(['a', 'b', 'p', 'c']);
  });
  it('loses and duplicates nothing (count and revenue are preserved)', () => {
    const p = partitionCogsRows(rows);
    expect(p.snapshot.length + p.legacy.length).toBe(rows.length);
    expect(sum(p.snapshot) + sum(p.legacy)).toBe(sum(rows));
  });
});
