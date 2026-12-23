'use client';

import { useMemo, useState } from 'react';
import { QueryErrorNotice } from '@/components/QueryErrorNotice';
import { useAuthStore } from '@/stores/auth-store';
import { useStockLevels, useInventoryMovements, useUnitsOfMeasure } from '@/hooks';
import { formatMinorAmount, formatQuantity } from '@/lib/money';
import { PageHeader } from '@/components/PageHeader';
import type { StockLevelItem, InventoryMovement } from '@/types';

const inputClass =
  'min-h-11 rounded border px-3 py-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:bg-gray-900 dark:text-white';

const stateClass = 'p-6 text-center text-gray-600 dark:text-gray-400';

type StockStatus = 'OK' | 'LOW_STOCK' | 'OUT_OF_STOCK' | 'NEGATIVE';

const STATUS_LABELS: Record<StockStatus, string> = {
  OK: 'U redu',
  LOW_STOCK: 'Nizak nivo',
  OUT_OF_STOCK: 'Nema na stanju',
  NEGATIVE: 'Negativno stanje',
};

const STATUS_BADGE_CLASS: Record<StockStatus, string> = {
  OK: 'bg-green-50 text-green-700 dark:bg-green-900/30 dark:text-green-300',
  LOW_STOCK: 'bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300',
  OUT_OF_STOCK: 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300',
  NEGATIVE: 'bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-300',
};

/**
 * Mirrors InventoryService.getReorderReport's `needsReorder` predicate
 * exactly: `onHand < reorderLevel AND reorderLevel > 0`. Computed client-side
 * here (on the unfiltered stock-levels list) so this dashboard and the
 * reorder report never disagree about which items are "low".
 */
function getStockStatus(onHand: number, reorderLevel: number | null): StockStatus {
  if (onHand < 0) return 'NEGATIVE';
  if (onHand === 0) return 'OUT_OF_STOCK';
  if (reorderLevel !== null && reorderLevel > 0 && onHand < reorderLevel) return 'LOW_STOCK';
  return 'OK';
}

function toNumber(value: string | number | null | undefined): number {
  if (value === null || value === undefined) return 0;
  return typeof value === 'number' ? value : Number(value);
}

const MOVEMENT_TYPE_LABELS: Record<string, string> = {
  adjustment: 'Korekcija',
  wastage: 'Otpis',
  transfer: 'Transfer',
  opening_balance: 'Početno stanje',
  sale: 'Prodaja',
  purchase: 'Nabavka',
};

export default function InventoryDashboardPage() {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const enabled = Boolean(tenantId);

  const [statusFilter, setStatusFilter] = useState<'' | StockStatus>('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [activeFilter, setActiveFilter] = useState<'active' | 'inactive' | 'all'>('active');
  const [search, setSearch] = useState('');
  const [detailItem, setDetailItem] = useState<StockLevelItem | null>(null);

  const stockLevelsQuery = useStockLevels(
    tenantId,
    { activeOnly: activeFilter === 'all' ? undefined : activeFilter === 'active' },
    { enabled }
  );
  const unitsQuery = useUnitsOfMeasure(tenantId, { enabled });
  const units = unitsQuery.data ?? [];

  const items = useMemo(() => stockLevelsQuery.data ?? [], [stockLevelsQuery.data]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const item of items) {
      if (item.category) set.add(item.category);
    }
    return Array.from(set).sort();
  }, [items]);

  const enriched = useMemo(
    () =>
      items.map((item) => {
        const onHand = toNumber(item.onHand);
        const reorderLevel = item.reorderLevel === null ? null : toNumber(item.reorderLevel);
        return { item, onHand, reorderLevel, status: getStockStatus(onHand, reorderLevel) };
      }),
    [items]
  );

  const summaryKnown = !stockLevelsQuery.isLoading && !stockLevelsQuery.isError;
  const summary = useMemo(() => {
    const active = enriched.filter((e) => e.item.isActive);
    return {
      totalActive: active.length,
      belowMinimum: active.filter((e) => e.status === 'LOW_STOCK').length,
      atZero: active.filter((e) => e.status === 'OUT_OF_STOCK').length,
      negative: active.filter((e) => e.status === 'NEGATIVE').length,
    };
  }, [enriched]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return enriched.filter(({ item, status }) => {
      if (statusFilter && status !== statusFilter) return false;
      if (categoryFilter && item.category !== categoryFilter) return false;
      if (
        q &&
        !item.name.toLowerCase().includes(q) &&
        !(item.sku ?? '').toLowerCase().includes(q) &&
        !(item.barcode ?? '').toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [enriched, statusFilter, categoryFilter, search]);

  return (
    <div>
      <PageHeader title="Lager" description="Pregled trenutnog stanja zaliha po artiklima." />

      <div className="mb-6 grid grid-cols-2 gap-4 md:grid-cols-4">
        <SummaryCard
          label="Aktivnih artikala"
          value={summaryKnown ? summary.totalActive : null}
          tone="default"
        />
        <SummaryCard
          label="Ispod minimuma"
          value={summaryKnown ? summary.belowMinimum : null}
          tone="amber"
        />
        <SummaryCard
          label="Nema na stanju"
          value={summaryKnown ? summary.atZero : null}
          tone="gray"
        />
        <SummaryCard
          label="Negativno stanje"
          value={summaryKnown ? summary.negative : null}
          tone="red"
        />
      </div>

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <input
          type="search"
          aria-label="Pretraga artikala"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Pretraga (naziv, šifra, barkod)"
          className={`${inputClass} w-64`}
        />
        <select
          aria-label="Status zalihe"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as '' | StockStatus)}
          className={inputClass}
        >
          <option value="">Svi statusi</option>
          {(Object.keys(STATUS_LABELS) as StockStatus[]).map((key) => (
            <option key={key} value={key}>
              {STATUS_LABELS[key]}
            </option>
          ))}
        </select>
        {categories.length > 0 && (
          <select
            aria-label="Kategorija"
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className={inputClass}
          >
            <option value="">Sve kategorije</option>
            {categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        )}
        <select
          aria-label="Aktivnost artikla"
          value={activeFilter}
          onChange={(e) => setActiveFilter(e.target.value as 'active' | 'inactive' | 'all')}
          className={inputClass}
        >
          <option value="active">Samo aktivni</option>
          <option value="inactive">Samo neaktivni</option>
          <option value="all">Svi</option>
        </select>
      </div>

      <div className="overflow-x-auto admin-card">
        {stockLevelsQuery.isLoading ? (
          <p role="status" className={stateClass}>
            Učitavanje…
          </p>
        ) : stockLevelsQuery.isError ? (
          <QueryErrorNotice error={stockLevelsQuery.error}>
            <p role="alert" className="p-6 text-center text-red-700 dark:text-red-400">
              Greška pri učitavanju stanja zaliha.
            </p>
          </QueryErrorNotice>
        ) : filtered.length === 0 ? (
          <p role="status" className={stateClass}>
            Nema artikala koji odgovaraju filterima.
          </p>
        ) : (
          <table className="min-w-full text-left text-sm">
            <caption className="sr-only">Stanje zaliha po artiklima</caption>
            <thead className="border-b border-gray-200 text-gray-600 dark:border-gray-700 dark:text-gray-400">
              <tr>
                <th scope="col" className="px-4 py-3">
                  Artikal
                </th>
                <th scope="col" className="px-4 py-3">
                  Šifra
                </th>
                <th scope="col" className="px-4 py-3">
                  Kategorija
                </th>
                <th scope="col" className="px-4 py-3">
                  JM
                </th>
                <th scope="col" className="px-4 py-3">
                  Na stanju
                </th>
                <th scope="col" className="px-4 py-3">
                  Minimum
                </th>
                <th scope="col" className="px-4 py-3">
                  Prosečna cena
                </th>
                <th scope="col" className="px-4 py-3">
                  Status
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(({ item, onHand, reorderLevel, status }) => (
                <tr
                  key={item.inventoryProductId}
                  className="cursor-pointer border-b border-gray-100 hover:bg-gray-50 dark:border-gray-700 dark:hover:bg-gray-800/60"
                  onClick={() => setDetailItem(item)}
                >
                  <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">
                    <button
                      type="button"
                      aria-haspopup="dialog"
                      onClick={(e) => {
                        e.stopPropagation();
                        setDetailItem(item);
                      }}
                      className="inline-flex min-h-11 items-center rounded text-left hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600"
                    >
                      {item.name}
                    </button>
                  </td>
                  <td className="px-4 py-3">{item.sku ?? '—'}</td>
                  <td className="px-4 py-3">{item.category ?? '—'}</td>
                  <td className="px-4 py-3">
                    {units.find((u) => u.id === item.unitOfMeasureId)?.abbreviation ?? '—'}
                  </td>
                  <td className="px-4 py-3">{formatQuantity(onHand)}</td>
                  <td className="px-4 py-3">{formatQuantity(reorderLevel)}</td>
                  <td className="px-4 py-3">
                    {item.averageCostMinor !== null
                      ? formatMinorAmount(toNumber(item.averageCostMinor))
                      : '—'}
                  </td>
                  <td className="px-4 py-3">
                    <span
                      className={`rounded px-2 py-0.5 text-xs font-medium ${STATUS_BADGE_CLASS[status]}`}
                    >
                      {STATUS_LABELS[status]}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {detailItem && (
        <StockItemDetailModal
          tenantId={tenantId}
          item={detailItem}
          unitAbbreviation={
            units.find((u) => u.id === detailItem.unitOfMeasureId)?.abbreviation ?? '—'
          }
          onClose={() => setDetailItem(null)}
        />
      )}
    </div>
  );
}

function SummaryCard({
  label,
  value,
  tone,
}: {
  label: string;
  value: number | null;
  tone: 'default' | 'amber' | 'gray' | 'red';
}) {
  const toneClass =
    tone === 'amber'
      ? 'text-amber-600 dark:text-amber-400'
      : tone === 'gray'
        ? 'text-gray-600 dark:text-gray-400'
        : tone === 'red'
          ? 'text-red-600 dark:text-red-400'
          : 'text-gray-900 dark:text-white';
  return (
    <div className="admin-card p-4">
      <p className="text-xs text-gray-500 dark:text-gray-400">{label}</p>
      <p className={`mt-1 text-2xl font-bold ${toneClass}`}>{value ?? '—'}</p>
    </div>
  );
}

function StockItemDetailModal({
  tenantId,
  item,
  unitAbbreviation,
  onClose,
}: {
  tenantId: string;
  item: StockLevelItem;
  unitAbbreviation: string;
  onClose: () => void;
}) {
  const onHand = toNumber(item.onHand);
  const reorderLevel = item.reorderLevel === null ? null : toNumber(item.reorderLevel);
  const status = getStockStatus(onHand, reorderLevel);

  const movementsQuery = useInventoryMovements(
    tenantId,
    { inventoryProductId: item.inventoryProductId },
    { enabled: Boolean(tenantId) }
  );
  const movements = movementsQuery.data ?? [];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="stock-detail-title"
        className="max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-lg bg-white p-6 shadow-xl dark:bg-gray-800"
      >
        <div className="mb-4 flex items-start justify-between gap-4">
          <div>
            <h2
              id="stock-detail-title"
              className="text-lg font-semibold text-gray-900 dark:text-white"
            >
              {item.name}
            </h2>
            <p className="text-sm text-gray-500 dark:text-gray-400">
              {item.sku ? `Šifra: ${item.sku}` : ''} {item.category ? `· ${item.category}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-h-11 rounded border px-3 py-1.5 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:text-gray-200"
          >
            Zatvori
          </button>
        </div>

        <div className="mb-6 grid grid-cols-2 gap-4 md:grid-cols-4">
          <div className="admin-card p-3">
            <p className="text-xs text-gray-500 dark:text-gray-400">Na stanju</p>
            <p className="text-xl font-bold text-gray-900 dark:text-white">
              {formatQuantity(onHand)} {unitAbbreviation}
            </p>
          </div>
          <div className="admin-card p-3">
            <p className="text-xs text-gray-500 dark:text-gray-400">Minimum</p>
            <p className="text-xl font-bold text-gray-900 dark:text-white">
              {formatQuantity(reorderLevel)}
            </p>
          </div>
          <div className="admin-card p-3">
            <p className="text-xs text-gray-500 dark:text-gray-400">Jedinica mere</p>
            <p className="text-xl font-bold text-gray-900 dark:text-white">{unitAbbreviation}</p>
          </div>
          <div className="admin-card p-3">
            <p className="text-xs text-gray-500 dark:text-gray-400">Status</p>
            <span
              className={`mt-1 inline-block rounded px-2 py-0.5 text-xs font-medium ${STATUS_BADGE_CLASS[status]}`}
            >
              {STATUS_LABELS[status]}
            </span>
          </div>
        </div>

        <h3 className="mb-2 font-semibold text-gray-900 dark:text-white">Istorija prometa</h3>
        <div className="max-h-80 overflow-auto admin-card p-3">
          {movementsQuery.isLoading ? (
            <p role="status" className="py-4 text-center text-gray-600 dark:text-gray-400">
              Učitavanje…
            </p>
          ) : movementsQuery.isError ? (
            <QueryErrorNotice error={movementsQuery.error}>
              <p role="alert" className="py-4 text-center text-red-700 dark:text-red-400">
                Greška pri učitavanju prometa.
              </p>
            </QueryErrorNotice>
          ) : movements.length === 0 ? (
            <p role="status" className="py-4 text-center text-gray-600 dark:text-gray-400">
              Nema zabeleženog prometa za ovaj artikal.
            </p>
          ) : (
            <table className="min-w-full text-left text-sm">
              <caption className="sr-only">Istorija prometa za {item.name}</caption>
              <thead>
                <tr className="border-b text-gray-600 dark:text-gray-400">
                  <th scope="col" className="py-2">
                    Datum
                  </th>
                  <th scope="col">Tip</th>
                  <th scope="col">Promena</th>
                  <th scope="col">Referenca</th>
                  <th scope="col">Napomena</th>
                </tr>
              </thead>
              <tbody>
                {movements.map((movement: InventoryMovement) => (
                  <tr key={movement.id} className="border-b border-gray-100 dark:border-gray-700">
                    <td className="py-2">
                      {new Date(movement.occurredAt).toLocaleString('sr-Latn-RS')}
                    </td>
                    <td>{MOVEMENT_TYPE_LABELS[movement.type] ?? movement.type}</td>
                    <td>{formatQuantity(movement.quantity)}</td>
                    <td>{movement.referenceType ?? movement.batchRef ?? '—'}</td>
                    <td>{movement.note ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
