'use client';

import { FormEvent, useMemo, useState } from 'react';
import { useAuthStore } from '@/stores/auth-store';
import {
  useCreateInventoryProduct,
  useInventoryProducts,
  useUnitsOfMeasure,
  useUpdateInventoryProduct,
} from '@/hooks';
import { PERMISSIONS } from '@/lib/permissions';
import { usePermission } from '@/components/PermissionGate';
import type { InventoryProduct } from '@/types';

function formatMinor(minor: number) {
  return (minor / 100).toFixed(2);
}

export default function ItemsPage() {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  // POST /inventory/products -> inventory.item.create,
  // PUT /inventory/products/:id -> inventory.item.update.
  const canCreate = usePermission(PERMISSIONS.INVENTORY_ITEM_CREATE);
  const canUpdate = usePermission(PERMISSIONS.INVENTORY_ITEM_UPDATE);
  const [category, setCategory] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<InventoryProduct | null>(null);
  const [error, setError] = useState<string | null>(null);

  const productsQuery = useInventoryProducts(
    tenantId,
    { category: category || undefined, limit: 100 },
    { enabled: Boolean(tenantId) }
  );
  const unitsQuery = useUnitsOfMeasure(tenantId, { enabled: Boolean(tenantId) });
  const createProduct = useCreateInventoryProduct();
  const updateProduct = useUpdateInventoryProduct();

  const products = productsQuery.data?.data ?? [];
  const units = useMemo(() => unitsQuery.data ?? [], [unitsQuery.data]);
  const unitById = useMemo(() => Object.fromEntries(units.map((u) => [u.id, u])), [units]);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const form = new FormData(event.currentTarget);
    const name = String(form.get('name') ?? '').trim();
    const unitOfMeasureId = String(form.get('unitOfMeasureId') ?? '');
    if (!name || !unitOfMeasureId) {
      setError('Naziv i jedinica mjere su obavezni.');
      return;
    }

    const payload = {
      name,
      unitOfMeasureId,
      sku: String(form.get('sku') ?? '') || undefined,
      barcode: String(form.get('barcode') ?? '') || undefined,
      category: String(form.get('category') ?? '') || undefined,
      description: String(form.get('description') ?? '') || undefined,
      purchasePriceMinor: Math.round(Number(form.get('purchasePrice') || 0) * 100),
      defaultCostMinor: Math.round(Number(form.get('defaultCost') || 0) * 100),
      reorderLevel: form.get('reorderLevel') ? Number(form.get('reorderLevel')) : undefined,
      isPerishable: form.get('isPerishable') === 'on',
      isTracked: form.get('isTracked') !== 'off',
    };

    try {
      if (editing) {
        await updateProduct.mutateAsync({ id: editing.id, tenantId, data: payload });
      } else {
        await createProduct.mutateAsync({ tenantId, ...payload, isTracked: true });
      }
      setShowForm(false);
      setEditing(null);
      event.currentTarget.reset();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Spremanje nije uspjelo.');
    }
  }

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Zalihe artikala</h1>
        {canCreate && (
          <button
            type="button"
            onClick={() => {
              setEditing(null);
              setShowForm((open) => !open);
            }}
            className="rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500"
          >
            {showForm ? 'Zatvori' : 'Novi artikl'}
          </button>
        )}
      </div>

      <div className="mb-4">
        <input
          value={category}
          onChange={(e) => setCategory(e.target.value)}
          placeholder="Filtriraj po kategoriji"
          className="w-full max-w-sm rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-800 dark:text-white"
        />
      </div>

      {showForm && (canCreate || (editing && canUpdate)) && (
        <form
          onSubmit={onSubmit}
          className="mb-6 grid gap-3 rounded-lg bg-white p-6 shadow dark:bg-gray-800 md:grid-cols-2"
        >
          <input
            name="name"
            defaultValue={editing?.name}
            required
            placeholder="Naziv"
            className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
          />
          <select
            name="unitOfMeasureId"
            defaultValue={editing?.unitOfMeasureId}
            required
            className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
          >
            <option value="">Jedinica mjere</option>
            {units.map((unit) => (
              <option key={unit.id} value={unit.id}>
                {unit.name} ({unit.abbreviation})
              </option>
            ))}
          </select>
          <input
            name="sku"
            defaultValue={editing?.sku ?? ''}
            placeholder="SKU"
            className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
          />
          <input
            name="barcode"
            defaultValue={editing?.barcode ?? ''}
            placeholder="Barkod"
            className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
          />
          <input
            name="category"
            defaultValue={editing?.category ?? ''}
            placeholder="Kategorija"
            className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
          />
          <input
            name="reorderLevel"
            type="number"
            step="0.01"
            defaultValue={editing?.reorderLevel ?? ''}
            placeholder="Minimalna zaliha"
            className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
          />
          <input
            name="purchasePrice"
            type="number"
            step="0.01"
            defaultValue={editing ? formatMinor(editing.purchasePriceMinor) : ''}
            placeholder="Nabavna cijena"
            className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
          />
          <input
            name="defaultCost"
            type="number"
            step="0.01"
            defaultValue={editing ? formatMinor(editing.defaultCostMinor) : ''}
            placeholder="Zadani trošak"
            className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
          />
          <textarea
            name="description"
            defaultValue={editing?.description ?? ''}
            placeholder="Opis"
            className="rounded border px-3 py-2 md:col-span-2 dark:border-gray-600 dark:bg-gray-900"
          />
          <label className="flex items-center gap-2 text-sm">
            <input name="isPerishable" type="checkbox" defaultChecked={editing?.isPerishable} />
            Pokvarljivo
          </label>
          {error && <p className="text-sm text-red-600 md:col-span-2">{error}</p>}
          <div className="md:col-span-2">
            <button
              type="submit"
              className="rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white"
            >
              {editing ? 'Spremi izmjene' : 'Kreiraj artikl'}
            </button>
          </div>
        </form>
      )}

      <div className="overflow-x-auto rounded-lg bg-white shadow dark:bg-gray-800">
        {productsQuery.isLoading ? (
          <p className="p-6 text-center text-gray-500">Učitavanje…</p>
        ) : productsQuery.isError ? (
          <p className="p-6 text-center text-red-600">Nije moguće učitati artikle.</p>
        ) : products.length === 0 ? (
          <p className="p-6 text-center text-gray-500">Nema artikala. Dodajte prvi artikl.</p>
        ) : (
          <table className="min-w-full text-left text-sm">
            <thead className="border-b border-gray-200 text-gray-500 dark:border-gray-700">
              <tr>
                <th className="px-4 py-3">Naziv</th>
                <th className="px-4 py-3">SKU</th>
                <th className="px-4 py-3">Kategorija</th>
                <th className="px-4 py-3">JM</th>
                <th className="px-4 py-3">Nabavna</th>
                <th className="px-4 py-3">Min. zaliha</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody>
              {products.map((product) => (
                <tr key={product.id} className="border-b border-gray-100 dark:border-gray-700">
                  <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">
                    {product.name}
                  </td>
                  <td className="px-4 py-3">{product.sku ?? '—'}</td>
                  <td className="px-4 py-3">{product.category ?? '—'}</td>
                  <td className="px-4 py-3">
                    {unitById[product.unitOfMeasureId]?.abbreviation ??
                      product.unitOfMeasure?.abbreviation ??
                      '—'}
                  </td>
                  <td className="px-4 py-3">{formatMinor(product.purchasePriceMinor)}</td>
                  <td className="px-4 py-3">{product.reorderLevel ?? '—'}</td>
                  <td className="px-4 py-3">{product.isActive ? 'Aktivan' : 'Neaktivan'}</td>
                  <td className="px-4 py-3 text-right">
                    {canUpdate && (
                      <button
                        type="button"
                        className="text-primary-600 hover:underline"
                        onClick={() => {
                          setEditing(product);
                          setShowForm(true);
                        }}
                      >
                        Uredi
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
