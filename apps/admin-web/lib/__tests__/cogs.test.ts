import { describe, expect, it } from 'vitest';
import {
  bpsToPercent,
  cogsErrorMessage,
  marginPctBps,
  parseCogsReport,
  parseMinor,
  partitionCogsRows,
  summarizeCogs,
} from '../cogs';
import type { CogsReportDto } from '@/types/cogs';
import type { CogsReportRow } from '@/types/cogs';

const row = (over: Partial<CogsReportRow>): CogsReportRow => {
  const r: CogsReportRow = {
    groupKey: 'k',
    groupLabel: 'Artikal',
    revenueMinor: 10000,
    revenueWithCostMinor: 0,
    cogsNetMinor: 4000,
    marginMinor: null,
    marginPctBps: 6000,
    costStatus: 'costed',
    estimatedShareBps: 0,
    ...over,
  };
  // Server semantics: a fully costed row's known revenue is its revenue; unknown cost has none.
  if (over.revenueWithCostMinor === undefined) {
    r.revenueWithCostMinor = r.cogsNetMinor === null ? 0 : r.revenueMinor;
  }
  if (over.marginMinor === undefined) {
    r.marginMinor = r.cogsNetMinor === null ? null : r.revenueWithCostMinor - r.cogsNetMinor;
  }
  return r;
};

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
    row({ groupKey: 'l1', revenueMinor: 200, cogsNetMinor: null, costStatus: 'legacy' }),
    row({ groupKey: 'b', revenueMinor: 300, costStatus: 'estimated' }),
    row({ groupKey: 'p', revenueMinor: 400, costStatus: 'pending' }),
    row({ groupKey: 'l2', revenueMinor: 500, cogsNetMinor: null, costStatus: 'legacy' }),
    // mixed row: largest gap is legacy but part of it has a known cost, so it is not legacy-only
    row({
      groupKey: 'm',
      revenueMinor: 700,
      revenueWithCostMinor: 300,
      cogsNetMinor: 100,
      costStatus: 'legacy',
    }),
    row({ groupKey: 'c', revenueMinor: 600, cogsNetMinor: null, costStatus: 'no_recipe' }),
  ];
  const sum = (rs: CogsReportRow[]) => rs.reduce((t, r) => t + r.revenueMinor, 0);

  it('splits legacy from snapshot rows', () => {
    const p = partitionCogsRows(rows);
    expect(p.legacy.map((r) => r.groupKey)).toEqual(['l1', 'l2']);
    // only the mixed row keeps the legacy status in the main table
    expect(p.snapshot.filter((r) => r.costStatus === 'legacy').map((r) => r.groupKey)).toEqual([
      'm',
    ]);
  });
  it('keeps the original order inside each side', () => {
    expect(partitionCogsRows(rows).snapshot.map((r) => r.groupKey)).toEqual([
      'a',
      'b',
      'p',
      'm',
      'c',
    ]);
  });
  it('loses and duplicates nothing (count and revenue are preserved)', () => {
    const p = partitionCogsRows(rows);
    expect(p.snapshot.length + p.legacy.length).toBe(rows.length);
    expect(sum(p.snapshot) + sum(p.legacy)).toBe(sum(rows));
  });
});

describe('summarizeCogs — server margin over revenueWithCost', () => {
  it('uses revenueWithCostMinor and the server margin, not the full revenue of a mixed row', () => {
    const s = summarizeCogs([
      row({
        revenueMinor: 10000,
        revenueWithCostMinor: 4000,
        cogsNetMinor: 1000,
        costStatus: 'no_recipe',
      }),
    ]);
    expect(s.revenueKnownMinor).toBe(4000);
    expect(s.marginMinor).toBe(3000);
    expect(s.marginPctBps).toBe(7500);
  });
});

describe('parseMinor', () => {
  it('parses plain integer strings, keeps null as null', () => {
    expect(parseMinor('12345')).toBe(12345);
    expect(parseMinor('-250')).toBe(-250);
    expect(parseMinor('0')).toBe(0);
    expect(parseMinor(null)).toBeNull();
  });
  it('rejects anything that is not a clean integer (never NaN, never 0 for junk)', () => {
    for (const bad of ['', ' 1', '1.5', '1e3', '0x10', 'abc', '--1', '1,5', undefined]) {
      expect(() => parseMinor(bad as string)).toThrow();
    }
  });
  it('rejects values a number cannot hold exactly', () => {
    expect(parseMinor('9007199254740991')).toBe(9007199254740991);
    expect(() => parseMinor('9007199254740993')).toThrow();
    expect(() => parseMinor('-9007199254740993')).toThrow();
  });
});

const dto = (over: Partial<CogsReportDto> = {}): CogsReportDto => ({
  groupBy: 'product',
  currency: 'RSD',
  from: null,
  to: null,
  rows: [
    {
      groupKey: 'p1',
      groupLabel: 'Kafa',
      revenueMinor: '10000',
      revenueWithCostMinor: '6000',
      cogsNetMinor: '2000',
      marginMinor: '4000',
      marginPctBps: 6667,
      costStatus: 'no_recipe',
      estimatedShareBps: 0,
    },
    {
      groupKey: 'p2',
      groupLabel: 'Staro',
      revenueMinor: '500',
      revenueWithCostMinor: '0',
      cogsNetMinor: null,
      marginMinor: null,
      marginPctBps: null,
      costStatus: 'legacy',
      estimatedShareBps: 0,
    },
  ],
  coverageWarning: {
    itemsWithoutCost: 3,
    revenueWithoutCostShareBps: 400,
    partialRefunds: { documents: 2, amountMinor: '1500' },
  },
  refundWriteOffMinor: '700',
  refunded: { items: 3, revenueMinor: '120000' },
  ...over,
});

describe('parseCogsReport', () => {
  it('converts every money string once and keeps unknown cost null', () => {
    const r = parseCogsReport(dto());
    expect(r.rows[0]).toMatchObject({
      revenueMinor: 10000,
      revenueWithCostMinor: 6000,
      cogsNetMinor: 2000,
      marginMinor: 4000,
      marginPctBps: 6667,
    });
    expect(r.rows[1]).toMatchObject({ cogsNetMinor: null, marginMinor: null });
    expect(r.coverageWarning?.partialRefunds).toEqual({ documents: 2, amountMinor: 1500 });
    expect(r.refundWriteOffMinor).toBe(700);
    expect(r.refunded).toEqual({ items: 3, revenueMinor: 120000 });
  });
  it('keeps a storno-only group as the server sent it: written off is negative, restocked is zero, percent stays null', () => {
    const r = parseCogsReport(
      dto({
        rows: [
          {
            groupKey: 'w',
            groupLabel: 'Otpis',
            revenueMinor: '0',
            revenueWithCostMinor: '0',
            cogsNetMinor: '400',
            marginMinor: '-400',
            marginPctBps: null,
            costStatus: 'costed',
            estimatedShareBps: 0,
          },
          {
            groupKey: 'r',
            groupLabel: 'Vraćeno',
            revenueMinor: '0',
            revenueWithCostMinor: '0',
            cogsNetMinor: '0',
            marginMinor: '0',
            marginPctBps: null,
            costStatus: 'costed',
            estimatedShareBps: 0,
          },
        ],
      })
    );
    expect(r.rows[0]).toMatchObject({ marginMinor: -400, marginPctBps: null, cogsNetMinor: 400 });
    expect(r.rows[1]).toMatchObject({ marginMinor: 0, marginPctBps: null, cogsNetMinor: 0 });
  });
  it('maps an absent refunded block to null instead of zero items', () => {
    expect(parseCogsReport(dto({ refunded: undefined })).refunded).toBeNull();
  });
  it('maps absent optional fields to null instead of 0', () => {
    const r = parseCogsReport(
      dto({
        coverageWarning: { itemsWithoutCost: 1, revenueWithoutCostShareBps: 1 },
        refundWriteOffMinor: undefined,
      })
    );
    expect(r.coverageWarning?.partialRefunds).toBeNull();
    expect(r.refundWriteOffMinor).toBeNull();
  });
  it('throws on a corrupt amount instead of showing a wrong figure', () => {
    const bad = dto();
    bad.rows[0]!.revenueMinor = '12.5';
    expect(() => parseCogsReport(bad)).toThrow();
  });
});

describe('cogsErrorMessage', () => {
  it('explains 400 (currency / range) and 403 in Serbian, anything else generically', () => {
    expect(cogsErrorMessage(400)).toMatch(/više od jedne valute/);
    expect(cogsErrorMessage(403)).toMatch(/Nemaš dozvolu/);
    expect(cogsErrorMessage(500)).toBe('Nije moguće učitati izveštaj.');
    expect(cogsErrorMessage(undefined)).toBe('Nije moguće učitati izveštaj.');
  });
});
