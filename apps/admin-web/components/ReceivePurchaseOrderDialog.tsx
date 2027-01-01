'use client';

import { FormEvent, useEffect, useRef, useState } from 'react';
import type { ReceiveDialogProps } from '@/types/procurement';
import { formatQuantity } from '@/lib/money';
import { useLicenceLocked } from '@/hooks/useLicenceLocked';
import { WriteLockNotice } from '@/components/licence/WriteLock';

const remainingOf = (line: { quantity: string | number; receivedQuantity: string | number }) =>
  Math.max(Number(line.quantity) - Number(line.receivedQuantity || 0), 0);

export default function ReceivePurchaseOrderDialog({
  order,
  warehouses,
  pending,
  error,
  onClose,
  onSubmit,
}: ReceiveDialogProps) {
  const lines = order.lines ?? [];
  // Only the confirm button is off: "Odustani" must stay usable so the dialog can always be left.
  const locked = useLicenceLocked();
  const [warehouseId, setWarehouseId] = useState(order.warehouseId ?? '');
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(lines.map((l) => [l.id, String(remainingOf(l))]))
  );
  const [localError, setLocalError] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    headingRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!warehouseId) return setLocalError('Izaberite skladište.');
    const receivedByLine: Record<string, number> = {};
    for (const line of lines) {
      const qty = Number(values[line.id]);
      if (!Number.isFinite(qty) || qty < 0 || qty > remainingOf(line)) {
        return setLocalError(
          `Količina za stavku ${line.lineNumber} mora biti između 0 i ${formatQuantity(remainingOf(line))}.`
        );
      }
      if (qty > 0) receivedByLine[line.id] = qty;
    }
    if (Object.keys(receivedByLine).length === 0) {
      return setLocalError('Unesite količinu bar za jednu stavku.');
    }
    setLocalError(null);
    onSubmit({ warehouseId, receivedByLine });
  }

  const message = localError ?? error;
  const field =
    'min-h-11 rounded-lg border border-gray-300 bg-white px-3 py-2 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="receive-title"
        onSubmit={submit}
        className="max-h-[90vh] w-full max-w-2xl space-y-4 overflow-y-auto rounded-2xl bg-white p-6 shadow-xl dark:bg-gray-800"
      >
        <h2
          id="receive-title"
          ref={headingRef}
          tabIndex={-1}
          className="text-lg font-semibold text-gray-900 outline-none dark:text-white"
        >
          Prijem robe, narudžbenica #{order.orderNumber}
        </h2>

        {!order.warehouseId && (
          <div className="flex flex-col gap-1">
            <label htmlFor="receive-warehouse" className="text-sm text-gray-600 dark:text-gray-300">
              Skladište
            </label>
            <select
              id="receive-warehouse"
              value={warehouseId}
              onChange={(e) => setWarehouseId(e.target.value)}
              className={field}
            >
              <option value="">Izaberite skladište</option>
              {warehouses.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </div>
        )}

        <table className="min-w-full text-left text-sm" aria-label="Stavke narudžbenice">
          <thead>
            <tr className="border-b text-gray-500 dark:border-gray-700">
              <th scope="col" className="py-2">
                Stavka
              </th>
              <th scope="col">Naručeno</th>
              <th scope="col">Već primljeno</th>
              <th scope="col">Primljeno sada</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((line) => {
              const name =
                line.inventoryProduct?.name ?? line.description ?? `Stavka ${line.lineNumber}`;
              return (
                <tr key={line.id} className="border-b border-gray-100 dark:border-gray-700">
                  <td className="py-2">{name}</td>
                  <td>{formatQuantity(Number(line.quantity))}</td>
                  <td>{formatQuantity(Number(line.receivedQuantity || 0))}</td>
                  <td className="py-1">
                    <input
                      type="number"
                      inputMode="decimal"
                      min={0}
                      max={remainingOf(line)}
                      step="any"
                      aria-label={`Primljeno sada: ${name}`}
                      value={values[line.id] ?? ''}
                      onChange={(e) => setValues({ ...values, [line.id]: e.target.value })}
                      className={`${field} w-28`}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>

        <WriteLockNotice />
        {message && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            {message}
          </p>
        )}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="min-h-11 rounded-lg border px-4 py-2 text-sm dark:border-gray-600 dark:text-gray-200"
          >
            Odustani
          </button>
          <button type="submit" disabled={pending || locked} className="btn-primary min-h-11">
            {pending ? 'Prijem u toku…' : 'Potvrdi prijem'}
          </button>
        </div>
      </form>
    </div>
  );
}
