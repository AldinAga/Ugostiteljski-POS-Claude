import { apiClient } from './client';

/**
 * COGS margin API, written against the REAL cloud-api contract:
 *   apps/cloud-api/src/modules/analytics/analytics.controller.ts  (GET /analytics/cogs-margin)
 *   apps/cloud-api/src/modules/analytics/analytics.dto.ts         (CogsMarginQueryDto)
 *   apps/cloud-api/src/modules/analytics/cogs-margin.service.ts   (CogsMarginReport)
 *
 * Contract details that matter:
 *  - Money arrives as DECIMAL STRINGS of integer minor units (bigint-safe), not numbers.
 *  - `null` cost / margin means "unknown", never zero.
 *  - `locationId` is a required UUID, `groupBy` one of the four values below.
 */

export type CogsGroupBy = 'product' | 'cash-session' | 'location' | 'period';

export type MarginCostStatus =
  | 'costed'
  | 'estimated'
  | 'no_recipe'
  | 'ingredient_without_cost'
  | 'no_warehouse'
  | 'legacy'
  | 'pending';

export interface CogsMarginRow {
  groupKey: string;
  groupLabel: string;
  revenueMinor: string;
  /** Revenue of the items whose cost is known; margin is computed over this part only. */
  revenueWithCostMinor: string;
  cogsNetMinor: string | null;
  marginMinor: string | null;
  marginPctBps: number | null;
  costStatus: MarginCostStatus;
  estimatedShareBps: number;
}

export interface CogsMarginReport {
  groupBy: CogsGroupBy;
  currency: string;
  from: string | null;
  to: string | null;
  rows: CogsMarginRow[];
  coverage: {
    items: number;
    revenueMinor: string;
    byStatus: Record<string, { items: number; revenueMinor: string }>;
  };
  coverageWarning: {
    itemsWithoutCost: number;
    revenueWithoutCostShareBps: number;
    partialRefunds?: { documents: number; amountMinor: string };
  } | null;
  /** Informative only: this cost is ALREADY inside the margin. */
  refundWriteOffMinor?: string;
  refunded: { items: number; revenueMinor: string };
}

export interface CogsMarginParams {
  locationId: string;
  from: string;
  to: string;
  groupBy: CogsGroupBy;
}

export const cogsMarginApi = {
  report: (params: CogsMarginParams) =>
    apiClient.get<CogsMarginReport>('/analytics/cogs-margin', {
      params: params as unknown as Record<string, unknown>,
    }),
};
