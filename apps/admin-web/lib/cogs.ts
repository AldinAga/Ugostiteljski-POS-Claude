import type { CogsReportRow } from '@/types/cogs';

/** 1234 -> "12,34 %". Integer math only; null (undefined share) -> "—". */
export function bpsToPercent(bps: number | null | undefined): string {
  if (bps === null || bps === undefined || !Number.isFinite(bps)) return '—';
  const value = Math.round(bps);
  const abs = Math.abs(value);
  return `${value < 0 ? '-' : ''}${Math.floor(abs / 100)},${String(abs % 100).padStart(2, '0')} %`;
}

/**
 * margin / revenue in basis points, rounded half away from zero.
 * Returns null when there is no revenue to divide by (never NaN, never a fake 0).
 */
export function marginPctBps(marginMinor: number, revenueMinor: number): number | null {
  if (!(revenueMinor > 0)) return null;
  const abs = Math.round((Math.abs(marginMinor) * 10000) / revenueMinor);
  return marginMinor < 0 ? -abs : abs;
}

export const isLegacyRow = (row: CogsReportRow) => row.costStatus === 'legacy';

/** Snapshot rows and legacy (standard-price) rows must never be mixed. */
export function partitionCogsRows(rows: CogsReportRow[]) {
  return {
    snapshot: rows.filter((row) => !isLegacyRow(row)),
    legacy: rows.filter(isLegacyRow),
  };
}

export interface CogsSummary {
  /** Revenue of snapshot rows whose cost is known; the margin base. */
  revenueKnownMinor: number;
  cogsMinor: number;
  marginMinor: number;
  marginPctBps: number | null;
  /** Share of known-cost revenue that rests on estimates, in bps. */
  estimatedShareBps: number | null;
  unknownCostRows: number;
}

/** Margin only over rows with known cost; legacy rows are excluded by the caller. */
export function summarizeCogs(snapshotRows: CogsReportRow[]): CogsSummary {
  let revenueKnownMinor = 0;
  let cogsMinor = 0;
  let estimatedWeighted = 0;
  let unknownCostRows = 0;
  for (const row of snapshotRows) {
    if (row.cogsNetMinor === null) {
      unknownCostRows += 1;
      continue;
    }
    revenueKnownMinor += row.revenueMinor;
    cogsMinor += row.cogsNetMinor;
    estimatedWeighted += row.revenueMinor * row.estimatedShareBps;
  }
  const marginMinor = revenueKnownMinor - cogsMinor;
  return {
    revenueKnownMinor,
    cogsMinor,
    marginMinor,
    marginPctBps: marginPctBps(marginMinor, revenueKnownMinor),
    estimatedShareBps:
      revenueKnownMinor > 0 ? Math.round(estimatedWeighted / revenueKnownMinor) : null,
    unknownCostRows,
  };
}
