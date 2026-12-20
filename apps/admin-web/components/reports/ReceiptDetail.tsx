'use client';

import { useRef, useState, type FormEvent } from 'react';
import PermissionGate from '@/components/PermissionGate';
import { useModalFocus } from '@/hooks/useModalFocus';
import { useReceiptDetail } from '@/hooks/useItemBalances';
import { ITEM_BALANCES_ENABLED } from '@/lib/itemBalancesFlag';
import { isOrderId, type ReceiptLine } from '@/lib/itemBalances';
import { formatMinorMoney, formatQuantity } from '@/lib/money';
import { PERMISSIONS } from '@/lib/permissions';

const btn =
  'min-h-10 rounded-lg px-4 py-2 text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-500';

function Money({ minor, currency }: { minor: number | null; currency: string }) {
  // Unknown is a dash, never 0,00: a line without a balance is not a line that is paid or free.
  return minor === null ? (
    <>
      <span aria-hidden="true">—</span>
      <span className="sr-only">nepoznato</span>
    </>
  ) : (
    <>{formatMinorMoney(minor, currency)}</>
  );
}

function statusOf(line: ReceiptLine): string | null {
  if (line.paidMinor === null || line.remainingMinor === null) return null;
  if (line.paid) return 'Plaćeno';
  return line.paidMinor > 0 ? 'Delimično' : 'Otvoreno';
}

export function ReceiptLines({ lines, currency }: { lines: ReceiptLine[]; currency: string }) {
  if (lines.length === 0) {
    return <p className="py-4 text-gray-600 dark:text-gray-400">Račun nema stavki.</p>;
  }
  return (
    <ul className="space-y-3" aria-label="Stavke računa">
      {lines.map((line) => {
        const status = statusOf(line);
        return (
          <li
            key={line.id}
            className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-xl border border-gray-200 p-3 text-sm dark:border-gray-700 sm:grid-cols-[1fr_auto_auto_auto]"
          >
            <div className="col-span-2 font-medium text-gray-900 dark:text-white sm:col-span-1">
              {line.name}
              {status && (
                <span
                  data-testid="line-status"
                  className={`ml-2 inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs ${
                    line.paid
                      ? 'border-green-600 text-green-800 dark:border-green-400 dark:text-green-300'
                      : 'border-gray-400 text-gray-700 dark:border-gray-500 dark:text-gray-300'
                  }`}
                >
                  {line.paid && <span aria-hidden="true">✓</span>}
                  {status}
                </span>
              )}
            </div>
            <div>
              <div className="text-xs text-gray-500 dark:text-gray-400">Količina</div>
              <div className="text-gray-900 dark:text-white">{formatQuantity(line.quantity)}</div>
            </div>
            <div>
              <div className="text-xs text-gray-500 dark:text-gray-400">Plaćeno</div>
              <div className="text-gray-900 dark:text-white">
                <Money minor={line.paidMinor} currency={currency} />
              </div>
            </div>
            <div>
              <div className="text-xs text-gray-500 dark:text-gray-400">Preostalo</div>
              <div className="text-gray-900 dark:text-white">
                <Money minor={line.remainingMinor} currency={currency} />
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function ReceiptDetailDialog({
  orderId,
  currency,
  onClose,
}: {
  orderId: string;
  currency: string;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useModalFocus(ref, onClose);
  const state = useReceiptDetail(orderId, true);
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-0 sm:items-center sm:p-4">
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby="receipt-detail-title"
        className="max-h-[90vh] w-full overflow-y-auto rounded-t-2xl bg-white p-4 shadow-xl dark:bg-gray-900 sm:max-w-2xl sm:rounded-2xl"
      >
        <div className="mb-3 flex items-start justify-between gap-3">
          <h2
            id="receipt-detail-title"
            className="text-lg font-semibold text-gray-900 dark:text-white"
          >
            Detalj računa
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Zatvori detalj računa"
            className={`${btn} border border-gray-300 text-gray-800 dark:border-gray-600 dark:text-gray-100`}
          >
            Zatvori
          </button>
        </div>
        {state.status === 'loading' && (
          <div role="status" aria-label="Učitavanje računa" data-testid="receipt-skeleton">
            <span className="sr-only">Učitavanje računa…</span>
            <div aria-hidden="true" className="space-y-3">
              {[0, 1, 2].map((i) => (
                <div
                  key={i}
                  className="h-16 animate-pulse rounded-xl bg-gray-200 motion-reduce:animate-none dark:bg-gray-700"
                />
              ))}
            </div>
          </div>
        )}
        {state.status === 'error' && (
          <div role="alert" className="space-y-3 py-2">
            <p className="text-red-700 dark:text-red-400">{state.message}</p>
            {state.retryable && (
              <button
                type="button"
                onClick={state.retry}
                className={`${btn} bg-primary-500 text-gray-900`}
              >
                Pokušaj ponovo
              </button>
            )}
          </div>
        )}
        {state.status === 'ready' && <ReceiptLines lines={state.lines} currency={currency} />}
      </div>
    </div>
  );
}

/**
 * Entry point on the by-method tab. Reports are aggregates and carry no bill ids, so the bill is
 * addressed by its id. Renders nothing (and never fetches) unless the flag is on and the caller
 * holds orders.read.
 */
export function ReceiptDetailSection({ currency }: { currency: string }) {
  const [value, setValue] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  if (!ITEM_BALANCES_ENABLED) return null;

  function submit(event: FormEvent) {
    event.preventDefault();
    const id = value.trim();
    if (!isOrderId(id)) return setInvalid(true);
    setInvalid(false);
    setOpenId(id);
  }

  return (
    <PermissionGate permission={PERMISSIONS.ORDERS_READ}>
      <form
        onSubmit={submit}
        className="mt-4 border-t border-gray-200 pt-4 dark:border-gray-700"
        aria-label="Detalj računa"
      >
        <h2 className="mb-2 font-semibold text-gray-900 dark:text-white">Detalj računa</h2>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <label className="flex-1 text-sm text-gray-700 dark:text-gray-300">
            ID računa
            <input
              value={value}
              onChange={(e) => setValue(e.target.value)}
              aria-invalid={invalid}
              aria-describedby={invalid ? 'receipt-id-error' : undefined}
              autoComplete="off"
              className="mt-1 block min-h-10 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100"
            />
          </label>
          <button type="submit" className={`${btn} bg-primary-500 text-gray-900`}>
            Prikaži detalj
          </button>
        </div>
        {invalid && (
          <p
            id="receipt-id-error"
            role="alert"
            className="mt-2 text-sm text-red-700 dark:text-red-400"
          >
            Unesite ispravan ID računa.
          </p>
        )}
      </form>
      {openId && (
        <ReceiptDetailDialog orderId={openId} currency={currency} onClose={() => setOpenId(null)} />
      )}
    </PermissionGate>
  );
}
