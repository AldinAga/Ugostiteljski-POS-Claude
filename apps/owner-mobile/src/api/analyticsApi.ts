import { apiClient } from './client';

/**
 * Sales-analytics API, written against the REAL cloud-api contract:
 *   apps/cloud-api/src/modules/analytics/analytics.controller.ts
 *   apps/cloud-api/src/modules/analytics/analytics.dto.ts  (AnalyticsRangeDto)
 *   apps/cloud-api/src/modules/analytics/analytics.service.ts (row shapes)
 *
 * These are exactly the three endpoints apps/admin-web's working Reports page
 * uses (apps/admin-web/app/(dashboard)/reports/page.tsx).
 *
 *   GET /analytics/sales/daily        ?locationId&from&to
 *   GET /analytics/sales/by-item      ?locationId&from&to
 *   GET /analytics/sales/by-employee  ?locationId&from&to
 *
 * Contract details that matter:
 *  - `locationId` is REQUIRED and must be a UUID (@IsUUID(), not optional).
 *    admin-web works around this by defaulting to the first location; this app
 *    does the same, sourcing locations from GET /restaurants (owner-mobile's
 *    "restaurant" IS a cloud-api location — see owner.service.ts).
 *  - `from`/`to` are business dates in strict 'YYYY-MM-DD' form (@Matches);
 *    anything else is a 400.
 *  - every money field is an INTEGER MINOR UNIT (para), never a float.
 *  - GET /analytics/export/csv exists but is deliberately not called here:
 *    it streams a file attachment, which this app has no download/share
 *    surface for. CSV export stays an admin-web capability.
 */

export interface AnalyticsRange {
  locationId: string;
  from: string;
  to: string;
}

export interface DailySalesRow {
  businessDate: string;
  orderCount: number;
  grossRevenueMinor: number;
  taxMinor: number;
  discountMinor: number;
  tipMinor: number;
}

export interface SalesByItemRow {
  productId: string | null;
  productName: string;
  quantitySold: number;
  revenueMinor: number;
}

export interface SalesByEmployeeRow {
  employeeId: string | null;
  employeeName: string;
  transactionCount: number;
  totalCapturedMinor: number;
}

interface AnalyticsEnvelope<TRow> {
  locationId: string;
  from: string | null;
  to: string | null;
  rows: TRow[];
}

export type DailySalesResponse = AnalyticsEnvelope<DailySalesRow>;
export type SalesByItemResponse = AnalyticsEnvelope<SalesByItemRow> & {
  /** Server-supplied caveat: gross margin is intentionally not computed. */
  marginNote?: string;
};
export type SalesByEmployeeResponse = AnalyticsEnvelope<SalesByEmployeeRow>;

export const analyticsApi = {
  salesDaily: (params: AnalyticsRange) =>
    apiClient.get<DailySalesResponse>('/analytics/sales/daily', {
      params: params as unknown as Record<string, unknown>,
    }),

  salesByItem: (params: AnalyticsRange) =>
    apiClient.get<SalesByItemResponse>('/analytics/sales/by-item', {
      params: params as unknown as Record<string, unknown>,
    }),

  salesByEmployee: (params: AnalyticsRange) =>
    apiClient.get<SalesByEmployeeResponse>('/analytics/sales/by-employee', {
      params: params as unknown as Record<string, unknown>,
    }),
};

// ---------------------------------------------------------------------------
// Pure date + aggregation helpers (unit-tested in analyticsApi.test.ts)
// ---------------------------------------------------------------------------

export type ReportTab = 'daily' | 'by-item' | 'by-employee';

export const REPORT_TABS: Array<{ key: ReportTab; label: string }> = [
  { key: 'daily', label: 'Dnevno' },
  { key: 'by-item', label: 'Po artiklu' },
  { key: 'by-employee', label: 'Po zaposlenom' },
];

/** Strict 'YYYY-MM-DD', matching the server's BUSINESS_DATE_RE. */
export function toBusinessDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export const RANGE_PRESETS = [
  { key: '7d', label: '7 dana', days: 7 },
  { key: '30d', label: '30 dana', days: 30 },
] as const;

export type RangePresetKey = (typeof RANGE_PRESETS)[number]['key'];

/** Inclusive range ending today, e.g. days=7 -> today and the 6 days before. */
export function presetRange(days: number, today: Date = new Date()): { from: string; to: string } {
  const from = new Date(today.getTime());
  from.setDate(from.getDate() - (days - 1));
  return { from: toBusinessDate(from), to: toBusinessDate(today) };
}

export interface DailyTotals {
  orderCount: number;
  grossRevenueMinor: number;
  taxMinor: number;
  discountMinor: number;
  tipMinor: number;
  averageOrderMinor: number;
}

export function totalDailySales(rows: DailySalesRow[]): DailyTotals {
  const totals = rows.reduce(
    (acc, row) => ({
      orderCount: acc.orderCount + row.orderCount,
      grossRevenueMinor: acc.grossRevenueMinor + row.grossRevenueMinor,
      taxMinor: acc.taxMinor + row.taxMinor,
      discountMinor: acc.discountMinor + row.discountMinor,
      tipMinor: acc.tipMinor + row.tipMinor,
    }),
    { orderCount: 0, grossRevenueMinor: 0, taxMinor: 0, discountMinor: 0, tipMinor: 0 }
  );

  return {
    ...totals,
    averageOrderMinor:
      totals.orderCount > 0 ? Math.round(totals.grossRevenueMinor / totals.orderCount) : 0,
  };
}

/**
 * Share of total revenue for a row, 0..1. Guards against the zero-revenue
 * range (a closed day), where every share would otherwise be NaN.
 */
export function revenueShare(revenueMinor: number, totalMinor: number): number {
  if (totalMinor <= 0) return 0;
  return revenueMinor / totalMinor;
}

export function formatShare(share: number): string {
  return `${(share * 100).toFixed(1)}%`;
}

export default analyticsApi;
