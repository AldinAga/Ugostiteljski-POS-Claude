'use client';

import { useState } from 'react';
import { QueryErrorNotice } from '@/components/QueryErrorNotice';
import { useCreateStockCount, useStockCounts } from '@/hooks';
import { licenceErrorText } from '@/lib/licenceError';
import type { StockCount, Warehouse } from '@/types';
import StockCountScreen from './StockCountScreen';
import { WriteLock } from '@/components/licence/WriteLock';

const STATUS_LABEL: Record<StockCount['status'], string> = {
  draft: 'Nacrt',
  in_progress: 'U toku',
  completed: 'Završen',
  posted: 'Proknjižen',
  cancelled: 'Otkazan',
};

export default function StockCountsTab({
  tenantId,
  warehouses,
  canEdit,
}: {
  tenantId: string;
  warehouses: Warehouse[];
  canEdit: boolean;
}) {
  const counts = useStockCounts(tenantId);
  const create = useCreateStockCount();
  const [warehouseId, setWarehouseId] = useState('');
  const [open, setOpen] = useState<StockCount | null>(null);
  const [error, setError] = useState<string | null>(null);
  const nameOf = (id: string) => warehouses.find((w) => w.id === id)?.name ?? 'Skladište';

  if (open) {
    return (
      <div className="admin-card p-6">
        <StockCountScreen
          tenantId={tenantId}
          count={open}
          warehouseName={nameOf(open.warehouseId)}
          canEdit={canEdit}
          onBack={() => setOpen(null)}
        />
      </div>
    );
  }

  return (
    <div className="space-y-4 admin-card p-6">
      {canEdit && (
        <WriteLock>
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={async (event) => {
              event.preventDefault();
              if (!warehouseId) return;
              setError(null);
              try {
                setOpen(await create.mutateAsync({ tenantId, warehouseId }));
              } catch (e) {
                setError(e instanceof Error && e.message ? e.message : 'Popis nije pokrenut.');
              }
            }}
          >
            <label className="text-sm">
              <span className="mb-1 block text-gray-600 dark:text-gray-300">
                Skladište za popis
              </span>
              <select
                value={warehouseId}
                onChange={(e) => setWarehouseId(e.target.value)}
                className="min-h-11 rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
              >
                <option value="">Izaberite skladište</option>
                {warehouses.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="submit"
              className="btn-primary min-h-11"
              disabled={!warehouseId || create.isPending}
            >
              Pokreni popis
            </button>
          </form>
        </WriteLock>
      )}
      {/* A refused list read and a refused start carry the same licence text: show it once. */}
      {error && error !== (counts.isError ? licenceErrorText(counts.error, null) : null) && (
        <p role="alert" className="text-red-700 dark:text-red-300">
          {error}
        </p>
      )}
      {counts.isLoading ? (
        <p role="status" className="text-center text-gray-600 dark:text-gray-300">
          Učitavanje…
        </p>
      ) : counts.isError ? (
        <QueryErrorNotice error={counts.error}>
          <p role="alert" className="text-center text-red-700 dark:text-red-300">
            Nije moguće učitati popise zaliha.
          </p>
        </QueryErrorNotice>
      ) : (counts.data ?? []).length === 0 ? (
        <p className="text-center text-gray-600 dark:text-gray-300">Nema popisa zaliha.</p>
      ) : (
        <ul className="space-y-2">
          {(counts.data ?? []).map((c) => (
            <li
              key={c.id}
              className="flex items-center justify-between gap-2 rounded border px-3 py-2 dark:border-gray-700"
            >
              <span>
                {nameOf(c.warehouseId)} · {STATUS_LABEL[c.status]}
              </span>
              <button
                type="button"
                aria-label={`Otvori popis: ${nameOf(c.warehouseId)}`}
                className="rounded border px-3 py-1 min-h-11 dark:border-gray-600"
                onClick={() => setOpen(c)}
              >
                Otvori
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
