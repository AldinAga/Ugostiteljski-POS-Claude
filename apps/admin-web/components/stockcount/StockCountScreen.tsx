'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { QueryErrorNotice } from '@/components/QueryErrorNotice';
import {
  useCompleteStockCount,
  usePostStockCount,
  useSetStockCountLine,
  useStartStockCount,
  useStockCount,
  useStockLevels,
} from '@/hooks';
import { useConfirm } from '@/components/ConfirmDialog';
import { WriteLock } from '@/components/licence/WriteLock';
import { useLicenceLocked } from '@/hooks/useLicenceLocked';
import { isLicenceError, licenceErrorText } from '@/lib/licenceError';
import { formatQuantity } from '@/lib/money';
import {
  countVariance,
  parseCountInput,
  stockCountErrorMessage as errText,
  systemQuantityMismatch,
} from '@/lib/stockCount';
import type { StockCount } from '@/types';

const STATUS_LABEL: Record<StockCount['status'], string> = {
  draft: 'Nacrt',
  in_progress: 'U toku',
  completed: 'Završen',
  posted: 'Proknjižen',
  cancelled: 'Otkazan',
};

interface Props {
  tenantId: string;
  count: StockCount;
  warehouseName: string;
  canEdit: boolean;
  onBack: () => void;
}

export default function StockCountScreen({
  tenantId,
  count,
  warehouseName,
  canEdit,
  onBack,
}: Props) {
  const [status, setStatus] = useState(count.status);
  const [entries, setEntries] = useState<Record<string, string>>({});
  // Last values the server confirmed per product (its own systemQuantity is what posting uses).
  const [saved, setSaved] = useState<Record<string, { counted: number; system: string | number }>>(
    {}
  );
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const { ask, dialog } = useConfirm();

  const levels = useStockLevels(tenantId, { warehouseId: count.warehouseId, activeOnly: true });
  // The list row can be stale; the detail carries the counted lines (only counted products).
  const detail = useStockCount(tenantId, count.id);
  const licenceRead = [detail, levels].find((q) => q.isError && isLicenceError(q.error));
  const licenceReadText = licenceRead ? licenceErrorText(licenceRead.error, null) : null;
  const start = useStartStockCount();
  const startedRef = useRef(false);
  const startingRef = useRef<Promise<void> | null>(null);
  const setLine = useSetStockCountLine();
  const complete = useCompleteStockCount();
  const post = usePostStockCount();

  useEffect(() => {
    const d = detail.data;
    if (!d) return;
    setStatus(d.status);
    const lines = (d.lines ?? []).filter((l) => l.countedQuantity != null);
    setSaved((s) => ({
      ...Object.fromEntries(
        lines.map((l) => [
          l.inventoryProductId,
          { counted: Number(l.countedQuantity), system: l.systemQuantity },
        ])
      ),
      ...s,
    }));
    setEntries((s) => ({
      ...Object.fromEntries(
        lines.map((l) => [l.inventoryProductId, String(Number(l.countedQuantity))])
      ),
      ...s,
    }));
  }, [detail.data]);

  const items = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (levels.data ?? []).filter(
      (i) => !q || i.name.toLowerCase().includes(q) || (i.sku ?? '').toLowerCase().includes(q)
    );
  }, [levels.data, search]);

  const editable = canEdit && (status === 'draft' || status === 'in_progress');
  // The reason is printed once by the page around this screen; here the controls are only switched off.
  const locked = useLicenceLocked();
  const onHandById = useMemo(
    () => new Map((levels.data ?? []).map((i) => [i.inventoryProductId, i.onHand])),
    [levels.data]
  );
  // Not once posted: posting itself moves on-hand to the counted figure, so afterwards the
  // saved system quantity legitimately differs from the live stock and is no longer a warning.
  // `completed` stays compared: that check is what disables the post button.
  const counting = status !== 'posted' && status !== 'cancelled';
  const mismatched = counting
    ? Object.entries(saved).filter(([id, s]) =>
        systemQuantityMismatch(s.system, onHandById.get(id))
      )
    : [];
  const savedCount = Object.keys(saved).length;
  const changed = Object.entries(saved).filter(
    ([id, s]) => countVariance(s.counted, onHandById.get(id)) !== 0
  ).length;

  // One start per count: two quick blurs would otherwise send a second start, which the server
  // answers with 404 (no longer a draft) even though the first one succeeded. A failed start
  // leaves the status untouched and throws, so no set-line is sent.
  async function ensureStarted() {
    if (status !== 'draft' || startedRef.current) return;
    startingRef.current ??= start
      .mutateAsync({ id: count.id, tenantId })
      .then((row) => {
        startedRef.current = true;
        setStatus(row.status);
      })
      .catch((e) => {
        void detail.refetch();
        throw e;
      })
      .finally(() => {
        startingRef.current = null;
      });
    await startingRef.current;
  }

  async function saveLine(inventoryProductId: string) {
    const counted = parseCountInput(entries[inventoryProductId] ?? '');
    if (counted === null || saved[inventoryProductId]?.counted === counted) return;
    setError(null);
    try {
      try {
        await ensureStarted();
      } catch (e) {
        setError(errText(e, 'start'));
        return;
      }
      const line = await setLine.mutateAsync({
        id: count.id,
        tenantId,
        data: { inventoryProductId, countedQuantity: counted },
      });
      setSaved((s) => ({
        ...s,
        [inventoryProductId]: { counted, system: line.systemQuantity },
      }));
    } catch (e) {
      setError(errText(e, 'line'));
    }
  }

  async function onComplete() {
    setError(null);
    try {
      const row = await complete.mutateAsync({ id: count.id, tenantId });
      setStatus(row.status);
    } catch (e) {
      setError(errText(e, 'complete'));
    }
  }

  async function onPost() {
    const ok = await ask({
      title: 'Proknjižiti popis?',
      message: `Zalihe se usklađuju sa izbrojanim stanjem za ${changed} artikala u skladištu ${warehouseName}. Knjiženje se ne može poništiti.`,
      confirmLabel: 'Proknjiži',
      danger: true,
    });
    if (!ok) return;
    setError(null);
    try {
      const row = await post.mutateAsync({ id: count.id, tenantId });
      setStatus(row.status);
    } catch (e) {
      setError(errText(e, 'post'));
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold admin-heading">Popis: {warehouseName}</h2>
          <p className="text-sm text-gray-600 dark:text-gray-300" role="status">
            Status: {STATUS_LABEL[status]} · uneto {savedCount} · razlika na {changed} artikala
          </p>
        </div>
        <button
          type="button"
          className="rounded border px-4 py-2 min-h-11 dark:border-gray-600"
          onClick={onBack}
        >
          Nazad na listu
        </button>
      </div>

      {/* One licence message for the whole screen: two refused reads and a refused write say the same thing. */}
      {licenceRead && <QueryErrorNotice error={licenceRead.error}>{null}</QueryErrorNotice>}
      {error && error !== licenceReadText && (
        <p
          role="alert"
          className="rounded border border-red-500 px-3 py-2 text-red-700 dark:text-red-300"
        >
          {error}
        </p>
      )}
      {detail.isError && !isLicenceError(detail.error) && (
        <p
          role="alert"
          className="rounded border border-red-500 px-3 py-2 text-red-700 dark:text-red-300"
        >
          Nije moguće učitati već unete količine popisa. Prikazani unosi možda nisu potpuni.
        </p>
      )}
      {mismatched.length > 0 && (
        <p
          role="alert"
          className="rounded border border-amber-500 px-3 py-2 text-amber-800 dark:text-amber-300"
        >
          Sistemska količina koju je server upisao ne poklapa se sa stanjem za {mismatched.length}{' '}
          artikala. Knjiženje je isključeno dok se to ne ispravi.
        </p>
      )}

      <label className="block text-sm">
        <span className="mb-1 block text-gray-600 dark:text-gray-300">Pretraga artikla</span>
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="min-h-11 w-full max-w-sm rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
        />
      </label>

      {levels.isLoading ? (
        <p role="status" className="text-gray-600 dark:text-gray-300">
          Učitavanje…
        </p>
      ) : levels.isError ? (
        isLicenceError(levels.error) ? null : (
          <p role="alert" className="text-red-700 dark:text-red-300">
            Nije moguće učitati stanje zaliha.
          </p>
        )
      ) : items.length === 0 ? (
        <p className="text-gray-600 dark:text-gray-300">Nema artikala za prikaz.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="min-w-full text-left text-sm">
            <caption className="sr-only">Unos izbrojanih količina</caption>
            <thead>
              <tr className="border-b text-gray-600 dark:text-gray-300">
                <th scope="col" className="min-w-[6.5rem] py-2 pr-3">
                  Artikal
                </th>
                <th scope="col" className="pr-3">
                  Sistem
                </th>
                <th scope="col">Izbrojano</th>
                <th scope="col">Razlika</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => {
                const id = item.inventoryProductId;
                const counted = parseCountInput(entries[id] ?? '');
                const diff = counted === null ? null : countVariance(counted, item.onHand);
                return (
                  <tr key={id} className="border-b dark:border-gray-700">
                    <td className="py-2 pr-3">{item.name}</td>
                    <td className="pr-3">{formatQuantity(item.onHand)}</td>
                    <td>
                      <input
                        inputMode="decimal"
                        aria-label={`Izbrojano: ${item.name}`}
                        disabled={!editable || locked}
                        value={entries[id] ?? ''}
                        onChange={(e) => setEntries((s) => ({ ...s, [id]: e.target.value }))}
                        onBlur={() => void saveLine(id)}
                        className="min-h-11 w-20 rounded sm:w-28 border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
                      />
                    </td>
                    <td
                      className={
                        diff === null || diff === 0
                          ? ''
                          : diff < 0
                            ? 'font-semibold text-red-700 dark:text-red-300'
                            : 'font-semibold text-green-700 dark:text-green-300'
                      }
                    >
                      {diff === null
                        ? saved[id]
                          ? '—'
                          : 'neprebrojano'
                        : `${diff > 0 ? '+' : ''}${formatQuantity(diff)}`}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {canEdit && (
        <WriteLock>
          <div className="flex flex-wrap gap-2">
            {editable && (
              <button
                type="button"
                className="btn-primary min-h-11"
                disabled={savedCount === 0 || complete.isPending}
                onClick={() => void onComplete()}
              >
                Završi popis
              </button>
            )}
            {status === 'completed' && (
              <button
                type="button"
                className="btn-primary min-h-11"
                disabled={mismatched.length > 0 || post.isPending}
                onClick={() => void onPost()}
              >
                Proknjiži razliku
              </button>
            )}
          </div>
        </WriteLock>
      )}
      {dialog}
    </div>
  );
}
