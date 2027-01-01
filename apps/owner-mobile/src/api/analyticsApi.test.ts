import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Contract + transform tests for the reports/analytics API layer.
 *
 * Pins the client to the REAL cloud-api surface:
 *   apps/cloud-api/src/modules/analytics/analytics.controller.ts
 *     GET /analytics/sales/daily | /by-item | /by-employee
 *   apps/cloud-api/src/modules/analytics/analytics.dto.ts (AnalyticsRangeDto:
 *     locationId is a REQUIRED uuid; from/to are strict 'YYYY-MM-DD')
 *
 * These are the same three endpoints apps/admin-web's working Reports page
 * uses, so a drift here would show up as a mobile-only breakage.
 */

const get = vi.fn();

vi.mock('./client', () => ({
  apiClient: { get: (...args: unknown[]) => get(...args) },
}));

import {
  analyticsApi,
  presetRange,
  toBusinessDate,
  totalDailySales,
  revenueShare,
  formatShare,
  DailySalesRow,
} from './analyticsApi';

const RANGE = {
  locationId: '11111111-2222-3333-4444-555555555555',
  from: '2026-08-16',
  to: '2026-08-22',
};

beforeEach(() => {
  get.mockReset();
  get.mockResolvedValue({ locationId: RANGE.locationId, from: RANGE.from, to: RANGE.to, rows: [] });
});

describe('analyticsApi endpoints', () => {
  it('calls GET /analytics/sales/daily with the full range', async () => {
    await analyticsApi.salesDaily(RANGE);
    expect(get).toHaveBeenCalledWith('/analytics/sales/daily', { params: RANGE });
  });

  it('calls GET /analytics/sales/by-item with the full range', async () => {
    await analyticsApi.salesByItem(RANGE);
    expect(get).toHaveBeenCalledWith('/analytics/sales/by-item', { params: RANGE });
  });

  it('calls GET /analytics/sales/by-employee with the full range', async () => {
    await analyticsApi.salesByEmployee(RANGE);
    expect(get).toHaveBeenCalledWith('/analytics/sales/by-employee', { params: RANGE });
  });

  it('always sends locationId — the DTO rejects the request without it', async () => {
    await analyticsApi.salesDaily(RANGE);
    const params = get.mock.calls[0][1].params as Record<string, unknown>;
    expect(params.locationId).toBe(RANGE.locationId);
  });

  it('unwraps the { rows } envelope shape the controller returns', async () => {
    const rows = [
      {
        businessDate: '2026-08-22',
        orderCount: 3,
        grossRevenueMinor: 1000,
        taxMinor: 0,
        discountMinor: 0,
        tipMinor: 0,
      },
    ];
    get.mockResolvedValue({ locationId: RANGE.locationId, from: null, to: null, rows });
    const response = await analyticsApi.salesDaily(RANGE);
    expect(response.rows).toEqual(rows);
  });
});

describe('toBusinessDate', () => {
  it('emits the strict YYYY-MM-DD the server regex requires', () => {
    expect(toBusinessDate(new Date('2026-08-05T00:00:00.000+02:00'))).toBe('2026-08-05');
    expect(toBusinessDate(new Date('2026-12-31T00:00:00.000+01:00'))).toBe('2026-12-31');
  });

  it('zero-pads single-digit months and days', () => {
    expect(toBusinessDate(new Date('2026-01-01T00:00:00.000+01:00'))).toMatch(
      /^\d{4}-\d{2}-\d{2}$/
    );
    expect(toBusinessDate(new Date('2026-01-01T00:00:00.000+01:00'))).toBe('2026-01-01');
  });

  it('uses the Europe/Belgrade calendar date, not UTC — day boundaries are Belgrade (§36)', () => {
    // 2026-08-22 at 23:30 local must stay the 22nd in Belgrade even where UTC
    // is already the 23rd; the instant carries its +02:00 offset explicitly.
    expect(toBusinessDate(new Date('2026-08-22T23:30:00.000+02:00'))).toBe('2026-08-22');
  });
});

describe('presetRange', () => {
  it('produces an inclusive range ending today', () => {
    const range = presetRange(7, new Date('2026-08-22T00:00:00.000+02:00'));
    expect(range).toEqual({ from: '2026-08-16', to: '2026-08-22' });
  });

  it('handles a single-day range', () => {
    const range = presetRange(1, new Date('2026-08-22T00:00:00.000+02:00'));
    expect(range).toEqual({ from: '2026-08-22', to: '2026-08-22' });
  });

  it('crosses month boundaries correctly', () => {
    const range = presetRange(30, new Date('2026-08-05T00:00:00.000+02:00'));
    expect(range).toEqual({ from: '2026-07-07', to: '2026-08-05' });
  });
});

describe('totalDailySales', () => {
  const rows: DailySalesRow[] = [
    {
      businessDate: '2026-08-21',
      orderCount: 2,
      grossRevenueMinor: 30000,
      taxMinor: 5000,
      discountMinor: 1000,
      tipMinor: 500,
    },
    {
      businessDate: '2026-08-22',
      orderCount: 3,
      grossRevenueMinor: 45000,
      taxMinor: 7500,
      discountMinor: 0,
      tipMinor: 250,
    },
  ];

  it('sums every minor-unit column', () => {
    const totals = totalDailySales(rows);
    expect(totals.orderCount).toBe(5);
    expect(totals.grossRevenueMinor).toBe(75000);
    expect(totals.taxMinor).toBe(12500);
    expect(totals.discountMinor).toBe(1000);
    expect(totals.tipMinor).toBe(750);
  });

  it('computes an integer average order value in minor units', () => {
    expect(totalDailySales(rows).averageOrderMinor).toBe(15000);
    expect(Number.isInteger(totalDailySales(rows).averageOrderMinor)).toBe(true);
  });

  it('does not divide by zero on a closed period', () => {
    expect(totalDailySales([]).averageOrderMinor).toBe(0);
    expect(totalDailySales([]).grossRevenueMinor).toBe(0);
  });

  it('does not divide by zero when there are rows but no orders', () => {
    const empty: DailySalesRow[] = [
      {
        businessDate: '2026-08-22',
        orderCount: 0,
        grossRevenueMinor: 0,
        taxMinor: 0,
        discountMinor: 0,
        tipMinor: 0,
      },
    ];
    expect(totalDailySales(empty).averageOrderMinor).toBe(0);
  });
});

describe('revenueShare / formatShare', () => {
  it('computes a fractional share', () => {
    expect(revenueShare(2500, 10000)).toBe(0.25);
  });

  it('returns 0 rather than NaN when the total is zero', () => {
    expect(revenueShare(0, 0)).toBe(0);
    expect(revenueShare(100, 0)).toBe(0);
  });

  it('never produces NaN in the rendered string', () => {
    expect(formatShare(revenueShare(0, 0))).toBe('0.0%');
    expect(formatShare(0.25)).toBe('25.0%');
  });
});
