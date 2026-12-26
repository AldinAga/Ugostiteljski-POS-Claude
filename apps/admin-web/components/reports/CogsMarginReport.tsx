'use client';

import { useState } from 'react';
import { formatMinorAmount } from '@/lib/money';
import { bpsToPercent, partitionCogsRows, summarizeCogs } from '@/lib/cogs';
import { useCogsReport } from '@/hooks/useMarginReport';
import type {
  CogsCostStatus,
  CogsGroupBy,
  CogsReport,
  CogsReportRow,
  CogsReportState,
} from '@/types/cogs';

const GROUP_OPTIONS: { value: CogsGroupBy; label: string; column: string }[] = [
  { value: 'product', label: 'Po artiklu', column: 'Artikal' },
  { value: 'cash-session', label: 'Po smeni kase', column: 'Smena kase' },
  { value: 'location', label: 'Po lokaciji', column: 'Lokacija' },
  { value: 'period', label: 'Po periodu', column: 'Dan' },
];

const STATUS_LABEL: Record<CogsCostStatus, string> = {
  costed: 'snimljen trošak',
  estimated: 'procena',
  no_recipe: 'nema recepta',
  ingredient_without_cost: 'sirovina bez cene',
  no_warehouse: 'nema skladišta',
  legacy: 'standardna cena (staro)',
  pending: 'na čekanju',
};

const UNKNOWN_COST = 'nepoznat trošak, unesi recept';

function Badge({ children, tone }: { children: React.ReactNode; tone: 'amber' | 'gray' }) {
  const cls =
    tone === 'amber'
      ? 'bg-amber-100 text-amber-900 dark:bg-amber-400/20 dark:text-amber-200'
      : 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-100';
  return (
    <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${cls}`}>
      {children}
    </span>
  );
}

/** A loss is red AND carries the minus sign and a screen-reader word, so colour is never the only cue. */
function Signed({ minor, children }: { minor: number; children: React.ReactNode }) {
  if (minor >= 0) return <>{children}</>;
  return (
    <span data-testid="cogs-negative" className="font-semibold text-red-700 dark:text-red-400">
      {children}
      <span className="sr-only"> (gubitak)</span>
    </span>
  );
}

function Card({
  testId,
  label,
  value,
  note,
  negative = false,
}: {
  testId: string;
  label: string;
  value: string;
  note?: string;
  negative?: boolean;
}) {
  return (
    <div
      data-testid={testId}
      className="rounded-xl border border-gray-200/70 bg-white/60 p-4 dark:border-white/10 dark:bg-gray-900/40"
    >
      <div className="text-xs font-medium text-gray-600 dark:text-gray-300">{label}</div>
      <div
        className={`mt-1 text-2xl font-semibold ${
          negative ? 'text-red-700 dark:text-red-400' : 'text-gray-900 dark:text-white'
        }`}
      >
        {value}
        {negative && <span className="sr-only"> (gubitak)</span>}
      </div>
      {note && <div className="mt-0.5 text-xs text-gray-600 dark:text-gray-300">{note}</div>}
    </div>
  );
}

function CostCell({ row }: { row: CogsReportRow }) {
  if (row.cogsNetMinor === null && row.costStatus === 'legacy') {
    return <span className="text-xs text-gray-700 dark:text-gray-300">nema snimka troška</span>;
  }
  if (row.cogsNetMinor === null) {
    return <span className="text-xs text-amber-800 dark:text-amber-300">{UNKNOWN_COST}</span>;
  }
  return <>{formatMinorAmount(row.cogsNetMinor)}</>;
}

function StatusCell({ row }: { row: CogsReportRow }) {
  const estimated = row.costStatus === 'estimated' || row.estimatedShareBps > 0;
  return (
    <div className="flex flex-wrap items-center gap-1">
      {row.costStatus !== 'costed' && row.costStatus !== 'estimated' && (
        <Badge tone="gray">{STATUS_LABEL[row.costStatus]}</Badge>
      )}
      {estimated && (
        <Badge tone="amber">
          procena{row.estimatedShareBps > 0 ? ` ${bpsToPercent(row.estimatedShareBps)}` : ''}
        </Badge>
      )}
    </div>
  );
}

function RowsTable({
  rows,
  caption,
  groupColumn,
  currency,
}: {
  rows: CogsReportRow[];
  caption: string;
  groupColumn: string;
  currency: string;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="min-w-full text-left text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead className="border-b border-gray-200 text-gray-700 dark:border-gray-700 dark:text-gray-200">
          <tr>
            <th scope="col" className="px-4 py-3">
              {groupColumn}
            </th>
            <th scope="col" className="px-4 py-3">
              Prihod ({currency})
            </th>
            <th scope="col" className="px-4 py-3">
              Trošak ({currency})
            </th>
            <th scope="col" className="px-4 py-3">
              Marža ({currency})
            </th>
            <th scope="col" className="px-4 py-3">
              Marža %
            </th>
            <th scope="col" className="px-4 py-3">
              Status
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.groupKey} className="border-b border-gray-100 dark:border-gray-700">
              <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">
                {row.groupLabel}
              </td>
              <td className="px-4 py-3">{formatMinorAmount(row.revenueMinor)}</td>
              <td className="px-4 py-3">
                <CostCell row={row} />
              </td>
              <td className="px-4 py-3">
                {row.marginMinor === null ? (
                  '—'
                ) : (
                  <Signed minor={row.marginMinor}>{formatMinorAmount(row.marginMinor)}</Signed>
                )}
              </td>
              <td className="px-4 py-3">
                {row.marginPctBps === null ? (
                  <span data-testid="cogs-pct-none">
                    —
                    {row.marginMinor !== null && (
                      <span className="block text-xs text-gray-600 dark:text-gray-300">
                        nema prihoda
                      </span>
                    )}
                  </span>
                ) : (
                  <Signed minor={row.marginPctBps}>{bpsToPercent(row.marginPctBps)}</Signed>
                )}
              </td>
              <td className="px-4 py-3">
                <StatusCell row={row} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ReadyReport({ report, groupColumn }: { report: CogsReport; groupColumn: string }) {
  const { snapshot, legacy } = partitionCogsRows(report.rows);
  const summary = summarizeCogs(snapshot);
  const warning = report.coverageWarning;

  if (snapshot.length === 0 && legacy.length === 0) {
    return (
      <p className="py-6 text-center text-gray-700 dark:text-gray-300">
        Nema zatvorenih računa sa snimljenim troškom za odabrani period.
      </p>
    );
  }

  return (
    <div className="space-y-6">
      {warning && (
        <p
          role="status"
          className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-400/40 dark:bg-amber-400/10 dark:text-amber-200"
        >
          Upozorenje o pokrivenosti: {warning.itemsWithoutCost} stavki nema poznat trošak (
          {bpsToPercent(warning.revenueWithoutCostShareBps)} prihoda). Marža ispod je računata samo
          nad stavkama sa poznatim troškom.
        </p>
      )}
      {warning?.partialRefunds && (
        <p
          role="status"
          data-testid="cogs-partial-refunds"
          className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-400/40 dark:bg-amber-400/10 dark:text-amber-200"
        >
          Delimični povraćaji: {warning.partialRefunds.documents} dokumenata na ukupno{' '}
          {formatMinorAmount(warning.partialRefunds.amountMinor)} {report.currency} nema stavki, pa
          ni prihod ni trošak za njih nisu stornirani i marža može biti netačna.
        </p>
      )}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card
          testId="cogs-card-revenue"
          label="Prihod sa poznatim troškom"
          value={formatMinorAmount(summary.revenueKnownMinor)}
          note={report.currency}
        />
        <Card
          testId="cogs-card-cogs"
          label="Trošak (COGS)"
          value={formatMinorAmount(summary.cogsMinor)}
          note={report.currency}
        />
        <Card
          testId="cogs-card-margin"
          label="Marža"
          value={formatMinorAmount(summary.marginMinor)}
          note={`${bpsToPercent(summary.marginPctBps)} · ${report.currency}`}
          negative={summary.marginMinor < 0}
        />
        <Card
          testId="cogs-card-estimated"
          label="Udeo procene"
          value={bpsToPercent(summary.estimatedShareBps)}
          note="prihoda sa troškom koji je procena"
        />
      </div>

      {report.refundWriteOffMinor !== null && (
        <div data-testid="cogs-writeoff">
          <Card
            testId="cogs-card-writeoff"
            label="Otpisana roba (storno bez povratka na stanje)"
            value={formatMinorAmount(report.refundWriteOffMinor)}
            note={`${report.currency} · već uračunato u trošak i maržu iznad`}
          />
        </div>
      )}

      {report.refunded !== null && report.refunded.items > 0 && (
        <p
          role="status"
          data-testid="cogs-refunded"
          className="rounded-lg border border-gray-300 bg-gray-50 p-3 text-sm text-gray-900 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
        >
          Stornirano: {report.refunded.items} stavki,{' '}
          {formatMinorAmount(report.refunded.revenueMinor)} {report.currency}. Nije uračunato u
          prihod iznad.
        </p>
      )}

      {snapshot.length > 0 && (
        <RowsTable
          rows={snapshot}
          caption="Marža sa snimljenim troškom"
          groupColumn={groupColumn}
          currency={report.currency}
        />
      )}

      {legacy.length > 0 && (
        <section
          aria-labelledby="cogs-legacy-title"
          data-testid="cogs-legacy"
          className="rounded-xl border border-dashed border-gray-400 p-4 dark:border-gray-500"
        >
          <h3 id="cogs-legacy-title" className="font-semibold text-gray-900 dark:text-white">
            Stari obračun (standardna cena)
          </h3>
          <p className="mb-3 text-sm text-gray-700 dark:text-gray-300">
            Ove stavke nemaju snimljen trošak i nisu uračunate u maržu iznad.
          </p>
          <RowsTable
            rows={legacy}
            caption="Stari obračun po standardnoj ceni"
            groupColumn={groupColumn}
            currency={report.currency}
          />
        </section>
      )}
    </div>
  );
}

/** Presentational body: renders whatever state it is given, never invents data. */
export function CogsMarginReport({
  state,
  groupBy = 'product',
}: {
  state: CogsReportState;
  groupBy?: CogsGroupBy;
}) {
  const groupColumn = GROUP_OPTIONS.find((o) => o.value === groupBy)?.column ?? 'Artikal';
  switch (state.status) {
    case 'unavailable':
      return (
        <p role="status" className="py-6 text-center text-gray-700 dark:text-gray-300">
          Izveštaj marže još nije dostupan. Prikazaće se čim server počne da ga isporučuje.
        </p>
      );
    case 'loading':
      return (
        <p role="status" className="py-6 text-center text-gray-700 dark:text-gray-300">
          Učitavanje…
        </p>
      );
    case 'error':
      return (
        <p role="alert" className="py-6 text-center text-red-700 dark:text-red-400">
          {state.message}
        </p>
      );
    case 'ready':
      return <ReadyReport report={state.report} groupColumn={groupColumn} />;
  }
}

/** Tab panel: picks the grouping, asks the data hook, hands the state to the body. */
export function CogsMarginPanel({
  locationId,
  from,
  to,
}: {
  locationId: string;
  from: string;
  to: string;
}) {
  const [groupBy, setGroupBy] = useState<CogsGroupBy>('product');
  const state = useCogsReport({ locationId, from, to, groupBy });
  return (
    <div
      role="tabpanel"
      id="reports-panel-cogs"
      aria-labelledby="reports-tab-cogs"
      className="admin-card space-y-4 p-4"
    >
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h2 className="font-semibold text-gray-900 dark:text-white">Marža</h2>
        <div className="flex flex-col">
          <label htmlFor="cogs-group-by" className="mb-1 text-xs text-gray-600 dark:text-gray-300">
            Grupisanje
          </label>
          <select
            id="cogs-group-by"
            value={groupBy}
            onChange={(e) => setGroupBy(e.target.value as CogsGroupBy)}
            className="min-h-11 rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-800"
          >
            {GROUP_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </div>
      </div>
      <CogsMarginReport state={state} groupBy={groupBy} />
    </div>
  );
}
