/**
 * COGS / "Marža" report types.
 *
 * EXPECTED SHAPE ONLY: derived from docs/superpowers/specs/cogs-average-cost-design.md
 * (sections 3.3, 3.4, 3.5, 4). The backend endpoint does not exist yet, so none of
 * this is confirmed until the endpoint ships; adjust here when it does.
 *
 * Money is integer minor units (para). Shares are basis points (1 bp = 0.01 %).
 * A null cost means "unknown", never zero.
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

export interface CogsReportRow {
  /** product id / cash session id / location id / yyyy-mm-dd, depending on groupBy. */
  groupKey: string;
  /** Display name copied into the snapshot (product name, session label, ...). */
  groupLabel: string;
  revenueMinor: number;
  /** Net of reversals; null = cost unknown (no recipe, ingredient without cost, ...). */
  cogsNetMinor: number | null;
  /** revenue - cogsNet; null whenever cogsNetMinor is null. */
  marginMinor: number | null;
  marginPctBps: number | null;
  costStatus: CogsCostStatus;
  /** Share of this row's known-cost revenue that rests on estimates (0..10000). */
  estimatedShareBps: number;
}

export interface CogsCoverageBucket {
  itemCount: number;
  revenueMinor: number;
}

export interface CogsReport {
  groupBy: CogsGroupBy;
  currency: string;
  /** Snapshot rows. Rows with costStatus 'legacy' are shown separately by the UI. */
  rows: CogsReportRow[];
  /** Item count and revenue per cost status (spec 3.3). */
  coverage: Partial<Record<CogsCostStatus, CogsCoverageBucket>>;
  /** Present whenever any revenue has no known cost. */
  coverageWarning: {
    itemsWithoutCost: number;
    revenueWithoutCostShareBps: number;
  } | null;
}

export type CogsReportState =
  | { status: 'unavailable' }
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; report: CogsReport };
