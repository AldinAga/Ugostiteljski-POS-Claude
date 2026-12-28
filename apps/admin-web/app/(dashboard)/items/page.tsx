'use client';

import { FormEvent, useMemo, useState } from 'react';
import { QueryErrorNotice } from '@/components/QueryErrorNotice';
import { useAuthStore } from '@/stores/auth-store';
import {
  useCreateInventoryProduct,
  useInventoryProducts,
  useUnitsOfMeasure,
  useUpdateInventoryProduct,
} from '@/hooks';
import { PERMISSIONS } from '@/lib/permissions';
import { usePermission } from '@/components/PermissionGate';
import { formatMinorAmount, formatMinorInput, formatQuantity } from '@/lib/money';
import { PageHeader } from '@/components/PageHeader';
import { WriteLock, WriteLockNotice } from '@/components/licence/WriteLock';
import type { InventoryProduct } from '@/types';

// Polja su type=number, pa traže tačku kao decimalni znak.
const fieldClass =
  'min-h-11 rounded border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 dark:border-gray-600 dark:bg-gray-900 dark:text-white';

function formatMinor(minor: number) {
  return formatMinorInput(minor).replace(',', '.');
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
    // React nulls event.currentTarget once the handler yields, so keep the form for the reset after the await.
    const formEl = event.currentTarget;
    setError(null);
    const form = new FormData(event.currentTarget);
    const name = String(form.get('name') ?? '').trim();
    const unitOfMeasureId = String(form.get('unitOfMeasureId') ?? '');
    if (!name || !unitOfMeasureId) {
      setError('Naziv i jedinica mere su obavezni.');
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
      formEl.reset();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Čuvanje nije uspelo.');
    }
  }

  return (
    <div>
      <PageHeader
        title="Artikli"
        description="Katalog artikala i njihove osnovne podatke."
        actions={
          canCreate && (
            <WriteLock active={!showForm}>
              <button
                type="button"
                onClick={() => {
                  setEditing(null);
                  setShowForm((open) => !open);
                }}
                className="btn-primary"
              >
                {showForm ? 'Zatvori' : 'Novi artikal'}
              </button>
            </WriteLock>
          )
        }
      />

      <WriteLockNotice />

      <div className="mb-4">
        <input
          value={category}
          onChange={(e) => setCategory(e.target.value)}
          placeholder="Filtriraj po kategoriji"
          aria-label="Filtriraj po kategoriji"
          className="min-h-11 w-full max-w-sm rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 dark:border-gray-600 dark:bg-gray-800 dark:text-white"
        />
      </div>

      {showForm && (canCreate || (editing && canUpdate)) && (
        <WriteLock>
          <form onSubmit={onSubmit} className="mb-6 grid gap-3 admin-card p-6 md:grid-cols-2">
            <input
              name="name"
              defaultValue={editing?.name}
              required
              placeholder="Naziv"
              aria-label="Naziv"
              className={fieldClass}
            />
            <select
              name="unitOfMeasureId"
              aria-label="Jedinica mere"
              defaultValue={editing?.unitOfMeasureId}
              required
              className={fieldClass}
            >
              <option value="">Jedinica mere</option>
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
              aria-label="SKU"
              className={fieldClass}
            />
            <input
              name="barcode"
              defaultValue={editing?.barcode ?? ''}
              placeholder="Barkod"
              aria-label="Barkod"
              className={fieldClass}
            />
            <input
              name="category"
              defaultValue={editing?.category ?? ''}
              placeholder="Kategorija"
              aria-label="Kategorija"
              className={fieldClass}
            />
            <input
              name="reorderLevel"
              type="number"
              step="0.01"
              defaultValue={editing?.reorderLevel ?? ''}
              placeholder="Minimalna zaliha"
              aria-label="Minimalna zaliha"
              className={fieldClass}
            />
            <input
              name="purchasePrice"
              type="number"
              step="0.01"
              defaultValue={editing ? formatMinor(editing.purchasePriceMinor) : ''}
              placeholder="Nabavna cena"
              aria-label="Nabavna cena"
              className={fieldClass}
            />
            <input
              name="defaultCost"
              type="number"
              step="0.01"
              defaultValue={editing ? formatMinor(editing.defaultCostMinor) : ''}
              placeholder="Podrazumevani trošak"
              aria-label="Podrazumevani trošak"
              className={fieldClass}
            />
            <textarea
              name="description"
              defaultValue={editing?.description ?? ''}
              placeholder="Opis"
              aria-label="Opis"
              className={`${fieldClass} md:col-span-2`}
            />
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <input name="isPerishable" type="checkbox" defaultChecked={editing?.isPerishable} />
              Pokvarljivo
            </label>
            {error && (
              <p role="alert" className="text-sm text-red-600 dark:text-red-400 md:col-span-2">
                {error}
              </p>
            )}
            <div className="md:col-span-2">
              <button type="submit" className="btn-primary">
                {editing ? 'Sačuvaj izmene' : 'Kreiraj artikal'}
              </button>
            </div>
          </form>
        </WriteLock>
      )}

      <div className="overflow-x-auto admin-card">
        {productsQuery.isLoading ? (
          <p role="status" className="p-6 text-center text-gray-500 dark:text-gray-400">
            Učitavanje…
          </p>
        ) : productsQuery.isError ? (
          <QueryErrorNotice error={productsQuery.error}>
            <p role="alert" className="p-6 text-center text-red-600 dark:text-red-400">
              Nije moguće učitati artikle.
            </p>
          </QueryErrorNotice>
        ) : products.length === 0 ? (
          <p className="p-6 text-center text-gray-500 dark:text-gray-400">
            Nema artikala. Dodajte prvi artikal.
          </p>
        ) : (
          <table className="min-w-full text-left text-sm">
            <caption className="sr-only">Popis artikala</caption>
            <thead className="border-b border-gray-200 text-gray-500 dark:border-gray-700">
              <tr>
                <th scope="col" className="px-4 py-3">
                  Naziv
                </th>
                <th scope="col" className="px-4 py-3">
                  SKU
                </th>
                <th scope="col" className="px-4 py-3">
                  Kategorija
                </th>
                <th scope="col" className="px-4 py-3">
                  JM
                </th>
                <th scope="col" className="px-4 py-3">
                  Nabavna
                </th>
                <th scope="col" className="px-4 py-3">
                  Min. zaliha
                </th>
                <th scope="col" className="px-4 py-3">
                  Status
                </th>
                <th scope="col" className="px-4 py-3">
                  <span className="sr-only">Radnje</span>
                </th>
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
                  <td className="px-4 py-3">{formatMinorAmount(product.purchasePriceMinor)}</td>
                  <td className="px-4 py-3">{formatQuantity(product.reorderLevel)}</td>
                  <td className="px-4 py-3">{product.isActive ? 'Aktivan' : 'Neaktivan'}</td>
                  <td className="px-4 py-3 text-right">
                    {canUpdate && (
                      <WriteLock>
                        <button
                          type="button"
                          className="min-h-11 px-2 text-primary-600 hover:underline dark:text-primary-300"
                          aria-label={`Uredi ${product.name}`}
                          onClick={() => {
                            setEditing(product);
                            setShowForm(true);
                          }}
                        >
                          Uredi
                        </button>
                      </WriteLock>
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
