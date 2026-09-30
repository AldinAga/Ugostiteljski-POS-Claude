import { apiClient } from './client';
import { formatMinorExact } from '../utils';

/**
 * Cash sessions for the owner, from these real routes:
 *   GET /payments/cash-sessions?locationId&status=open   (payments.view, every plan)
 *     -> PaymentController.paginate envelope { items, total, page, pageSize, pageCount }
 *   GET /analytics/cash/sessions?locationId&from&to      (analytics.reports.view, Starter+)
 *     -> { locationId, from, to, rows } with variance already computed server-side
 *   GET /payments/cash-sessions/:id/movements            (paginate envelope)
 *   GET /payments/cash-sessions/:id/summary              (payments.view, every plan)
 *     -> { expectedCashMinor, cashSalesMinor, cardSalesMinor, cardPaymentCount }
 * Open sessions come from payments so the screen still works on Free, where
 * the analytics module is not entitled.
 */

/** One row of GET /payments/cash-sessions. */
export interface OpenCashSession {
  id: string;
  locationId: string;
  employeeId?: string | null;
  status: string;
  openedAt: string;
  closedAt: string | null;
  openingFloatMinor?: number | null;
}

/** One row of GET /analytics/cash/sessions (AnalyticsService.cashSessionVariance). */
export interface ClosedCashSession {
  sessionId: string;
  locationId: string;
  status: string;
  openedByEmployeeName?: string | null;
  latestCloseCountByEmployeeName?: string | null;
  openedAt?: string;
  closedAt: string;
  openingFloatMinor?: number | null;
  closingCountMinor?: number | null;
  expectedCashMinor?: number | null;
  varianceMinor?: number | null;
  reconciliationStaleAt?: string | null;
}

/** cash_movements row (schema: type, amountMinor, note, createdAt). */
export interface CashMovement {
  id: string;
  type: string;
  amountMinor: number;
  note?: string | null;
  createdAt: string;
}

export interface CashSessionRow {
  id: string;
  locationId: string;
  open: boolean;
  openedAt: string | null;
  closedAt: string | null;
  openedBy: string | null;
  closedBy: string | null;
  expectedCashMinor: number | null;
  closingCountMinor: number | null;
  varianceMinor: number | null;
  reconciliationStaleAt: string | null;
}

/**
 * GET /payments/cash-sessions/:id/summary (PaymentService.getCashSessionSummary),
 * all money in integer minor units. Card never enters the drawer, so
 * `cardSalesMinor` is informational: it exists to be compared with the card
 * terminal's own end-of-day report.
 */
export interface CashSessionSummary {
  expectedCashMinor: number;
  cashSalesMinor: number;
  cardSalesMinor: number;
  cardPaymentCount: number;
}

export interface SummaryLine {
  key: 'cash' | 'expected' | 'card';
  label: string;
  value: string;
  hint?: string;
}

/** Serbian plural of „kartična naplata“: 1/21 -> naplata, 2-4 -> naplate, else naplata (gen. pl.). */
function cardPaymentsPhrase(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return `${n} kartična naplata`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${n} kartične naplate`;
  return `${n} kartičnih naplata`;
}

/**
 * Presentation rows for the session detail, in the order an owner reconciles a
 * shift.
 *
 * „Očekivana gotovina“ is shown only while the session is open. For a closed
 * session the server's `expectedCashMinor` is computed over ALL movements,
 * including the `close_count` movement the closing itself wrote, so it reads
 * opening float + counted cash instead of what was expected. The detail screen
 * already shows the authoritative „Očekivano“ (from the analytics variance
 * report) for closed sessions, so repeating a wrong figure here would only
 * contradict it.
 */
export function summaryLines(summary: CashSessionSummary, sessionOpen = true): SummaryLine[] {
  const lines: SummaryLine[] = [
    { key: 'cash', label: 'Gotovina (prodaja)', value: formatMinorExact(summary.cashSalesMinor) },
  ];
  if (sessionOpen) {
    lines.push({
      key: 'expected',
      label: 'Očekivana gotovina',
      value: formatMinorExact(summary.expectedCashMinor),
    });
  }
  lines.push({
    key: 'card',
    label: 'Kartice (uporedi sa izveštajem terminala)',
    value: formatMinorExact(summary.cardSalesMinor),
    hint: cardPaymentsPhrase(summary.cardPaymentCount),
  });
  return lines;
}

export type VarianceTone = 'short' | 'over' | 'exact' | 'unknown';

export function varianceTone(minor: number | null | undefined): VarianceTone {
  if (minor === null || minor === undefined) return 'unknown';
  return minor < 0 ? 'short' : minor > 0 ? 'over' : 'exact';
}

/** Words, not only colour: a red number alone is invisible to colour-blind owners. */
export function varianceLabel(tone: VarianceTone): string {
  switch (tone) {
    case 'short':
      return 'Manjak';
    case 'over':
      return 'Višak';
    case 'exact':
      return 'Tačno';
    default:
      return 'Nije prebrojano';
  }
}

// Raw-SQL rows can carry bigint/numeric columns as strings; money stays an
// integer count of minor units either way.
const minorOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
};

const minorOrZero = (v: unknown): number => minorOrNull(v) ?? 0;

export function mergeSessions(
  open: OpenCashSession[],
  closed: ClosedCashSession[]
): CashSessionRow[] {
  const openRows: CashSessionRow[] = open.map((s) => ({
    id: s.id,
    locationId: s.locationId,
    open: true,
    openedAt: s.openedAt,
    closedAt: null,
    openedBy: null,
    closedBy: null,
    expectedCashMinor: null,
    closingCountMinor: null,
    varianceMinor: null,
    reconciliationStaleAt: null,
  }));
  const closedRows: CashSessionRow[] = closed
    .map((s) => ({
      id: s.sessionId,
      locationId: s.locationId,
      open: false,
      openedAt: s.openedAt ?? null,
      closedAt: s.closedAt,
      openedBy: s.openedByEmployeeName ?? null,
      closedBy: s.latestCloseCountByEmployeeName ?? null,
      expectedCashMinor: minorOrNull(s.expectedCashMinor),
      closingCountMinor: minorOrNull(s.closingCountMinor),
      varianceMinor: minorOrNull(s.varianceMinor),
      reconciliationStaleAt: s.reconciliationStaleAt ?? null,
    }))
    .sort((a, b) => (b.closedAt ?? '').localeCompare(a.closedAt ?? ''));
  return [...openRows, ...closedRows];
}

const ymd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export function lastNDays(n: number, now: Date = new Date()): { from: string; to: string } {
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (n - 1));
  return { from: ymd(from), to: ymd(now) };
}

export const cashApi = {
  listOpen: async (locationId: string): Promise<OpenCashSession[]> => {
    const res = await apiClient.get<{ items: OpenCashSession[] }>('/payments/cash-sessions', {
      params: { locationId, status: 'open', pageSize: 50 },
    });
    return res.items.map((s) => ({ ...s, locationId: s.locationId ?? locationId }));
  },
  listClosed: async (
    locationId: string,
    from: string,
    to: string
  ): Promise<ClosedCashSession[]> => {
    const res = await apiClient.get<{ rows: ClosedCashSession[] }>('/analytics/cash/sessions', {
      params: { locationId, from, to },
    });
    return res.rows.map((r) => ({ ...r, locationId }));
  },
  getCashSessionSummary: async (sessionId: string): Promise<CashSessionSummary> => {
    const res = await apiClient.get<CashSessionSummary>(
      `/payments/cash-sessions/${encodeURIComponent(sessionId)}/summary`
    );
    // Raw-SQL sums can arrive as strings (bigint); money stays an integer.
    return {
      expectedCashMinor: minorOrZero(res.expectedCashMinor),
      cashSalesMinor: minorOrZero(res.cashSalesMinor),
      cardSalesMinor: minorOrZero(res.cardSalesMinor),
      cardPaymentCount: minorOrZero(res.cardPaymentCount),
    };
  },
  movements: async (sessionId: string): Promise<CashMovement[]> => {
    const res = await apiClient.get<{ items: CashMovement[] }>(
      `/payments/cash-sessions/${encodeURIComponent(sessionId)}/movements`,
      { params: { pageSize: 100 } }
    );
    return res.items;
  },
};
