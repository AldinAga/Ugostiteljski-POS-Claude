'use client';

import { FormEvent, useEffect, useState } from 'react';
import { useAuthStore } from '@/stores/auth-store';
import {
  useUnitsOfMeasure,
  useCreateUnitOfMeasure,
  useUpdateUnitOfMeasure,
  useDeleteUnitOfMeasure,
} from '@/hooks';
import { PERMISSIONS } from '@/lib/permissions';
import { usePermission } from '@/components/PermissionGate';
import type { CreateUnitOfMeasureDto, UnitOfMeasure } from '@/types';

export default function UnitsOfMeasurePage() {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  // Every write on /inventory/units-of-measure is behind
  // @RequirePermission('inventory.settings.manage'); the GET is not.
  const canManage = usePermission(PERMISSIONS.INVENTORY_SETTINGS_MANAGE);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<UnitOfMeasure | null>(null);
  const [error, setError] = useState<string | null>(null);

  const unitsQuery = useUnitsOfMeasure(tenantId, { enabled: Boolean(tenantId) });
  const createUnit = useCreateUnitOfMeasure();
  const updateUnit = useUpdateUnitOfMeasure();
  const deleteUnit = useDeleteUnitOfMeasure();

  const units = unitsQuery.data ?? [];

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const form = new FormData(event.currentTarget);
    const code = String(form.get('code') ?? '').trim();
    const name = String(form.get('name') ?? '').trim();
    const abbreviation = String(form.get('abbreviation') ?? '').trim();
    const type = String(form.get('type') ?? '').trim();
    const baseUnitId = String(form.get('baseUnitId') ?? '') || undefined;
    const conversionFactor = form.get('conversionFactor')
      ? Number(form.get('conversionFactor'))
      : undefined;

    if (!code || !name || !abbreviation) {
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
      event.currentTarget.reset();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Spremanje jedinice mjere nije uspjelo.');
    }
  }

  async function onDelete(id: string) {
    if (!confirm('Obrisati jedinicu mjere?')) return;
    try {
      await deleteUnit.mutateAsync({ id, tenantId });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Brisanje jedinice mjere nije uspjelo.');
    }
  }

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Jedinice mjere</h1>
        {canManage && (
          <button
            type="button"
            onClick={() => {
              setEditing(null);
              setShowForm((open) => !open);
            }}
            className="rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500"
          >
            {showForm ? 'Zatvori' : 'Nova jedinica mjere'}
          </button>
        )}
      </div>

      {error && <p className="mb-4 text-sm text-red-600">{error}</p>}

      {canManage && showForm && (
        <form
          onSubmit={onSubmit}
          className="mb-6 grid gap-3 rounded-lg bg-white p-6 shadow dark:bg-gray-800 md:grid-cols-2"
        >
          <input
            name="code"
            defaultValue={editing?.code ?? ''}
            required
            placeholder="Kod (npr. kg, g, pcs)"
            className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
          />
          <input
            name="name"
            defaultValue={editing?.name ?? ''}
            required
            placeholder="Naziv (npr. Kilogram)"
            className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
          />
          <input
            name="abbreviation"
            defaultValue={editing?.abbreviation ?? ''}
            required
            placeholder="Skraćenica (npr. kg)"
            className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
          />
          <input
            name="type"
            defaultValue={editing?.type ?? ''}
            placeholder="Tip (weight, volume, quantity, length)"
            className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
          />
          <input
            name="baseUnitId"
            defaultValue={editing?.baseUnitId ?? ''}
            placeholder="Bazna jedinica mjere (ID)"
            className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
          />
          <input
            name="conversionFactor"
            type="number"
            step="any"
            defaultValue={
              editing?.conversionFactorToBase ? String(editing.conversionFactorToBase) : ''
            }
            placeholder="Faktor konverzije"
            className="rounded border px-3 py-2 dark:border-gray-600 dark:bg-gray-900"
          />
          <div className="md:col-span-2">
            <button
              type="submit"
              className="rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white"
            >
              {editing ? 'Spremi izmjene' : 'Kreiraj jedinicu mjere'}
            </button>
          </div>
        </form>
      )}

      <div className="overflow-x-auto rounded-lg bg-white shadow dark:bg-gray-800">
        {unitsQuery.isLoading ? (
          <p className="p-6 text-center text-gray-500">Učitavanje…</p>
        ) : units.length === 0 ? (
          <p className="p-6 text-center text-gray-500">Nema jedinica mjere. Kreirajte prvu.</p>
        ) : (
          <table className="min-w-full text-left text-sm">
            <thead className="border-b border-gray-200 text-gray-500 dark:border-gray-700">
              <tr>
                <th className="px-4 py-3">Kod</th>
                <th className="px-4 py-3">Naziv</th>
                <th className="px-4 py-3">Skraćenica</th>
                <th className="px-4 py-3">Tip</th>
                <th className="px-4 py-3">Bazna JM</th>
                <th className="px-4 py-3">Faktor</th>
                <th className="px-4 py-3" />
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
                  <td className="px-4 py-3">{unit.type ?? '—'}</td>
                  <td className="px-4 py-3">{unit.baseUnitId ? 'Da' : '—'}</td>
                  <td className="px-4 py-3">{unit.conversionFactorToBase ?? '—'}</td>
                  <td className="px-4 py-3 text-right">
                    {canManage && (
                      <>
                        <button
                          type="button"
                          className="text-primary-600 hover:underline"
                          onClick={() => {
                            setEditing(unit);
                            setShowForm(true);
                          }}
                        >
                          Uredi
                        </button>
                        <button
                          type="button"
                          className="ml-2 text-red-600 hover:underline"
                          onClick={() => onDelete(unit.id)}
                        >
                          Obriši
                        </button>
                      </>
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
