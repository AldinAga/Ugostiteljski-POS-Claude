import { buildCogsMarginReport, type MarginAggRow } from './cogs-margin.service';

const row = (over: Partial<MarginAggRow>): MarginAggRow => ({
  group_key: 'g1',
  group_label: 'Gulaš',
  status: 'costed',
  items: 1,
  revenue_minor: '1000',
  revenue_known_minor: '1000',
  cogs_known_minor: '400',
  ...over,
});
const meta = { groupBy: 'product', currency: 'RSD' } as const;

describe('buildCogsMarginReport', () => {
  it('computes margin and basis points over the known part, as strings for money', () => {
    const r = buildCogsMarginReport([row({})], meta);
    expect(r.rows[0]).toMatchObject({
      revenueMinor: '1000',
      cogsNetMinor: '400',
      marginMinor: '600',
      marginPctBps: 6000,
      costStatus: 'costed',
      estimatedShareBps: 0,
    });
    expect(r.coverageWarning).toBeNull();
  });

  it('an unknown cost is null, never 0, and lands in the coverage warning', () => {
    const r = buildCogsMarginReport(
      [row({ status: 'no_recipe', revenue_known_minor: null, cogs_known_minor: null })],
      meta
    );
    expect(r.rows[0]).toMatchObject({
      cogsNetMinor: null,
      marginMinor: null,
      marginPctBps: null,
      costStatus: 'no_recipe',
    });
    expect(r.coverageWarning).toEqual({ itemsWithoutCost: 1, revenueWithoutCostShareBps: 10000 });
  });

  it('a mixed group keeps the margin to the known part and reports the biggest gap as its status', () => {
    const r = buildCogsMarginReport(
      [
        row({}),
        row({
          status: 'legacy',
          items: 2,
          revenue_minor: '3000',
          revenue_known_minor: null,
          cogs_known_minor: null,
        }),
        row({
          status: 'no_recipe',
          revenue_minor: '500',
          revenue_known_minor: null,
          cogs_known_minor: null,
        }),
      ],
      meta
    );
    expect(r.rows[0]).toMatchObject({
      revenueMinor: '4500',
      revenueWithCostMinor: '1000',
      cogsNetMinor: '400',
      marginPctBps: 6000,
      costStatus: 'legacy',
    });
    expect(r.coverage.items).toBe(4);
    expect(r.coverage.byStatus.legacy).toEqual({ items: 2, revenueMinor: '3000' });
    // 3500 of 4500 has no cost: 7778 bps, rounded half up.
    expect(r.coverageWarning).toEqual({ itemsWithoutCost: 3, revenueWithoutCostShareBps: 7778 });
  });

  it('estimated share is the estimated part of the revenue with a known cost', () => {
    const r = buildCogsMarginReport(
      [
        row({}),
        row({
          status: 'estimated',
          revenue_minor: '500',
          revenue_known_minor: '500',
          cogs_known_minor: '100',
        }),
      ],
      meta
    );
    expect(r.rows[0]!.costStatus).toBe('estimated');
    expect(r.rows[0]!.estimatedShareBps).toBe(3333);
  });

  it('a negative margin keeps its sign and rounds half away from zero', () => {
    const r = buildCogsMarginReport([row({ cogs_known_minor: '1500' })], meta);
    expect(r.rows[0]).toMatchObject({ marginMinor: '-500', marginPctBps: -5000 });
  });
});
