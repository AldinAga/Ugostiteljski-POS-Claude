import type { PaymentsByMethodRow } from '@/types';
import { formatMinorMoney, formatShare, paymentMethodLabel, shareOfTotal } from '@/lib/money';

// Cash is the saffron accent and card a graphite neutral, so the split reads at
// a glance within the palette; every other method type shares a lighter neutral.
// The label is always text too, so colour is never the only carrier of meaning.
const BAR_TONE: Record<string, string> = {
  cash: 'bg-primary-500',
  card: 'bg-gray-600 dark:bg-gray-300',
};

const DOT_TONE: Record<string, string> = {
  cash: 'bg-primary-500',
  card: 'bg-gray-600 dark:bg-gray-300',
};

interface SummaryTileProps {
  testId: string;
  label: string;
  amountMinor: number;
  currency: string;
  caption: string;
  tone?: string;
}

function SummaryTile({ testId, label, amountMinor, currency, caption, tone }: SummaryTileProps) {
  return (
    <div
      data-testid={testId}
      className="rounded-xl border border-gray-200/70 bg-white/60 p-4 dark:border-white/10 dark:bg-gray-900/40"
    >
      <div className="flex items-center gap-2 text-xs font-medium text-gray-500 dark:text-gray-400">
        {tone && <span aria-hidden="true" className={`h-2 w-2 rounded-full ${tone}`} />}
        {label}
      </div>
      <div className="mt-1 text-2xl font-semibold text-gray-900 dark:text-white">
        {formatMinorMoney(amountMinor, currency)}
      </div>
      <div className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{caption}</div>
    </div>
  );
}

function amountOf(rows: PaymentsByMethodRow[], methodType: string): number {
  return rows.find((row) => row.methodType === methodType)?.amountMinor ?? 0;
}

function countOf(rows: PaymentsByMethodRow[], methodType: string): number {
  return rows.find((row) => row.methodType === methodType)?.paymentCount ?? 0;
}

function paymentsWord(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return 'naplata';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'naplate';
  return 'naplata';
}

/**
 * Report body for GET /analytics/payments/by-method: cash vs card (and any
 * other method) for the selected range. Purely presentational — the page owns
 * loading/error states — so it renders the same in a test as in the browser.
 *
 * Reversed payments are excluded server-side; the note says so, because an
 * owner comparing this to the terminal's report should not have to guess why a
 * voided card leg is missing.
 */
export function PaymentsByMethodReport({
  rows,
  currency,
}: {
  rows: PaymentsByMethodRow[];
  currency: string;
}) {
  if (rows.length === 0) {
    return (
      <p className="py-6 text-center text-gray-600 dark:text-gray-400">
        Nema naplata za odabrani period.
      </p>
    );
  }

  const totalMinor = rows.reduce((sum, row) => sum + row.amountMinor, 0);
  const totalCount = rows.reduce((sum, row) => sum + row.paymentCount, 0);
  const cashMinor = amountOf(rows, 'cash');
  const cardMinor = amountOf(rows, 'card');

  return (
    <div>
      <div className="mb-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <SummaryTile
          testId="tile-total"
          label="Ukupno naplaćeno"
          amountMinor={totalMinor}
          currency={currency}
          caption={`${totalCount} ${paymentsWord(totalCount)}`}
        />
        <SummaryTile
          testId="tile-cash"
          label="Gotovina"
          amountMinor={cashMinor}
          currency={currency}
          caption={`${formatShare(shareOfTotal(cashMinor, totalMinor))} prometa · ${countOf(rows, 'cash')} ${paymentsWord(countOf(rows, 'cash'))}`}
          tone={DOT_TONE.cash}
        />
        <SummaryTile
          testId="tile-card"
          label="Kartica"
          amountMinor={cardMinor}
          currency={currency}
          caption={`${formatShare(shareOfTotal(cardMinor, totalMinor))} prometa · ${countOf(rows, 'card')} ${paymentsWord(countOf(rows, 'card'))}`}
          tone={DOT_TONE.card}
        />
      </div>

      <div className="overflow-x-auto">
        <table className="min-w-full text-left text-sm">
          <caption className="sr-only">Naplata po načinu plaćanja</caption>
          <thead className="border-b border-gray-200 text-gray-600 dark:border-gray-700 dark:text-gray-300">
            <tr>
              <th scope="col" className="px-4 py-3">
                Način plaćanja
              </th>
              <th scope="col" className="px-4 py-3 text-right">
                Broj naplata
              </th>
              <th scope="col" className="px-4 py-3 text-right">
                Iznos
              </th>
              <th scope="col" className="px-4 py-3">
                Udio
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const share = shareOfTotal(row.amountMinor, totalMinor);
              return (
                <tr key={row.methodType} className="border-b border-gray-100 dark:border-gray-700">
                  <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">
                    {paymentMethodLabel(row.methodType)}
                  </td>
                  <td className="px-4 py-3 text-right">{row.paymentCount}</td>
                  <td className="px-4 py-3 text-right">
                    {formatMinorMoney(row.amountMinor, currency)}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-3">
                      <div
                        aria-hidden="true"
                        className="h-1.5 w-28 overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700"
                      >
                        <div
                          className={`h-full rounded-full transition-[width] duration-300 ease-out motion-reduce:transition-none ${BAR_TONE[row.methodType] ?? 'bg-gray-400 dark:bg-gray-500'}`}
                          style={{ width: `${Math.min(100, Math.max(0, share))}%` }}
                        />
                      </div>
                      <span className="w-14 text-right text-gray-600 dark:text-gray-300">
                        {formatShare(share)}
                      </span>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">
        Prikazane su samo naplaćene uplate; stornirane uplate nisu uračunate.
      </p>
    </div>
  );
}
