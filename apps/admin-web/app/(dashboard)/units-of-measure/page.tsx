'use client';

import { FormEvent, useState } from 'react';
import { QueryErrorNotice } from '@/components/QueryErrorNotice';
import { useAuthStore } from '@/stores/auth-store';
import {
  useUnitsOfMeasure,
  useCreateUnitOfMeasure,
  useUpdateUnitOfMeasure,
  useDeleteUnitOfMeasure,
} from '@/hooks';
import { PERMISSIONS } from '@/lib/permissions';
import { usePermission } from '@/components/PermissionGate';
import { PageHeader } from '@/components/PageHeader';
import { WriteLock, WriteLockNotice } from '@/components/licence/WriteLock';
import { UNIT_TYPE_LABELS, formatQuantity, unitTypeLabel } from '@/lib/money';
import type { CreateUnitOfMeasureDto, UnitOfMeasure } from '@/types';

// The API returns numeric(…, 6) strings ("0.001000"). A number input needs a dot, so
// formatQuantity (comma, grouping) does not fit; strip only the zeros after the dot.
function trimTrailingZeros(value: string): string {
  return /^-?\d+\.\d+$/.test(value) ? value.replace(/\.?0+$/, '') : value;
}

const inputClass =
  'min-h-11 rounded border px-3 py-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:bg-gray-900 dark:text-white';
const actionClass =
  'inline-flex min-h-11 items-center rounded px-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600';

export default function UnitsOfMeasurePage() {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  // Every write on /inventory/units-of-measure is behind
  // @RequirePermission('inventory.settings.manage'); the GET is not.
  const canManage = usePermission(PERMISSIONS.INVENTORY_SETTINGS_MANAGE);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<UnitOfMeasure | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [invalid, setInvalid] = useState<string[]>([]);

  const unitsQuery = useUnitsOfMeasure(tenantId, { enabled: Boolean(tenantId) });
  const createUnit = useCreateUnitOfMeasure();
  const updateUnit = useUpdateUnitOfMeasure();
  const deleteUnit = useDeleteUnitOfMeasure();

  const units = unitsQuery.data ?? [];

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setInvalid([]);
    const unitForm = event.currentTarget;
    const form = new FormData(unitForm);
    const code = String(form.get('code') ?? '').trim();
    const name = String(form.get('name') ?? '').trim();
    const abbreviation = String(form.get('abbreviation') ?? '').trim();
    const type = String(form.get('type') ?? '').trim();
    const baseUnitId = String(form.get('baseUnitId') ?? '') || undefined;
    const conversionFactor = form.get('conversionFactor')
      ? Number(form.get('conversionFactor'))
      : undefined;

    if (!code || !name || !abbreviation) {
      setInvalid(['code', 'name', 'abbreviation'].filter((f) => !String(form.get(f) ?? '').trim()));
      setError('Kod, naziv i skraćenica su obavezni.');
      return;
    }

    try {
      if (editing) {
        await updateUnit.mutateAsync({
          id: editing.id,
          tenantId,
          data: { name, abbreviation, conversionFactorToBase: conversionFactor },
        });
      } else {
        await createUnit.mutateAsync({
          tenantId,
          code,
          name,
          abbreviation,
          type: (type || undefined) as CreateUnitOfMeasureDto['type'],
          baseUnitId,
          conversionFactorToBase: conversionFactor,
        });
      }
      setShowForm(false);
      setEditing(null);
      unitForm.reset();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Spremanje jedinice mere nije uspelo.');
    }
  }

  async function onDelete(id: string) {
    if (!confirm('Obrisati jedinicu mere?')) return;
    try {
      await deleteUnit.mutateAsync({ id, tenantId });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Brisanje jedinice mere nije uspelo.');
    }
  }

  return (
    <>
      <PageHeader
        title="Jedinice mere"
        actions={
          canManage && (
            <WriteLock active={!showForm}>
              <button
                type="button"
                onClick={() => {
                  setEditing(null);
                  setShowForm((open) => !open);
                }}
                className="btn-primary min-h-11"
              >
                {showForm ? 'Zatvori' : 'Nova jedinica mere'}
              </button>
            </WriteLock>
          )
        }
      />

      <WriteLockNotice />

      {error && (
        <p id="unit-error" role="alert" className="mb-4 text-sm text-red-700 dark:text-red-400">
          {error}
        </p>
      )}

      {canManage && showForm && (
        <WriteLock>
          <form
            key={editing?.id ?? 'create'}
            onSubmit={onSubmit}
            className="mb-6 grid gap-3 admin-card p-6 md:grid-cols-2"
          >
            <input
              name="code"
              aria-label="Kod"
              aria-invalid={invalid.includes('code') || undefined}
              aria-describedby={invalid.includes('code') ? 'unit-error' : undefined}
              defaultValue={editing?.code ?? ''}
              required
              placeholder="Kod (npr. kg, g, pcs)"
              className={inputClass}
            />
            <input
              name="name"
              aria-label="Naziv"
              aria-invalid={invalid.includes('name') || undefined}
              aria-describedby={invalid.includes('name') ? 'unit-error' : undefined}
              defaultValue={editing?.name ?? ''}
              required
              placeholder="Naziv (npr. Kilogram)"
              className={inputClass}
            />
            <input
              name="abbreviation"
              aria-label="Skraćenica"
              aria-invalid={invalid.includes('abbreviation') || undefined}
              aria-describedby={invalid.includes('abbreviation') ? 'unit-error' : undefined}
              defaultValue={editing?.abbreviation ?? ''}
              required
              placeholder="Skraćenica (npr. kg)"
              className={inputClass}
            />
            {editing ? (
              <p className="rounded border px-3 py-2 dark:border-gray-600 dark:text-gray-200">
                Tip: {editing.type ? unitTypeLabel(editing.type) : '—'}
              </p>
            ) : (
              <select name="type" defaultValue="count" aria-label="Tip" className={inputClass}>
                {Object.entries(UNIT_TYPE_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            )}
            <input
              name="baseUnitId"
              aria-label="Bazna jedinica mere (ID)"
              defaultValue={editing?.baseUnitId ?? ''}
              placeholder="Bazna jedinica mere (ID)"
              className={inputClass}
            />
            <input
              name="conversionFactor"
              aria-label="Faktor konverzije"
              type="number"
              step="any"
              defaultValue={
                editing?.conversionFactorToBase
                  ? trimTrailingZeros(String(editing.conversionFactorToBase))
                  : ''
              }
              placeholder="Faktor konverzije"
              className={inputClass}
            />
            <div className="md:col-span-2">
              <button type="submit" className="btn-primary min-h-11">
                {editing ? 'Sačuvaj izmene' : 'Kreiraj jedinicu mere'}
              </button>
            </div>
          </form>
        </WriteLock>
      )}

      <div className="overflow-x-auto admin-card">
        {unitsQuery.isLoading ? (
          <p role="status" className="p-6 text-center text-gray-600 dark:text-gray-400">
            Učitavanje…
          </p>
        ) : unitsQuery.isError ? (
          <QueryErrorNotice error={unitsQuery.error}>
            <p role="alert" className="p-6 text-center text-red-700 dark:text-red-400">
              Nije moguće učitati jedinice mere.
            </p>
          </QueryErrorNotice>
        ) : units.length === 0 ? (
          <p role="status" className="p-6 text-center text-gray-600 dark:text-gray-400">
            Nema jedinica mere. Kreirajte prvu.
          </p>
        ) : (
          <table className="min-w-full text-left text-sm">
            <caption className="sr-only">Jedinice mere</caption>
            <thead className="border-b border-gray-200 text-gray-600 dark:border-gray-700 dark:text-gray-400">
              <tr>
                <th scope="col" className="px-4 py-3">
                  Kod
                </th>
                <th scope="col" className="px-4 py-3">
                  Naziv
                </th>
                <th scope="col" className="px-4 py-3">
                  Skraćenica
                </th>
                <th scope="col" className="px-4 py-3">
                  Tip
                </th>
                <th scope="col" className="px-4 py-3">
                  Bazna JM
                </th>
                <th scope="col" className="px-4 py-3">
                  Faktor
                </th>
                <th scope="col" className="px-4 py-3">
                  <span className="sr-only">Radnje</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {units.map((unit) => (
                <tr key={unit.id} className="border-b border-gray-100 dark:border-gray-700">
                  <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">
                    {unit.code}
                  </td>
                  <td className="px-4 py-3">{unit.name}</td>
                  <td className="px-4 py-3">{unit.abbreviation}</td>
                  <td className="px-4 py-3">{unit.type ? unitTypeLabel(unit.type) : '—'}</td>
                  <td className="px-4 py-3">{unit.baseUnitId ? 'Da' : '—'}</td>
                  <td className="px-4 py-3">{formatQuantity(unit.conversionFactorToBase)}</td>
                  <td className="px-4 py-3 text-right">
                    {canManage && (
                      <WriteLock>
                        <button
                          type="button"
                          aria-label={`Uredi ${unit.name}`}
                          className={`${actionClass} text-primary-700 dark:text-primary-400`}
                          onClick={() => {
                            setEditing(unit);
                            setShowForm(true);
                          }}
                        >
                          Uredi
                        </button>
                        <button
                          type="button"
                          aria-label={`Obriši ${unit.name}`}
                          className={`${actionClass} ml-2 text-red-700 dark:text-red-400`}
                          onClick={() => onDelete(unit.id)}
                        >
                          Obriši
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
    </>
  );
}
