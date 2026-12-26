/**
 * COGS / "Marža" report types, matching GET /analytics/cogs-margin in apps/cloud-api
 * (cogs-margin.service.ts). Wire types (Dto) carry money as decimal strings (bigint); the app
 * types carry integer minor units as numbers, converted once in lib/cogs.ts (parseCogsReport).
 * Shares are basis points. A null cost means "unknown", never zero.
 */

/**
 * 'pending' comes from the spec's cost_status CHECK but its meaning is UNVERIFIED:
 * the UI only labels it, it never computes anything from it.
 */
export type CogsCostStatus =
  | 'costed'
  | 'estimated'
  | 'no_recipe'
  | 'ingredient_without_cost'
  | 'no_warehouse'
  | 'legacy'
  | 'pending';

/** Spec section 4: product, cash session (not worker shifts), location, business date. */
export type CogsGroupBy = 'product' | 'cash-session' | 'location' | 'period';

/** Wire shape: every *Minor amount is a decimal string. */
export interface CogsReportRowDto {
  groupKey: string;
  groupLabel: string;
  revenueMinor: string;
  /** Revenue of the items whose cost is known; margin and margin % are over this part only. */
  revenueWithCostMinor: string;
  cogsNetMinor: string | null;
  marginMinor: string | null;
  marginPctBps: number | null;
  /** A mixed row carries the status of its largest cost gap. */
  costStatus: CogsCostStatus;
  estimatedShareBps: number;
}

export interface CogsReportDto {
  groupBy: CogsGroupBy;
  currency: string;
  from: string | null;
  to: string | null;
  rows: CogsReportRowDto[];
  coverageWarning: {
    itemsWithoutCost: number;
    revenueWithoutCostShareBps: number;
    /** Refund documents smaller than their bill: no cost was reversed for them. */
    partialRefunds?: { documents: number; amountMinor: string };
  } | null;
  /**
   * Cost of goods reversed by a full-bill storno and written off (not restocked). Informative:
   * this cost is already inside cogsNetMinor and marginMinor, so it is never subtracted again.
   */
  refundWriteOffMinor?: string;
  /** Storno'd items: left out of every revenueMinor. Optional only for servers older than PR #151. */
  refunded?: { items: number; revenueMinor: string };
}

export interface CogsReportRow {
  /** product id / cash session id / location id / yyyy-mm-dd, depending on groupBy. */
  groupKey: string;
  groupLabel: string;
  revenueMinor: number;
  revenueWithCostMinor: number;
  /** Net of reversals; null = cost unknown. */
  cogsNetMinor: number | null;
  /** Server value (over revenueWithCostMinor); null whenever cogsNetMinor is null. */
  marginMinor: number | null;
  marginPctBps: number | null;
  costStatus: CogsCostStatus;
  /** Share of this row's known-cost revenue that rests on estimates (0..10000). */
  estimatedShareBps: number;
}

export interface CogsReport {
  groupBy: CogsGroupBy;
  currency: string;
  rows: CogsReportRow[];
  coverageWarning: {
    itemsWithoutCost: number;
    revenueWithoutCostShareBps: number;
    partialRefunds: { documents: number; amountMinor: number } | null;
  } | null;
  /** Written-off goods after a storno; already inside the cost and margin, shown as information only. */
  refundWriteOffMinor: number | null;
  /** Storno'd items, never part of revenue; null = server did not send the block. */
  refunded: { items: number; revenueMinor: number } | null;
}

export type CogsReportState =
  | { status: 'unavailable' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; report: CogsReport };
