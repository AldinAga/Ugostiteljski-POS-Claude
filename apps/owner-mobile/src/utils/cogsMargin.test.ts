import { describe, it, expect, vi, beforeEach } from 'vitest';

const get = vi.fn();
vi.mock('../api/client', () => ({
  apiClient: { get: (...args: unknown[]) => get(...args) },
}));

import { cogsMarginApi, type CogsMarginReport } from '../api/cogsMarginApi';
import { buildMarginView, formatBps, money, parseMinor } from './cogsMargin';

const empty = (over: Partial<CogsMarginReport> = {}): CogsMarginReport => ({
  groupBy: 'product',
  currency: 'RSD',
  from: null,
  to: null,
  rows: [],
  coverage: { items: 0, revenueMinor: '0', byStatus: {} },
  coverageWarning: null,
  refunded: { items: 0, revenueMinor: '0' },
  ...over,
});

const row = (over = {}) => ({
  groupKey: 'p1',
  groupLabel: 'Pivo',
  revenueMinor: '100000',
  revenueWithCostMinor: '100000',
  cogsNetMinor: '40000',
  marginMinor: '60000',
  marginPctBps: 6000,
  costStatus: 'costed' as const,
  estimatedShareBps: 0,
  ...over,
});

beforeEach(() => get.mockReset());

describe('cogsMarginApi', () => {
  it('calls the real endpoint with the query params', async () => {
    get.mockResolvedValue(empty());
    const params = {
      locationId: 'l',
      from: '2026-12-01',
      to: '2026-12-07',
      groupBy: 'product' as const,
    };
    await cogsMarginApi.report(params);
    expect(get).toHaveBeenCalledWith('/analytics/cogs-margin', { params });
  });
});

describe('parseMinor / money', () => {
  it('keeps unknown unknown, never 0', () => {
    expect(parseMinor(null)).toBeNull();
    expect(parseMinor('abc')).toBeNull();
    expect(parseMinor('9007199254740993')).toBeNull();
    expect(money(null, 'RSD')).toBe('–');
    expect(parseMinor('-250')).toBe(-250);
  });
  it('formats bps', () => expect(formatBps(6050)).toBe('60,5 %'));
});

describe('buildMarginView', () => {
  it('no sales', () => expect(buildMarginView(empty()).kind).toBe('no-sales'));

  it('no recipes: no margin anywhere', () => {
    const v = buildMarginView(
      empty({
        rows: [
          row({
            marginMinor: null,
            cogsNetMinor: null,
            marginPctBps: null,
            costStatus: 'no_recipe',
          }),
        ],
        coverage: {
          items: 3,
          revenueMinor: '100000',
          byStatus: { no_recipe: { items: 3, revenueMinor: '100000' } },
        },
      })
    );
    expect(v.kind).toBe('no-costs');
    expect(v.noRecipeItems).toBe(3);
    expect(v.rows[0]!.margin).toBeNull();
  });

  it('marks estimated rows and keeps legacy apart from no_recipe', () => {
    const v = buildMarginView(
      empty({
        rows: [
          row({ costStatus: 'estimated', estimatedShareBps: 10000 }),
          row({ groupKey: 'p2', estimatedShareBps: 2500 }),
        ],
        coverage: {
          items: 9,
          revenueMinor: '200000',
          byStatus: {
            no_recipe: { items: 2, revenueMinor: '1000' },
            legacy: { items: 5, revenueMinor: '2000' },
          },
        },
      })
    );
    expect(v.rows[0]!.estimated).toBe(true);
    expect(v.rows[1]!.estimated).toBe(true);
    expect(v.noRecipeItems).toBe(2);
    expect(v.gaps.map((g) => [g.status, g.items])).toEqual([
      ['no_recipe', 2],
      ['legacy', 5],
    ]);
  });

  it('flags partial coverage and lists refunds apart', () => {
    const v = buildMarginView(
      empty({
        rows: [row({ revenueWithCostMinor: '40000' })],
        coverage: { items: 1, revenueMinor: '100000', byStatus: {} },
        refunded: { items: 2, revenueMinor: '5000' },
        refundWriteOffMinor: '300',
        coverageWarning: {
          itemsWithoutCost: 0,
          revenueWithoutCostShareBps: 0,
          partialRefunds: { documents: 1, amountMinor: '700' },
        },
      })
    );
    expect(v.rows[0]!.partialNote).toContain('samo za deo');
    expect(v.notes).toHaveLength(3);
  });
});
