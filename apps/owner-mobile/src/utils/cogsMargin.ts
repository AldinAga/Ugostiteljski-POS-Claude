import type { CogsMarginReport, CogsMarginRow, MarginCostStatus } from '../api/cogsMarginApi';
import { formatMinor, formatNumber } from './index';

/**
 * Pure presentation logic for the COGS margin screen. No React, no network, so the rules that keep
 * the screen honest (unknown is never zero, estimates are labelled, gaps are never summed together)
 * are unit-testable.
 */

/** Money arrives as decimal strings of minor units; null/garbage stays null (unknown), never 0. */
export function parseMinor(value: string | null | undefined): number | null {
  if (value === null || value === undefined || !/^-?\d+$/.test(value)) return null;
  const n = Number(value);
  // Beyond 2^53 a Number would silently lose cents; show "unknown" rather than a wrong figure.
  return Number.isSafeInteger(n) ? n : null;
}

/** Basis points -> "12,5 %". */
export function formatBps(bps: number | null): string {
  return bps === null ? '–' : `${formatNumber(bps / 100, 1)} %`;
}

/** formatMinor would print an unknown value as 0,00; unknown must stay visibly unknown. */
export function money(value: string | null | undefined, currency: string): string {
  const n = parseMinor(value);
  return n === null ? '–' : formatMinor(n, currency);
}

export const STATUS_LABEL: Record<MarginCostStatus, string> = {
  costed: 'Sa troškom',
  estimated: 'Procena',
  no_recipe: 'Bez normativa',
  ingredient_without_cost: 'Sastojak bez cene',
  no_warehouse: 'Bez magacina',
  pending: 'Trošak se obračunava',
  legacy: 'Starije stavke (pre snimanja troška)',
};

/** Display order of the gap statuses; each is its own line, they are never added together. */
const GAP_ORDER: MarginCostStatus[] = [
  'no_recipe',
  'ingredient_without_cost',
  'no_warehouse',
  'pending',
  'legacy',
];

export interface MarginRowView {
  key: string;
  label: string;
  revenue: string;
  /** null when no item in the row has a known cost. */
  margin: string | null;
  marginPct: string | null;
  /** True when any part of the shown margin rests on an estimated cost. */
  estimated: boolean;
  /** Set when the margin covers only part of the revenue. */
  partialNote: string | null;
  statusLabel: string;
  a11yLabel: string;
}

export interface GapLine {
  status: MarginCostStatus;
  label: string;
  items: number;
  revenue: string;
}

export interface MarginView {
  kind: 'no-sales' | 'no-costs' | 'data';
  rows: MarginRowView[];
  /** Items without a recipe; the number the owner must act on. */
  noRecipeItems: number;
  gaps: GapLine[];
  coverageRevenue: string;
  /** Separate lines, never folded into the margin: refunds, write-offs, partial refunds. */
  notes: string[];
}

function toRowView(row: CogsMarginRow, currency: string): MarginRowView {
  const revenue = parseMinor(row.revenueMinor);
  const known = parseMinor(row.revenueWithCostMinor);
  const margin = parseMinor(row.marginMinor);
  const estimated = row.costStatus === 'estimated' || row.estimatedShareBps > 0;
  const partial = margin !== null && revenue !== null && known !== null && known < revenue;
  const statusLabel =
    estimated && row.costStatus === 'costed' ? 'Procena' : STATUS_LABEL[row.costStatus];
  const marginText = margin === null ? null : formatMinor(margin, currency);
  const pctText = row.marginPctBps === null ? null : formatBps(row.marginPctBps);
  const partialNote = partial
    ? `Marža samo za deo prometa sa poznatim troškom (${formatMinor(known, currency)} od ${formatMinor(revenue, currency)}).`
    : null;
  return {
    key: row.groupKey,
    label: row.groupLabel,
    revenue: revenue === null ? '–' : formatMinor(revenue, currency),
    margin: marginText,
    marginPct: pctText,
    estimated,
    partialNote,
    statusLabel,
    a11yLabel: [
      `${row.groupLabel}: promet ${revenue === null ? 'nepoznat' : formatMinor(revenue, currency)}`,
      marginText === null
        ? 'marža nije poznata'
        : `marža ${marginText}${pctText ? `, ${pctText}` : ''}${estimated ? ', procena' : ''}`,
      partialNote ?? '',
      statusLabel,
    ]
      .filter(Boolean)
      .join('. '),
  };
}

export function buildMarginView(report: CogsMarginReport): MarginView {
  const cur = report.currency;
  const rows = report.rows.map((r) => toRowView(r, cur));
  const gaps: GapLine[] = [];
  for (const status of GAP_ORDER) {
    const slot = report.coverage.byStatus[status];
    if (slot && slot.items > 0) {
      gaps.push({
        status,
        label: STATUS_LABEL[status],
        items: slot.items,
        revenue: money(slot.revenueMinor, cur),
      });
    }
  }

  const notes: string[] = [];
  if (report.refunded.items > 0) {
    notes.push(
      `Stornirano: ${report.refunded.items} stavki, ${money(report.refunded.revenueMinor, cur)} (nije u prometu).`
    );
  }
  const writeOff = parseMinor(report.refundWriteOffMinor);
  if (writeOff !== null && writeOff > 0) {
    notes.push(
      `Otpisana roba iz storna: ${formatMinor(writeOff, cur)} (već uračunato u maržu, ne oduzima se ponovo).`
    );
  }
  const partialRefunds = report.coverageWarning?.partialRefunds;
  if (partialRefunds) {
    notes.push(
      `Delimični povraćaji: ${partialRefunds.documents} dokumenata, ${money(partialRefunds.amountMinor, cur)}. Za njih trošak nije vraćen.`
    );
  }

  const kind: MarginView['kind'] =
    report.rows.length === 0 && report.coverage.items === 0
      ? 'no-sales'
      : report.rows.every((r) => r.marginMinor === null)
        ? 'no-costs'
        : 'data';

  return {
    kind,
    rows,
    noRecipeItems: report.coverage.byStatus.no_recipe?.items ?? 0,
    gaps,
    coverageRevenue: money(report.coverage.revenueMinor, cur),
    notes,
  };
}

/** Cache identity of one margin query; must carry every loader parameter. */
export function cogsResourceKey(
  groupBy: string,
  locationId: string,
  from: string,
  to: string
): string {
  return `cogs:${groupBy}:${locationId}:${from}:${to}`;
}
