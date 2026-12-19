import type { CogsReport, CogsReportDto, CogsReportRow } from '@/types/cogs';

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

/**
 * The ONLY string -> number conversion of server money (bigint decimal strings). null stays null
 * (unknown, never 0); anything that is not a plain integer, or would lose precision as a number,
 * throws so a bad payload becomes an error state instead of a wrong figure.
 */
export function parseMinor(value: string | null | undefined): number | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !/^-?\d+$/.test(value)) {
    throw new Error('Neispravan iznos u odgovoru servera');
  }
  const big = BigInt(value);
  if (big > BigInt(Number.MAX_SAFE_INTEGER) || big < -BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('Iznos van opsega');
  }
  return Number(big);
}

const minor = (v: string | null | undefined): number => {
  const n = parseMinor(v);
  if (n === null) throw new Error('Iznos nedostaje u odgovoru servera');
  return n;
};

/** Wire DTO -> app report. Server figures are kept as sent; nothing is recomputed per row. */
export function parseCogsReport(dto: CogsReportDto): CogsReport {
  const w = dto.coverageWarning;
  return {
    groupBy: dto.groupBy,
    currency: dto.currency,
    rows: dto.rows.map((r) => ({
      groupKey: r.groupKey,
      groupLabel: r.groupLabel,
      revenueMinor: minor(r.revenueMinor),
      revenueWithCostMinor: minor(r.revenueWithCostMinor),
      cogsNetMinor: parseMinor(r.cogsNetMinor),
      marginMinor: parseMinor(r.marginMinor),
      marginPctBps: r.marginPctBps,
      costStatus: r.costStatus,
      estimatedShareBps: r.estimatedShareBps,
    })),
    coverageWarning: w
      ? {
          itemsWithoutCost: w.itemsWithoutCost,
          revenueWithoutCostShareBps: w.revenueWithoutCostShareBps,
          partialRefunds: w.partialRefunds
            ? {
                documents: w.partialRefunds.documents,
                amountMinor: minor(w.partialRefunds.amountMinor),
              }
            : null,
        }
      : null,
    refundWriteOffMinor:
      dto.refundWriteOffMinor === undefined ? null : minor(dto.refundWriteOffMinor),
    refunded: dto.refunded
      ? { items: dto.refunded.items, revenueMinor: minor(dto.refunded.revenueMinor) }
      : null,
  };
}

/** Plain-Serbian text for a failed margin request (status from apiClient errors). */
export function cogsErrorMessage(status: number | undefined): string {
  if (status === 400) {
    return 'Izveštaj nije moguće prikazati za ovaj opseg: u njemu je više od jedne valute ili opseg datuma nije ispravan. Suzi opseg.';
  }
  if (status === 403) return 'Nemaš dozvolu za pregled izveštaja marže.';
  return 'Nije moguće učitati izveštaj.';
}

export const isLegacyRow = (row: CogsReportRow) => row.costStatus === 'legacy';

/**
 * Only rows with no known cost at all go to the legacy section. A mixed row whose largest gap is
 * 'legacy' still has a known part and stays in the main table (its status badge says so).
 */
export function partitionCogsRows(rows: CogsReportRow[]) {
  const legacy = rows.filter((row) => isLegacyRow(row) && row.cogsNetMinor === null);
  return { snapshot: rows.filter((row) => !legacy.includes(row)), legacy };
}

export interface CogsSummary {
  /** Revenue with known cost (server revenueWithCostMinor); the margin base. */
  revenueKnownMinor: number;
  cogsMinor: number;
  marginMinor: number;
  marginPctBps: number | null;
  /** Share of known-cost revenue that rests on estimates, in bps. */
  estimatedShareBps: number | null;
  unknownCostRows: number;
}

/** Totals of the server's per-row figures; legacy rows are excluded by the caller. */
export function summarizeCogs(snapshotRows: CogsReportRow[]): CogsSummary {
  let revenueKnownMinor = 0;
  let cogsMinor = 0;
  let marginMinor = 0;
  let estimatedWeighted = 0;
  let unknownCostRows = 0;
  for (const row of snapshotRows) {
    if (row.cogsNetMinor === null || row.marginMinor === null) {
      unknownCostRows += 1;
      continue;
    }
    revenueKnownMinor += row.revenueWithCostMinor;
    cogsMinor += row.cogsNetMinor;
    marginMinor += row.marginMinor;
    estimatedWeighted += row.revenueWithCostMinor * row.estimatedShareBps;
  }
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
