import type { CashVarianceTrendRow, DailySalesReportRow, MarginByItemRow } from '@/types';
import { formatIsoDate, formatMinorAmount } from '@/lib/money';

// Lagane vizualizacije bez biblioteke: CSS trake sa role="img" i tekstualnim
// opisom. Tabela ispod svakog grafikona ostaje izvor tačnih podataka.

const signed = (minor: number) => `${minor > 0 ? '+' : ''}${formatMinorAmount(minor)}`;

function ChartFrame({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <figure className="mb-4 rounded-xl border border-gray-200/70 bg-white/60 p-4 dark:border-white/10 dark:bg-gray-900/40">
      <figcaption className="mb-3 text-xs font-medium text-gray-600 dark:text-gray-300">
        {title}
      </figcaption>
      {children}
    </figure>
  );
}

/** Dnevni bruto prihod kao stubići. */
export function DailyRevenueChart({ rows }: { rows: DailySalesReportRow[] }) {
  if (rows.length === 0) return null;
  const max = Math.max(...rows.map((r) => r.grossRevenueMinor), 1);
  const total = rows.reduce((s, r) => s + r.grossRevenueMinor, 0);
  const label = `Dnevni bruto prihod, ${rows.length} dana, ukupno ${formatMinorAmount(total)}. Najviši dan ${formatMinorAmount(Math.max(...rows.map((r) => r.grossRevenueMinor)))}.`;
  return (
    <ChartFrame title="Bruto prihod po danima">
      <div role="img" aria-label={label} data-testid="chart-daily">
        <div className="flex h-32 items-end gap-1" aria-hidden="true">
          {rows.map((r) => (
            <div
              key={r.businessDate}
              title={`${formatIsoDate(r.businessDate)}: ${formatMinorAmount(r.grossRevenueMinor)}`}
              className="min-w-[4px] flex-1 rounded-t bg-primary-500 transition-[height] duration-300 motion-reduce:transition-none"
              style={{ height: `${Math.max(2, (r.grossRevenueMinor / max) * 100)}%` }}
            />
          ))}
        </div>
        <div
          className="mt-1 flex justify-between text-xs text-gray-600 dark:text-gray-400"
          aria-hidden="true"
        >
          <span>{formatIsoDate(rows[0].businessDate)}</span>
          <span>{formatIsoDate(rows[rows.length - 1].businessDate)}</span>
        </div>
      </div>
    </ChartFrame>
  );
}

/** Top 10 artikala po marži; artikli bez poznatog troška se ne crtaju. */
export function MarginTopChart({ rows }: { rows: MarginByItemRow[] }) {
  const known = rows.filter((r) => r.marginMinor !== null);
  if (known.length === 0) return null;
  const top = [...known]
    .sort((a, b) => (b.marginMinor as number) - (a.marginMinor as number))
    .slice(0, 10);
  const max = Math.max(...top.map((r) => Math.abs(r.marginMinor as number)), 1);
  const skipped = rows.length - known.length;
  const label = `Top ${top.length} artikala po marži: ${top
    .map((r) => `${r.productName} ${signed(r.marginMinor as number)}`)
    .join('; ')}.`;
  return (
    <ChartFrame title={`Top ${top.length} artikala po marži`}>
      <div role="img" aria-label={label} data-testid="chart-margin">
        <ul className="space-y-1.5" aria-hidden="true">
          {top.map((r, i) => {
            const m = r.marginMinor as number;
            return (
              <li key={r.productId ?? `unknown-${i}`} className="flex items-center gap-3 text-xs">
                <span className="w-32 shrink-0 truncate text-gray-700 dark:text-gray-200">
                  {r.productName}
                </span>
                <span className="h-2 flex-1 overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700">
                  <span
                    className={`block h-full rounded-full ${m < 0 ? 'bg-red-600 dark:bg-red-400' : 'bg-primary-500'}`}
                    style={{ width: `${Math.max(1, (Math.abs(m) / max) * 100)}%` }}
                  />
                </span>
                <span className="w-24 shrink-0 text-right tabular-nums text-gray-700 dark:text-gray-200">
                  {signed(m)}
                </span>
              </li>
            );
          })}
        </ul>
      </div>
      {skipped > 0 && (
        <p className="mt-2 text-xs text-gray-600 dark:text-gray-400">
          {skipped} artikala nije prikazano jer im trošak nije poznat.
        </p>
      )}
    </ChartFrame>
  );
}

/** Ukupna varijansa po danu: levo manjak (-), desno višak (+), znak je uvek i u tekstu. */
export function CashVarianceTrendChart({ rows }: { rows: CashVarianceTrendRow[] }) {
  if (rows.length === 0) return null;
  const max = Math.max(...rows.map((r) => Math.abs(r.totalVarianceMinor)), 1);
  const label = `Trend gotovinske varijanse po danima: ${rows
    .map((r) => `${formatIsoDate(r.date)} ${signed(r.totalVarianceMinor)}`)
    .join('; ')}.`;
  return (
    <ChartFrame title="Ukupna varijansa po danima (levo manjak, desno višak)">
      <div role="img" aria-label={label} data-testid="chart-cash-trend">
        <ul className="space-y-1.5" aria-hidden="true">
          {rows.map((r) => {
            const v = r.totalVarianceMinor;
            const pct = (Math.abs(v) / max) * 50;
            return (
              <li key={r.date} className="flex items-center gap-3 text-xs">
                <span className="w-24 shrink-0 text-gray-700 dark:text-gray-200">
                  {formatIsoDate(r.date)}
                </span>
                <span className="relative h-2 flex-1 rounded-full bg-gray-200 dark:bg-gray-700">
                  <span className="absolute inset-y-[-2px] left-1/2 w-px bg-gray-500 dark:bg-gray-400" />
                  {v !== 0 && (
                    <span
                      className={`absolute inset-y-0 rounded-full ${v < 0 ? 'bg-red-600 dark:bg-red-400' : 'bg-primary-500'}`}
                      style={
                        v < 0
                          ? { right: '50%', width: `${pct}%` }
                          : { left: '50%', width: `${pct}%` }
                      }
                    />
                  )}
                </span>
                <span className="w-24 shrink-0 text-right tabular-nums text-gray-700 dark:text-gray-200">
                  {signed(v)}
                </span>
              </li>
            );
          })}
        </ul>
      </div>
    </ChartFrame>
  );
}
