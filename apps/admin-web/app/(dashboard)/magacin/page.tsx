'use client';

import { WriteLock, WriteLockNotice } from '@/components/licence/WriteLock';
import { FormEvent, useMemo, useState } from 'react';
import { QueryErrorNotice } from '@/components/QueryErrorNotice';
import { useAuthStore } from '@/stores/auth-store';
import {
  useWarehouses,
  useCreateWarehouse,
  useUpdateWarehouse,
  useSuppliers,
  useCreateSupplier,
  useUpdateSupplier,
  useInventoryProducts,
  useCreateInventoryProduct,
  useUpdateInventoryProduct,
  useSetOpeningBalance,
  useUnitsOfMeasure,
  useRecordAdjustment,
  useRecordWastage,
  useRecordTransfer,
  useInventoryMovements,
  useLocations,
} from '@/hooks';
import type { InventoryProduct, Supplier, Warehouse } from '@/types';
import { PERMISSIONS } from '@/lib/permissions';
import { formatMinorAmount, formatQuantity } from '@/lib/money';
import { PageHeader } from '@/components/PageHeader';
import { useAnyPermission, usePermission } from '@/components/PermissionGate';

const WAREHOUSE_TYPES: Record<string, string> = {
  storage: 'Skladište',
  kitchen: 'Kuhinja',
  bar: 'Šank',
  kiosk: 'Kiosk',
  transfer: 'Transfer',
  other: 'Ostalo',
};

const inputClass =
  'min-h-11 rounded border px-3 py-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:bg-gray-900 dark:text-white';
const primaryButtonClass = 'btn-primary min-h-11';
const stateClass = 'text-center text-gray-600 dark:text-gray-400';
const actionClass =
  'inline-flex min-h-11 items-center rounded px-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600';

// aria-invalid + a link to the shared error message for a field that failed validation.
function fieldProps(invalid: string[], key: string) {
  return invalid.includes(key)
    ? { 'aria-invalid': true as const, 'aria-describedby': 'magacin-error' }
    : {};
}

function FormError({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p id="magacin-error" role="alert" className="mb-4 text-sm text-red-700 dark:text-red-400">
      {message}
    </p>
  );
}

export default function MagacinPage() {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const [tab, setTab] = useState<'warehouses' | 'suppliers' | 'products' | 'movements'>(
    'warehouses'
  );
  const enabled = Boolean(tenantId);

  // Shared across tabs (warehouse/product pickers appear in Products and Movements too).
  const warehousesQuery = useWarehouses(tenantId, { enabled });
  const warehouses = warehousesQuery.data ?? [];
  const productsQuery = useInventoryProducts(tenantId, { limit: 500 }, { enabled });
  const products = useMemo(() => productsQuery.data?.data ?? [], [productsQuery.data]);

  return (
    <div>
      <PageHeader
        title="Magacin"
        description="Skladišta, dobavljači, sirovine i korekcije zaliha."
      />

      <div className="mb-6 flex flex-wrap gap-2">
        {(
          [
            ['warehouses', 'Skladišta'],
            ['suppliers', 'Dobavljači'],
            ['products', 'Artikli'],
            ['movements', 'Promet zaliha'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            aria-pressed={tab === key}
            className={`min-h-11 rounded-lg px-3 py-2 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 ${tab === key ? 'bg-primary-500 text-on-primary' : 'bg-white text-gray-700 shadow dark:bg-gray-800 dark:text-gray-200'}`}
          >
            {label}
          </button>
        ))}
      </div>

      <WriteLockNotice />

      {tab === 'warehouses' && <WarehousesTab tenantId={tenantId} />}
      {tab === 'suppliers' && <SuppliersTab tenantId={tenantId} />}
      {tab === 'products' && (
        <ProductsTab
          tenantId={tenantId}
          warehouses={warehouses}
          products={products}
          productsLoading={productsQuery.isLoading}
          productsError={productsQuery.isError ? (productsQuery.error ?? new Error()) : null}
        />
      )}
      {tab === 'movements' && (
        <MovementsTab tenantId={tenantId} warehouses={warehouses} products={products} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Skladišta
// ---------------------------------------------------------------------------

function WarehousesTab({ tenantId }: { tenantId: string }) {
  const canManage = usePermission(PERMISSIONS.INVENTORY_SETTINGS_MANAGE);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<Warehouse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [invalid, setInvalid] = useState<string[]>([]);

  const enabled = Boolean(tenantId);
  const warehousesQuery = useWarehouses(tenantId, { enabled });
  const locationsQuery = useLocations(tenantId, { activeOnly: true }, { enabled });
  const createWarehouse = useCreateWarehouse();
  const updateWarehouse = useUpdateWarehouse();

  const warehouses = warehousesQuery.data ?? [];
  const locations = locationsQuery.data ?? [];

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // React nulls event.currentTarget once the handler yields, so keep the form for the reset after the await.
    const formEl = event.currentTarget;
    setError(null);
    setInvalid([]);
    const form = new FormData(event.currentTarget);
    const name = String(form.get('name') ?? '').trim();
    const code = String(form.get('code') ?? '').trim();
    const type = String(form.get('type') ?? '') || undefined;
    const locationId = String(form.get('locationId') ?? '') || undefined;

    if (!editing && (!name || !code)) {
      setInvalid(['name', 'code'].filter((f) => !String(form.get(f) ?? '').trim()));
      setError('Naziv i šifra su obavezni.');
      return;
    }

    try {
      if (editing) {
        await updateWarehouse.mutateAsync({
          id: editing.id,
          tenantId,
          data: { name: name || undefined, type: type as Warehouse['type'] | undefined },
        });
      } else {
        await createWarehouse.mutateAsync({
          tenantId,
          name,
          code,
          type: type as Warehouse['type'] | undefined,
          locationId,
        });
      }
      setShowForm(false);
      setEditing(null);
      formEl.reset();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Čuvanje skladišta nije uspelo.');
    }
  }

  async function toggleActive(warehouse: Warehouse) {
    try {
      await updateWarehouse.mutateAsync({
        id: warehouse.id,
        tenantId,
        data: { isActive: !warehouse.isActive },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Izmena statusa nije uspela.');
    }
  }

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-gray-500 dark:text-gray-400">
          Skladišta su preduslov za sve ostalo u ovoj sekciji — nabavku, popise i promet zaliha.
        </p>
        {canManage && (
          <WriteLock active={!showForm}>
            <button
              type="button"
              onClick={() => {
                setEditing(null);
                setShowForm((open) => !open);
              }}
              className={primaryButtonClass}
            >
              {showForm ? 'Zatvori' : 'Novo skladište'}
            </button>
          </WriteLock>
        )}
      </div>

      <FormError message={error} />

      {canManage && showForm && (
        <WriteLock>
          <form onSubmit={onSubmit} className="mb-6 grid gap-3 admin-card p-6 md:grid-cols-2">
            <input
              name="name"
              {...fieldProps(invalid, 'name')}
              defaultValue={editing?.name ?? ''}
              required
              aria-label="Naziv"
              placeholder="Naziv (npr. Centralno skladište)"
              className={inputClass}
            />
            <input
              name="code"
              {...fieldProps(invalid, 'code')}
              defaultValue={editing?.code ?? ''}
              required
              disabled={!!editing}
              aria-label="Šifra"
              placeholder="Šifra (npr. SKL)"
              className={`${inputClass} disabled:opacity-60`}
            />
            <select
              name="type"
              aria-label="Tip skladišta"
              defaultValue={editing?.type ?? 'storage'}
              className={inputClass}
            >
              {Object.entries(WAREHOUSE_TYPES).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <select
              name="locationId"
              aria-label="Lokacija"
              defaultValue={editing?.locationId ?? ''}
              disabled={!!editing}
              className={`${inputClass} disabled:opacity-60`}
            >
              <option value="">Bez lokacije</option>
              {locations.map((location) => (
                <option key={location.id} value={location.id}>
                  {location.name}
                </option>
              ))}
            </select>
            <div className="md:col-span-2">
              <button type="submit" className={primaryButtonClass}>
                {editing ? 'Sačuvaj izmene' : 'Kreiraj skladište'}
              </button>
            </div>
          </form>
        </WriteLock>
      )}

      <div className="overflow-x-auto admin-card">
        {warehousesQuery.isLoading ? (
          <p role="status" className={`p-6 ${stateClass}`}>
            Učitavanje…
          </p>
        ) : warehousesQuery.isError ? (
          <QueryErrorNotice error={warehousesQuery.error}>
            <p role="alert" className="p-6 text-center text-red-700 dark:text-red-400">
              Nije moguće učitati skladišta.
            </p>
          </QueryErrorNotice>
        ) : warehouses.length === 0 ? (
          <p role="status" className={`p-6 ${stateClass}`}>
            Nema skladišta. Kreirajte prvo.
          </p>
        ) : (
          <table className="min-w-full text-left text-sm">
            <caption className="sr-only">Skladišta</caption>
            <thead className="border-b border-gray-200 text-gray-600 dark:border-gray-700 dark:text-gray-400">
              <tr>
                <th scope="col" className="px-4 py-3">
                  Naziv
                </th>
                <th scope="col" className="px-4 py-3">
                  Šifra
                </th>
                <th scope="col" className="px-4 py-3">
                  Tip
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
              {warehouses.map((warehouse) => (
                <tr key={warehouse.id} className="border-b border-gray-100 dark:border-gray-700">
                  <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">
                    {warehouse.name}
                  </td>
                  <td className="px-4 py-3">{warehouse.code}</td>
                  <td className="px-4 py-3">{WAREHOUSE_TYPES[warehouse.type] ?? warehouse.type}</td>
                  <td className="px-4 py-3">
                    <span
                      className={
                        warehouse.isActive
                          ? 'text-green-700 dark:text-green-400'
                          : 'text-gray-600 dark:text-gray-400'
                      }
                    >
                      {warehouse.isActive ? 'Aktivno' : 'Neaktivno'}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right">
                    {canManage && (
                      <WriteLock>
                        <button
                          type="button"
                          aria-label={`Uredi ${warehouse.name}`}
                          className={`${actionClass} text-primary-700 dark:text-primary-400`}
                          onClick={() => {
                            setEditing(warehouse);
                            setShowForm(true);
                          }}
                        >
                          Uredi
                        </button>
                        <button
                          type="button"
                          aria-label={`${warehouse.isActive ? 'Deaktiviraj' : 'Aktiviraj'} ${warehouse.name}`}
                          className={`${actionClass} ml-3 text-red-700 dark:text-red-400`}
                          onClick={() => toggleActive(warehouse)}
                        >
                          {warehouse.isActive ? 'Deaktiviraj' : 'Aktiviraj'}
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

// ---------------------------------------------------------------------------
// Dobavljači
// ---------------------------------------------------------------------------

function SuppliersTab({ tenantId }: { tenantId: string }) {
  const canManage = useAnyPermission([
    PERMISSIONS.PROCUREMENT_SUPPLIER_CREATE,
    PERMISSIONS.PROCUREMENT_SUPPLIER_UPDATE,
  ]);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<Supplier | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [invalid, setInvalid] = useState<string[]>([]);

  const enabled = Boolean(tenantId);
  const suppliersQuery = useSuppliers(tenantId, { enabled });
  const createSupplier = useCreateSupplier();
  const updateSupplier = useUpdateSupplier();

  const suppliers = suppliersQuery.data ?? [];

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // React nulls event.currentTarget once the handler yields, so keep the form for the reset after the await.
    const formEl = event.currentTarget;
    setError(null);
    setInvalid([]);
    const form = new FormData(event.currentTarget);
    const name = String(form.get('name') ?? '').trim();
    const code = String(form.get('code') ?? '').trim();
    const contactName = String(form.get('contactName') ?? '') || undefined;
    const contactEmail = String(form.get('contactEmail') ?? '') || undefined;
    const contactPhone = String(form.get('contactPhone') ?? '') || undefined;
    const taxId = String(form.get('taxId') ?? '') || undefined;
    const paymentTerms = String(form.get('paymentTerms') ?? '') || undefined;
    const leadTimeDaysRaw = String(form.get('leadTimeDays') ?? '');
    const leadTimeDays = leadTimeDaysRaw ? Number(leadTimeDaysRaw) : undefined;
    const isPreferred = form.get('isPreferred') === 'on';

    if (!editing && (!name || !code)) {
      setInvalid(['name', 'code'].filter((f) => !String(form.get(f) ?? '').trim()));
      setError('Naziv i šifra su obavezni.');
      return;
    }

    try {
      if (editing) {
        await updateSupplier.mutateAsync({
          id: editing.id,
          tenantId,
          data: {
            name: name || undefined,
            contactName,
            contactEmail,
            contactPhone,
            taxId,
            paymentTerms,
            leadTimeDays,
            isPreferred,
          },
        });
      } else {
        await createSupplier.mutateAsync({
          tenantId,
          name,
          code,
          contactName,
          contactEmail,
          contactPhone,
          taxId,
          paymentTerms,
          leadTimeDays,
          isPreferred,
        });
      }
      setShowForm(false);
      setEditing(null);
      formEl.reset();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Čuvanje dobavljača nije uspelo.');
    }
  }

  async function toggleActive(supplier: Supplier) {
    try {
      await updateSupplier.mutateAsync({
        id: supplier.id,
        tenantId,
        data: { isActive: !supplier.isActive },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Izmena statusa nije uspela.');
    }
  }

  return (
    <div>
      <div className="mb-4 flex justify-end">
        {canManage && (
          <WriteLock active={!showForm}>
            <button
              type="button"
              onClick={() => {
                setEditing(null);
                setShowForm((open) => !open);
              }}
              className={primaryButtonClass}
            >
              {showForm ? 'Zatvori' : 'Novi dobavljač'}
            </button>
          </WriteLock>
        )}
      </div>

      <FormError message={error} />

      {canManage && showForm && (
        <WriteLock>
          <form onSubmit={onSubmit} className="mb-6 grid gap-3 admin-card p-6 md:grid-cols-3">
            <input
              name="name"
              {...fieldProps(invalid, 'name')}
              defaultValue={editing?.name ?? ''}
              required
              aria-label="Naziv dobavljača"
              placeholder="Naziv dobavljača"
              className={inputClass}
            />
            <input
              name="code"
              {...fieldProps(invalid, 'code')}
              defaultValue={editing?.code ?? ''}
              required
              disabled={!!editing}
              aria-label="Šifra"
              placeholder="Šifra"
              className={`${inputClass} disabled:opacity-60`}
            />
            <input
              name="taxId"
              defaultValue={editing?.taxId ?? ''}
              aria-label="PIB"
              placeholder="PIB"
              className={inputClass}
            />
            <input
              name="contactName"
              defaultValue={editing?.contactName ?? ''}
              aria-label="Kontakt osoba"
              placeholder="Kontakt osoba"
              className={inputClass}
            />
            <input
              name="contactEmail"
              type="email"
              defaultValue={editing?.contactEmail ?? ''}
              aria-label="Email"
              placeholder="Email"
              className={inputClass}
            />
            <input
              name="contactPhone"
              defaultValue={editing?.contactPhone ?? ''}
              aria-label="Telefon"
              placeholder="Telefon"
              className={inputClass}
            />
            <input
              name="paymentTerms"
              defaultValue={editing?.paymentTerms ?? ''}
              aria-label="Uslovi plaćanja"
              placeholder="Uslovi plaćanja (npr. 30 dana)"
              className={inputClass}
            />
            <input
              name="leadTimeDays"
              type="number"
              min="0"
              defaultValue={editing?.leadTimeDays ?? ''}
              aria-label="Rok isporuke"
              placeholder="Rok isporuke (dani)"
              className={inputClass}
            />
            <label className="flex min-h-11 items-center gap-2 text-sm text-gray-700 dark:text-gray-200">
              <input
                type="checkbox"
                name="isPreferred"
                defaultChecked={editing?.isPreferred ?? false}
              />
              Preferirani dobavljač
            </label>
            <div className="md:col-span-3">
              <button type="submit" className={primaryButtonClass}>
                {editing ? 'Sačuvaj izmene' : 'Kreiraj dobavljača'}
              </button>
            </div>
          </form>
        </WriteLock>
      )}

      <div className="overflow-x-auto admin-card">
        {suppliersQuery.isLoading ? (
          <p role="status" className={`p-6 ${stateClass}`}>
            Učitavanje…
          </p>
        ) : suppliersQuery.isError ? (
          <QueryErrorNotice error={suppliersQuery.error}>
            <p role="alert" className="p-6 text-center text-red-700 dark:text-red-400">
              Nije moguće učitati dobavljače.
            </p>
          </QueryErrorNotice>
        ) : suppliers.length === 0 ? (
          <p role="status" className={`p-6 ${stateClass}`}>
            Nema dobavljača. Kreirajte prvog.
          </p>
        ) : (
          <table className="min-w-full text-left text-sm">
            <caption className="sr-only">Dobavljači</caption>
            <thead className="border-b border-gray-200 text-gray-600 dark:border-gray-700 dark:text-gray-400">
              <tr>
                <th scope="col" className="px-4 py-3">
                  Naziv
                </th>
                <th scope="col" className="px-4 py-3">
                  Šifra
                </th>
                <th scope="col" className="px-4 py-3">
                  Kontakt
                </th>
                <th scope="col" className="px-4 py-3">
                  Rok isporuke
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
              {suppliers.map((supplier) => (
                <tr key={supplier.id} className="border-b border-gray-100 dark:border-gray-700">
                  <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">
                    {supplier.name}
                    {supplier.isPreferred && (
                      <span className="ml-2 rounded bg-primary-50 px-1.5 py-0.5 text-xs text-primary-700 dark:bg-primary-900/30 dark:text-primary-300">
                        preferiran
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3">{supplier.code}</td>
                  <td className="px-4 py-3">
                    {supplier.contactName || supplier.contactPhone || supplier.contactEmail || '—'}
                  </td>
                  <td className="px-4 py-3">
                    {supplier.leadTimeDays != null ? `${supplier.leadTimeDays} d` : '—'}
                  </td>
                  <td className="px-4 py-3">
                    <span
                      className={
                        supplier.isActive
                          ? 'text-green-700 dark:text-green-400'
                          : 'text-gray-600 dark:text-gray-400'
                      }
                    >
                      {supplier.isActive ? 'Aktivan' : 'Neaktivan'}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right">
                    {canManage && (
                      <WriteLock>
                        <button
                          type="button"
                          aria-label={`Uredi ${supplier.name}`}
                          className={`${actionClass} text-primary-700 dark:text-primary-400`}
                          onClick={() => {
                            setEditing(supplier);
                            setShowForm(true);
                          }}
                        >
                          Uredi
                        </button>
                        <button
                          type="button"
                          aria-label={`${supplier.isActive ? 'Deaktiviraj' : 'Aktiviraj'} ${supplier.name}`}
                          className={`${actionClass} ml-3 text-red-700 dark:text-red-400`}
                          onClick={() => toggleActive(supplier)}
                        >
                          {supplier.isActive ? 'Deaktiviraj' : 'Aktiviraj'}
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

// ---------------------------------------------------------------------------
// Artikli
// ---------------------------------------------------------------------------

function ProductsTab({
  tenantId,
  warehouses,
  products,
  productsLoading,
  productsError,
}: {
  tenantId: string;
  warehouses: Warehouse[];
  products: InventoryProduct[];
  productsLoading: boolean;
  productsError: Error | null;
}) {
  const canCreate = usePermission(PERMISSIONS.INVENTORY_ITEM_CREATE);
  const canUpdate = usePermission(PERMISSIONS.INVENTORY_ITEM_UPDATE);
  const canSetOpeningBalance = usePermission(PERMISSIONS.INVENTORY_OPENING_BALANCE_CREATE);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<InventoryProduct | null>(null);
  const [balanceFor, setBalanceFor] = useState<InventoryProduct | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [invalid, setInvalid] = useState<string[]>([]);

  const enabled = Boolean(tenantId);
  const unitsQuery = useUnitsOfMeasure(tenantId, { enabled });
  const units = unitsQuery.data ?? [];
  const createProduct = useCreateInventoryProduct();
  const updateProduct = useUpdateInventoryProduct();
  const setOpeningBalance = useSetOpeningBalance();

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // React nulls event.currentTarget once the handler yields, so keep the form for the reset after the await.
    const formEl = event.currentTarget;
    setError(null);
    setInvalid([]);
    const form = new FormData(event.currentTarget);
    const name = String(form.get('name') ?? '').trim();
    const unitOfMeasureId = String(form.get('unitOfMeasureId') ?? '');
    const sku = String(form.get('sku') ?? '') || undefined;
    const barcode = String(form.get('barcode') ?? '') || undefined;
    const category = String(form.get('category') ?? '') || undefined;
    const purchasePriceMinor = Math.round(Number(form.get('purchasePriceMinor') ?? 0));
    const defaultCostMinor = Math.round(Number(form.get('defaultCostMinor') ?? 0));
    const reorderLevelRaw = String(form.get('reorderLevel') ?? '');
    const reorderLevel = reorderLevelRaw ? Number(reorderLevelRaw) : undefined;
    const reorderQuantityRaw = String(form.get('reorderQuantity') ?? '');
    const reorderQuantity = reorderQuantityRaw ? Number(reorderQuantityRaw) : undefined;
    const isPerishable = form.get('isPerishable') === 'on';
    const isTracked = form.get('isTracked') !== 'off';

    if (!editing && (!name || !unitOfMeasureId)) {
      setInvalid(['name', 'unitOfMeasureId'].filter((f) => !String(form.get(f) ?? '').trim()));
      setError('Naziv i jedinica mere su obavezni.');
      return;
    }

    try {
      if (editing) {
        await updateProduct.mutateAsync({
          id: editing.id,
          tenantId,
          data: {
            name: name || undefined,
            unitOfMeasureId: unitOfMeasureId || undefined,
            barcode,
            category,
            purchasePriceMinor,
            defaultCostMinor,
            reorderLevel,
            reorderQuantity,
            isPerishable,
            isTracked,
          },
        });
      } else {
        await createProduct.mutateAsync({
          tenantId,
          name,
          unitOfMeasureId,
          sku,
          barcode,
          category,
          purchasePriceMinor,
          defaultCostMinor,
          reorderLevel,
          reorderQuantity,
          isPerishable,
          isTracked,
        });
      }
      setShowForm(false);
      setEditing(null);
      formEl.reset();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Čuvanje artikla nije uspelo.');
    }
  }

  async function onSetOpeningBalance(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!balanceFor) return;
    setError(null);
    setInvalid([]);
    const form = new FormData(event.currentTarget);
    const warehouseId = String(form.get('warehouseId') ?? '');
    const quantityOnHand = Number(form.get('quantityOnHand') ?? 0);
    const costMinorRaw = String(form.get('costMinor') ?? '');
    const costMinor = costMinorRaw ? Math.round(Number(costMinorRaw)) : undefined;

    if (!warehouseId) {
      setInvalid(['warehouseId']);
      setError('Izaberite skladište za početno stanje.');
      return;
    }

    try {
      await setOpeningBalance.mutateAsync({
        inventoryProductId: balanceFor.id,
        tenantId,
        data: { warehouseId, quantityOnHand, costMinor },
      });
      setBalanceFor(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unos početnog stanja nije uspeo.');
    }
  }

  return (
    <div>
      <div className="mb-4 flex justify-end">
        {canCreate && (
          <WriteLock active={!showForm}>
            <button
              type="button"
              onClick={() => {
                setEditing(null);
                setShowForm((open) => !open);
              }}
              className={primaryButtonClass}
            >
              {showForm ? 'Zatvori' : 'Novi artikal'}
            </button>
          </WriteLock>
        )}
      </div>

      <FormError message={error} />

      {(canCreate || canUpdate) && showForm && (
        <WriteLock>
          <form onSubmit={onSubmit} className="mb-6 grid gap-3 admin-card p-6 md:grid-cols-3">
            <input
              name="name"
              {...fieldProps(invalid, 'name')}
              defaultValue={editing?.name ?? ''}
              required
              aria-label="Naziv artikla"
              placeholder="Naziv artikla (sirovina)"
              className={inputClass}
            />
            <input
              name="sku"
              defaultValue={editing?.sku ?? ''}
              disabled={!!editing}
              aria-label="Šifra"
              placeholder="Šifra (SKU)"
              className={`${inputClass} disabled:opacity-60`}
            />
            <input
              name="barcode"
              defaultValue={editing?.barcode ?? ''}
              aria-label="Barkod"
              placeholder="Barkod"
              className={inputClass}
            />
            <input
              name="category"
              defaultValue={editing?.category ?? ''}
              aria-label="Kategorija"
              placeholder="Kategorija"
              className={inputClass}
            />
            <select
              name="unitOfMeasureId"
              aria-label="Jedinica mere"
              {...fieldProps(invalid, 'unitOfMeasureId')}
              defaultValue={editing?.unitOfMeasureId ?? ''}
              required
              className={inputClass}
            >
              <option value="">Jedinica mere</option>
              {units.map((unit) => (
                <option key={unit.id} value={unit.id}>
                  {unit.name} ({unit.abbreviation})
                </option>
              ))}
            </select>
            <input
              name="purchasePriceMinor"
              type="number"
              min="0"
              step="1"
              defaultValue={editing?.purchasePriceMinor ?? 0}
              aria-label="Nabavna cena"
              placeholder="Nabavna cena (para)"
              className={inputClass}
            />
            <input
              name="defaultCostMinor"
              type="number"
              min="0"
              step="1"
              defaultValue={editing?.defaultCostMinor ?? 0}
              aria-label="Podrazumevana cena koštanja"
              placeholder="Podrazumevana cena koštanja (para)"
              className={inputClass}
            />
            <input
              name="reorderLevel"
              type="number"
              min="0"
              step="any"
              defaultValue={editing?.reorderLevel ?? ''}
              aria-label="Prag za porudžbinu"
              placeholder="Prag za porudžbinu"
              className={inputClass}
            />
            <input
              name="reorderQuantity"
              type="number"
              min="0"
              step="any"
              defaultValue={editing?.reorderQuantity ?? ''}
              aria-label="Predložena količina porudžbine"
              placeholder="Predložena količina porudžbine"
              className={inputClass}
            />
            <div className="flex items-center gap-4 text-sm text-gray-700 dark:text-gray-200">
              <label className="flex min-h-11 items-center gap-2">
                <input
                  type="checkbox"
                  name="isPerishable"
                  defaultChecked={editing?.isPerishable ?? false}
                />
                Kvarljivo
              </label>
              <label className="flex min-h-11 items-center gap-2">
                <input
                  type="checkbox"
                  name="isTracked"
                  defaultChecked={editing?.isTracked ?? true}
                />
                Prati se na stanju
              </label>
            </div>
            <div className="md:col-span-3">
              <button type="submit" className={primaryButtonClass}>
                {editing ? 'Sačuvaj izmene' : 'Kreiraj artikal'}
              </button>
            </div>
          </form>
        </WriteLock>
      )}

      <div className="overflow-x-auto admin-card">
        {productsLoading ? (
          <p role="status" className={`p-6 ${stateClass}`}>
            Učitavanje…
          </p>
        ) : productsError ? (
          <QueryErrorNotice error={productsError}>
            <p role="alert" className="p-6 text-center text-red-700 dark:text-red-400">
              Nije moguće učitati artikle.
            </p>
          </QueryErrorNotice>
        ) : products.length === 0 ? (
          <p role="status" className={`p-6 ${stateClass}`}>
            Nema artikala. Kreirajte prvi.
          </p>
        ) : (
          <table className="min-w-full text-left text-sm">
            <caption className="sr-only">Artikli</caption>
            <thead className="border-b border-gray-200 text-gray-600 dark:border-gray-700 dark:text-gray-400">
              <tr>
                <th scope="col" className="px-4 py-3">
                  Naziv
                </th>
                <th scope="col" className="px-4 py-3">
                  Šifra
                </th>
                <th scope="col" className="px-4 py-3">
                  JM
                </th>
                <th scope="col" className="px-4 py-3">
                  Nabavna cena
                </th>
                <th scope="col" className="px-4 py-3">
                  Prag porudžbine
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
                  <td className="px-4 py-3">
                    {product.unitOfMeasure?.abbreviation ??
                      units.find((u) => u.id === product.unitOfMeasureId)?.abbreviation ??
                      '—'}
                  </td>
                  <td className="px-4 py-3">{formatMinorAmount(product.purchasePriceMinor)}</td>
                  <td className="px-4 py-3">{formatQuantity(product.reorderLevel)}</td>
                  <td className="px-4 py-3">
                    <span
                      className={
                        product.isActive
                          ? 'text-green-700 dark:text-green-400'
                          : 'text-gray-600 dark:text-gray-400'
                      }
                    >
                      {product.isActive ? 'Aktivan' : 'Neaktivan'}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right">
                    {canUpdate && (
                      <WriteLock>
                        <button
                          type="button"
                          aria-label={`Uredi ${product.name}`}
                          className={`${actionClass} text-primary-700 dark:text-primary-400`}
                          onClick={() => {
                            setEditing(product);
                            setShowForm(true);
                          }}
                        >
                          Uredi
                        </button>
                      </WriteLock>
                    )}
                    {canSetOpeningBalance && (
                      <WriteLock>
                        <button
                          type="button"
                          aria-label={`Početno stanje ${product.name}`}
                          className={`${actionClass} ml-3 text-primary-700 dark:text-primary-400`}
                          onClick={() => setBalanceFor(product)}
                        >
                          Početno stanje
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

      {balanceFor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <form
            onSubmit={onSetOpeningBalance}
            role="dialog"
            aria-modal="true"
            aria-labelledby="opening-balance-title"
            className="max-h-[90vh] w-full max-w-sm space-y-3 overflow-y-auto rounded-lg bg-white p-6 shadow-xl dark:bg-gray-800"
          >
            <WriteLock>
              <div className="space-y-3">
                <h2
                  id="opening-balance-title"
                  className="font-semibold text-gray-900 dark:text-white"
                >
                  Početno stanje — {balanceFor.name}
                </h2>
                <select
                  name="warehouseId"
                  required
                  aria-label="Skladište"
                  {...fieldProps(invalid, 'warehouseId')}
                  className={`${inputClass} w-full`}
                >
                  <option value="">Skladište</option>
                  {warehouses.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </select>
                <input
                  name="quantityOnHand"
                  {...fieldProps(invalid, 'quantityOnHand')}
                  type="number"
                  min="0"
                  step="any"
                  required
                  aria-label="Količina na stanju"
                  placeholder="Količina na stanju"
                  className={`${inputClass} w-full`}
                />
                <input
                  name="costMinor"
                  type="number"
                  min="0"
                  step="1"
                  aria-label="Cena koštanja"
                  placeholder="Cena koštanja (para, opciono)"
                  className={`${inputClass} w-full`}
                />
              </div>
            </WriteLock>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setBalanceFor(null)}
                className="min-h-11 rounded border px-4 py-2 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:text-gray-200"
              >
                Otkaži
              </button>
              <WriteLock>
                <button type="submit" className={primaryButtonClass}>
                  Sačuvaj
                </button>
              </WriteLock>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Promet zaliha
// ---------------------------------------------------------------------------

const MOVEMENT_TYPE_LABELS: Record<string, string> = {
  adjustment: 'Korekcija',
  wastage: 'Otpis',
  transfer: 'Transfer',
  opening_balance: 'Početno stanje',
  sale: 'Prodaja',
  purchase: 'Nabavka',
};

function MovementsTab({
  tenantId,
  warehouses,
  products,
}: {
  tenantId: string;
  warehouses: Warehouse[];
  products: InventoryProduct[];
}) {
  const canRecord = usePermission(PERMISSIONS.INVENTORY_ADJUSTMENT_CREATE);
  const [error, setError] = useState<string | null>(null);
  const [invalid, setInvalid] = useState<string[]>([]);
  const [filterWarehouse, setFilterWarehouse] = useState('');
  const [filterProduct, setFilterProduct] = useState('');

  const enabled = Boolean(tenantId);
  const recordAdjustment = useRecordAdjustment();
  const recordWastage = useRecordWastage();
  const recordTransfer = useRecordTransfer();
  const movementsQuery = useInventoryMovements(
    tenantId,
    { warehouseId: filterWarehouse || undefined, inventoryProductId: filterProduct || undefined },
    { enabled }
  );
  const movements = movementsQuery.data ?? [];

  const productName = (id: string) => products.find((p) => p.id === id)?.name ?? id.slice(0, 8);
  const warehouseName = (id: string) => warehouses.find((w) => w.id === id)?.name ?? id.slice(0, 8);

  async function onAdjustment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // React nulls event.currentTarget once the handler yields, so keep the form for the reset after the await.
    const formEl = event.currentTarget;
    setError(null);
    setInvalid([]);
    const form = new FormData(event.currentTarget);
    const inventoryProductId = String(form.get('inventoryProductId') ?? '');
    const warehouseId = String(form.get('warehouseId') ?? '');
    const quantityDelta = Number(form.get('quantityDelta') ?? 0);
    const reason = String(form.get('reason') ?? '').trim();
    if (!inventoryProductId || !warehouseId || !quantityDelta || !reason) {
      setInvalid(
        [
          !inventoryProductId && 'adj.inventoryProductId',
          !warehouseId && 'adj.warehouseId',
          !quantityDelta && 'adj.quantityDelta',
          !reason && 'adj.reason',
        ].filter((f): f is string => Boolean(f))
      );
      setError('Artikal, skladište, količina i razlog su obavezni za korekciju.');
      return;
    }
    try {
      await recordAdjustment.mutateAsync({
        inventoryProductId,
        warehouseId,
        quantityDelta,
        reason,
      });
      formEl.reset();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Korekcija nije uspela.');
    }
  }

  async function onWastage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // React nulls event.currentTarget once the handler yields, so keep the form for the reset after the await.
    const formEl = event.currentTarget;
    setError(null);
    setInvalid([]);
    const form = new FormData(event.currentTarget);
    const inventoryProductId = String(form.get('inventoryProductId') ?? '');
    const warehouseId = String(form.get('warehouseId') ?? '');
    const quantityWasted = Number(form.get('quantityWasted') ?? 0);
    const reason = String(form.get('reason') ?? '').trim();
    if (!inventoryProductId || !warehouseId || !quantityWasted || !reason) {
      setInvalid(
        [
          !inventoryProductId && 'waste.inventoryProductId',
          !warehouseId && 'waste.warehouseId',
          !quantityWasted && 'waste.quantityWasted',
          !reason && 'waste.reason',
        ].filter((f): f is string => Boolean(f))
      );
      setError('Artikal, skladište, količina i razlog su obavezni za otpis.');
      return;
    }
    try {
      await recordWastage.mutateAsync({ inventoryProductId, warehouseId, quantityWasted, reason });
      formEl.reset();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Otpis nije uspeo.');
    }
  }

  async function onTransfer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // React nulls event.currentTarget once the handler yields, so keep the form for the reset after the await.
    const formEl = event.currentTarget;
    setError(null);
    setInvalid([]);
    const form = new FormData(event.currentTarget);
    const inventoryProductId = String(form.get('inventoryProductId') ?? '');
    const fromWarehouseId = String(form.get('fromWarehouseId') ?? '');
    const toWarehouseId = String(form.get('toWarehouseId') ?? '');
    const quantity = Number(form.get('quantity') ?? 0);
    if (!inventoryProductId || !fromWarehouseId || !toWarehouseId || !quantity) {
      setInvalid(
        [
          !inventoryProductId && 'tr.inventoryProductId',
          !fromWarehouseId && 'tr.fromWarehouseId',
          !toWarehouseId && 'tr.toWarehouseId',
          !quantity && 'tr.quantity',
        ].filter((f): f is string => Boolean(f))
      );
      setError('Artikal, oba skladišta i količina su obavezni za transfer.');
      return;
    }
    if (fromWarehouseId === toWarehouseId) {
      setInvalid(['tr.fromWarehouseId', 'tr.toWarehouseId']);
      setError('Izvorno i odredišno skladište moraju biti različiti.');
      return;
    }
    try {
      await recordTransfer.mutateAsync({
        inventoryProductId,
        fromWarehouseId,
        toWarehouseId,
        quantity,
      });
      formEl.reset();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Transfer nije uspeo.');
    }
  }

  const productOptions = (
    <>
      <option value="">Artikal</option>
      {products.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </>
  );

  const warehouseOptions = (
    <>
      <option value="">Skladište</option>
      {warehouses.map((w) => (
        <option key={w.id} value={w.id}>
          {w.name}
        </option>
      ))}
    </>
  );

  return (
    <div>
      <FormError message={error} />

      {canRecord && (
        <div className="mb-6 grid gap-4 md:grid-cols-3">
          <WriteLock>
            <form onSubmit={onAdjustment} className="space-y-2 admin-card p-4">
              <h2 className="font-semibold text-gray-900 dark:text-white">Korekcija stanja</h2>
              <select
                name="inventoryProductId"
                required
                aria-label="Artikal za korekciju"
                {...fieldProps(invalid, 'adj.inventoryProductId')}
                className={`${inputClass} w-full`}
              >
                {productOptions}
              </select>
              <select
                name="warehouseId"
                required
                aria-label="Skladište za korekciju"
                {...fieldProps(invalid, 'adj.warehouseId')}
                className={`${inputClass} w-full`}
              >
                {warehouseOptions}
              </select>
              <input
                name="quantityDelta"
                {...fieldProps(invalid, 'adj.quantityDelta')}
                type="number"
                step="any"
                required
                aria-label="Promena"
                placeholder="Promena (+ ili -)"
                className={`${inputClass} w-full`}
              />
              <input
                name="reason"
                required
                aria-label="Razlog korekcije"
                {...fieldProps(invalid, 'adj.reason')}
                placeholder="Razlog"
                className={`${inputClass} w-full`}
              />
              <button type="submit" className={`${primaryButtonClass} w-full`}>
                Zabeleži korekciju
              </button>
            </form>
          </WriteLock>

          <WriteLock>
            <form onSubmit={onWastage} className="space-y-2 admin-card p-4">
              <h2 className="font-semibold text-gray-900 dark:text-white">Otpis</h2>
              <select
                name="inventoryProductId"
                required
                aria-label="Artikal za otpis"
                {...fieldProps(invalid, 'waste.inventoryProductId')}
                className={`${inputClass} w-full`}
              >
                {productOptions}
              </select>
              <select
                name="warehouseId"
                required
                aria-label="Skladište za otpis"
                {...fieldProps(invalid, 'waste.warehouseId')}
                className={`${inputClass} w-full`}
              >
                {warehouseOptions}
              </select>
              <input
                name="quantityWasted"
                {...fieldProps(invalid, 'waste.quantityWasted')}
                type="number"
                min="0"
                step="any"
                required
                aria-label="Otpisana količina"
                placeholder="Otpisana količina"
                className={`${inputClass} w-full`}
              />
              <input
                name="reason"
                required
                aria-label="Razlog otpisa"
                {...fieldProps(invalid, 'waste.reason')}
                placeholder="Razlog (kvar, lom…)"
                className={`${inputClass} w-full`}
              />
              <button
                type="submit"
                className={`${primaryButtonClass} w-full bg-red-600 text-white hover:bg-red-700 hover:text-white`}
              >
                Zabeleži otpis
              </button>
            </form>
          </WriteLock>

          <WriteLock>
            <form onSubmit={onTransfer} className="space-y-2 admin-card p-4">
              <h2 className="font-semibold text-gray-900 dark:text-white">
                Transfer između skladišta
              </h2>
              <select
                name="inventoryProductId"
                required
                aria-label="Artikal za transfer"
                {...fieldProps(invalid, 'tr.inventoryProductId')}
                className={`${inputClass} w-full`}
              >
                {productOptions}
              </select>
              <select
                name="fromWarehouseId"
                required
                aria-label="Izvorno skladište"
                {...fieldProps(invalid, 'tr.fromWarehouseId')}
                className={`${inputClass} w-full`}
              >
                {warehouseOptions}
              </select>
              <select
                name="toWarehouseId"
                required
                aria-label="Odredišno skladište"
                {...fieldProps(invalid, 'tr.toWarehouseId')}
                className={`${inputClass} w-full`}
              >
                {warehouseOptions}
              </select>
              <input
                name="quantity"
                {...fieldProps(invalid, 'tr.quantity')}
                type="number"
                min="0"
                step="any"
                required
                aria-label="Količina"
                placeholder="Količina"
                className={`${inputClass} w-full`}
              />
              <button type="submit" className={`${primaryButtonClass} w-full`}>
                Zabeleži transfer
              </button>
            </form>
          </WriteLock>
        </div>
      )}

      <div className="admin-card p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold text-gray-900 dark:text-white">Istorija prometa</h2>
          <div className="flex flex-wrap gap-2">
            <select
              aria-label="Filter po skladištu"
              value={filterWarehouse}
              onChange={(e) => setFilterWarehouse(e.target.value)}
              className={inputClass}
            >
              {warehouseOptions}
            </select>
            <select
              aria-label="Filter po artiklu"
              value={filterProduct}
              onChange={(e) => setFilterProduct(e.target.value)}
              className={inputClass}
            >
              {productOptions}
            </select>
          </div>
        </div>
        {movementsQuery.isLoading ? (
          <p role="status" className={`py-6 ${stateClass}`}>
            Učitavanje…
          </p>
        ) : movementsQuery.isError ? (
          <QueryErrorNotice error={movementsQuery.error}>
            <p role="alert" className="py-6 text-center text-red-700 dark:text-red-400">
              Nije moguće učitati promet zaliha.
            </p>
          </QueryErrorNotice>
        ) : movements.length === 0 ? (
          <p role="status" className={`py-6 ${stateClass}`}>
            Nema zabeleženog prometa.
          </p>
        ) : (
          <table className="min-w-full text-left text-sm">
            <caption className="sr-only">Istorija prometa zaliha</caption>
            <thead>
              <tr className="border-b text-gray-600 dark:text-gray-400">
                <th scope="col" className="py-2">
                  Datum
                </th>
                <th scope="col">Tip</th>
                <th scope="col">Artikal</th>
                <th scope="col">Skladište</th>
                <th scope="col">Količina</th>
                <th scope="col">Napomena</th>
              </tr>
            </thead>
            <tbody>
              {movements.map((movement) => (
                <tr key={movement.id} className="border-b border-gray-100 dark:border-gray-700">
                  <td className="py-2">
                    {new Date(movement.occurredAt).toLocaleString('sr-Latn-RS')}
                  </td>
                  <td>{MOVEMENT_TYPE_LABELS[movement.type] ?? movement.type}</td>
                  <td>{productName(movement.inventoryProductId)}</td>
                  <td>
                    {movement.fromWarehouseId && movement.toWarehouseId
                      ? `${warehouseName(movement.fromWarehouseId)} → ${warehouseName(movement.toWarehouseId)}`
                      : warehouseName(movement.warehouseId)}
                  </td>
                  <td>{formatQuantity(movement.quantity)}</td>
                  <td>{movement.note ?? movement.batchRef ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
