'use client';

import { useMemo, useState } from 'react';
import { useCreatePurchaseOrder, useStockLevels } from '@/hooks';
import { useConfirm } from '@/components/ConfirmDialog';
import { formatQuantity } from '@/lib/money';
import { WriteLock } from '@/components/licence/WriteLock';
import { procurementErrorMessage } from '@/lib/procurementMessages';
import {
  buildReorderPurchaseOrder,
  minorToInput,
  suggestedQuantity,
  type ReorderDraftRow,
} from '@/lib/reorderDraft';
import type { ReorderReportItem } from '@/types';

interface Props {
  tenantId: string;
  items: ReorderReportItem[];
  suppliers: { id: string; name: string }[];
  warehouses: { id: string; name: string }[];
  canCreate: boolean;
}

const rowKey = (i: ReorderReportItem) => `${i.inventoryProductId}|${i.warehouseId}`;
const field =
  'min-h-11 rounded-lg border border-gray-300 bg-white px-2 text-sm dark:border-gray-600 dark:bg-gray-900';

/** Tab "Predlozi": označi stavke, izaberi dobavljača, napravi nacrt narudžbenice. */
export default function ReorderSuggestions({
  tenantId,
  items,
  suppliers,
  warehouses,
  canCreate,
}: Props) {
  const createPo = useCreatePurchaseOrder();
  const { ask, dialog } = useConfirm();
  // Last known average cost only prefills the price; the owner can always overwrite it.
  const levels = useStockLevels(tenantId, undefined, { enabled: Boolean(tenantId) });
  const costById = useMemo(() => {
    const map = new Map<string, number>();
    for (const l of levels.data ?? []) {
      const cost = Number(l.averageCostMinor);
      if (l.averageCostMinor != null && Number.isFinite(cost)) map.set(l.inventoryProductId, cost);
    }
    return map;
  }, [levels.data]);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [qty, setQty] = useState<Record<string, string>>({});
  const [cost, setCost] = useState<Record<string, string>>({});
  const [supplierId, setSupplierId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const whName = (id: string) => warehouses.find((w) => w.id === id)?.name ?? id.slice(0, 8);
  const qtyOf = (i: ReorderReportItem) => qty[rowKey(i)] ?? String(suggestedQuantity(i));
  const costOf = (i: ReorderReportItem) =>
    cost[rowKey(i)] ??
    (costById.has(i.inventoryProductId) ? minorToInput(costById.get(i.inventoryProductId)!) : '');

  function toggle(key: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }

  async function onCreate() {
    setError(null);
    setSuccess(null);
    const rows: ReorderDraftRow[] = items
      .filter((i) => selected.has(rowKey(i)))
      .map((i) => ({
        inventoryProductId: i.inventoryProductId,
        warehouseId: i.warehouseId,
        quantity: qtyOf(i),
        unitCost: costOf(i),
      }));
    const result = buildReorderPurchaseOrder({ tenantId, supplierId, rows });
    if (!result.ok) {
      setError(result.error);
      return;
    }
    const supplier = suppliers.find((s) => s.id === supplierId)?.name ?? '';
    const ok = await ask({
      title: 'Napraviti nacrt narudžbenice?',
      message: `Nacrt za dobavljača ${supplier} sa ${rows.length} stavki biće sačuvan u listi narudžbenica.`,
      confirmLabel: 'Napravi nacrt',
    });
    if (!ok) return;
    try {
      const order = await createPo.mutateAsync(result.dto);
      setSuccess(`Nacrt narudžbenice #${order.orderNumber} je napravljen.`);
      setSelected(new Set());
    } catch (err) {
      setError(procurementErrorMessage(err, 'Pravljenje narudžbenice nije uspelo.'));
    }
  }

  return (
    <div className="admin-card p-6">
      {dialog}
      {items.length === 0 ? (
        <p className="text-center text-gray-500">Nema artikala ispod minimalne zalihe.</p>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table
              className="min-w-full text-left text-sm"
              aria-label="Artikli ispod minimalne zalihe"
            >
              <thead>
                <tr className="border-b text-gray-500">
                  {canCreate && (
                    <th scope="col" className="w-11 py-2">
                      Izbor
                    </th>
                  )}
                  <th scope="col" className="py-2">
                    Artikal
                  </th>
                  <th scope="col">Skladište</th>
                  <th scope="col">Na stanju</th>
                  <th scope="col">Min.</th>
                  <th scope="col">Količina</th>
                  <th scope="col">Cena</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => {
                  const key = rowKey(item);
                  const on = selected.has(key);
                  return (
                    <tr key={key} className="border-b border-gray-100 dark:border-gray-700">
                      {canCreate && (
                        <td className="py-1">
                          <label className="flex h-11 w-11 items-center justify-center">
                            <input
                              type="checkbox"
                              className="h-5 w-5"
                              aria-label={`Izaberi ${item.name}`}
                              checked={on}
                              onChange={() => toggle(key)}
                            />
                          </label>
                        </td>
                      )}
                      <td className="py-2">{item.name}</td>
                      <td>{whName(item.warehouseId)}</td>
                      <td>{formatQuantity(item.onHand)}</td>
                      <td>{formatQuantity(item.reorderLevel)}</td>
                      <td>
                        {canCreate ? (
                          <input
                            className={`${field} w-24`}
                            inputMode="decimal"
                            aria-label={`Količina: ${item.name}`}
                            value={qtyOf(item)}
                            onChange={(e) => setQty({ ...qty, [key]: e.target.value })}
                          />
                        ) : (
                          formatQuantity(suggestedQuantity(item))
                        )}
                      </td>
                      <td>
                        {canCreate && (
                          <input
                            className={`${field} w-28`}
                            inputMode="decimal"
                            placeholder="0,00"
                            aria-label={`Jedinična cena: ${item.name}`}
                            value={costOf(item)}
                            onChange={(e) => setCost({ ...cost, [key]: e.target.value })}
                          />
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {canCreate && (
            <WriteLock>
              <div className="mt-4 flex flex-wrap items-end gap-3">
                <label className="flex flex-col gap-1 text-sm">
                  Dobavljač
                  <select
                    className={`${field} min-w-56`}
                    value={supplierId}
                    onChange={(e) => setSupplierId(e.target.value)}
                  >
                    <option value="">Izaberite…</option>
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="btn-primary min-h-11 px-4 text-sm"
                  disabled={selected.size === 0 || createPo.isPending}
                  onClick={onCreate}
                >
                  Napravi narudžbenicu ({selected.size})
                </button>
              </div>
            </WriteLock>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="mt-3 text-sm text-red-700 dark:text-red-400">
          {error}
        </p>
      )}
      {success && (
        <p role="status" className="mt-3 text-sm text-green-700 dark:text-green-400">
          {success}
        </p>
      )}
    </div>
  );
}
