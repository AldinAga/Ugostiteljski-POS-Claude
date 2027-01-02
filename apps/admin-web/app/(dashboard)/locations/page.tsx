'use client';

import { FormEvent, useState } from 'react';
import { QueryErrorNotice } from '@/components/QueryErrorNotice';
import { useAuthStore } from '@/stores/auth-store';
import {
  useCreateLocation,
  useDeactivateLocation,
  useLegalEntities,
  useLocations,
  useUpdateLocation,
} from '@/hooks';
import { PERMISSIONS } from '@/lib/permissions';
import { usePermission } from '@/components/PermissionGate';
import { PageHeader } from '@/components/PageHeader';
import { WriteLock, WriteLockNotice } from '@/components/licence/WriteLock';
import type { Location, LocationType } from '@/types';

// `location_type` pgEnum in apps/cloud-api/src/database/schema/index.ts.
const LOCATION_TYPES: { value: LocationType; label: string }[] = [
  { value: 'restaurant', label: 'Restoran' },
  { value: 'cafe', label: 'Kafić' },
  { value: 'bar', label: 'Bar' },
  { value: 'bakery', label: 'Pekara' },
  { value: 'food_truck', label: 'Food truck' },
  { value: 'catering', label: 'Catering' },
  { value: 'other', label: 'Ostalo' },
];

function addressLine(address: Record<string, unknown> | undefined): string {
  if (!address) return '—';
  const parts = ['street', 'city', 'postalCode', 'country']
    .map((key) => address[key])
    .filter((value): value is string => typeof value === 'string' && value.trim() !== '');
  return parts.length > 0 ? parts.join(', ') : '—';
}

/**
 * `GET /locations` carries no `@RequirePermission`, so any authenticated
 * employee may read the list; every write (POST/PUT/DELETE) is behind
 * `settings.manage`. The page therefore renders read-only for everyone and
 * only exposes the create/edit/deactivate controls to `settings.manage`.
 */
export default function LocationsPage() {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const canManage = usePermission(PERMISSIONS.SETTINGS_MANAGE);

  const [activeOnly, setActiveOnly] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<Location | null>(null);
  const [error, setError] = useState<string | null>(null);

  const locationsQuery = useLocations(tenantId, { activeOnly }, { enabled: Boolean(tenantId) });
  const legalEntitiesQuery = useLegalEntities(tenantId, {
    enabled: Boolean(tenantId) && canManage,
  });
  const createLocation = useCreateLocation();
  const updateLocation = useUpdateLocation();
  const deactivateLocation = useDeactivateLocation();

  const locations = locationsQuery.data ?? [];
  const legalEntities = legalEntitiesQuery.data ?? [];
  const saving = createLocation.isPending || updateLocation.isPending;

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const form = new FormData(event.currentTarget);
    const name = String(form.get('name') ?? '').trim();
    const code = String(form.get('code') ?? '').trim();
    const type = String(form.get('type') ?? 'restaurant') as LocationType;
    const legalEntityId = String(form.get('legalEntityId') ?? '');
    const street = String(form.get('street') ?? '').trim();
    const city = String(form.get('city') ?? '').trim();
    const postalCode = String(form.get('postalCode') ?? '').trim();
    const country = String(form.get('country') ?? '').trim();
    const timezone = String(form.get('timezone') ?? '').trim();
    const currency = String(form.get('currency') ?? '').trim();

    if (!name || !code) {
      setError('Naziv i kod lokacije su obavezni.');
      return;
    }

    const address = {
      ...(street ? { street } : {}),
      ...(city ? { city } : {}),
      ...(postalCode ? { postalCode } : {}),
      ...(country ? { country } : {}),
    };

    try {
      if (editing) {
        // UpdateLocationDto accepts no tenantId/legalEntityId — the location's
        // owning legal entity is immutable through this endpoint.
        await updateLocation.mutateAsync({
          id: editing.id,
          data: {
            name,
            code,
            type,
            address,
            timezone: timezone || undefined,
            currency: currency || undefined,
          },
        });
      } else {
        if (!legalEntityId) {
          setError('Pravni subjekt je obavezan pri kreiranju lokacije.');
          return;
        }
        await createLocation.mutateAsync({
          legalEntityId,
          name,
          code,
          type,
          address,
          timezone: timezone || undefined,
          currency: currency || undefined,
        });
      }
      setShowForm(false);
      setEditing(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Čuvanje lokacije nije uspelo.');
    }
  }

  async function onToggleActive(location: Location) {
    setError(null);
    try {
      if (location.isActive) {
        if (!confirm(`Deaktivirati lokaciju ${location.name}?`)) return;
        // DELETE /locations/:id is a soft deactivate (isActive = false).
        await deactivateLocation.mutateAsync(location.id);
      } else {
        await updateLocation.mutateAsync({ id: location.id, data: { isActive: true } });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Promena statusa lokacije nije uspela.');
    }
  }

  return (
    <div>
      <PageHeader
        title="Lokacije"
        actions={
          canManage && (
            <WriteLock active={!showForm}>
              <button
                type="button"
                onClick={() => {
                  if (showForm) {
                    setShowForm(false);
                  } else {
                    setEditing(null);
                    setError(null);
                    setShowForm(true);
                  }
                }}
                className="btn-primary"
              >
                {showForm ? 'Zatvori' : 'Nova lokacija'}
              </button>
            </WriteLock>
          )
        }
      />

      {canManage && <WriteLockNotice />}

      <div className="mb-4">
        <label className="flex min-h-11 items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
          <input
            type="checkbox"
            className="h-4 w-4 focus-visible:ring-2 focus-visible:ring-primary-600"
            checked={activeOnly}
            onChange={(e) => setActiveOnly(e.target.checked)}
          />
          Prikaži samo aktivne
        </label>
      </div>

      {error && (
        <p role="alert" className="mb-4 text-sm text-red-700 dark:text-red-400">
          {error}
        </p>
      )}

      {canManage && showForm && (
        <WriteLock>
          <form
            onSubmit={onSubmit}
            className="mb-6 grid gap-3 admin-card p-6 md:grid-cols-2"
            aria-label={editing ? 'Uredi lokaciju' : 'Nova lokacija'}
          >
            <div className="flex flex-col">
              <label htmlFor="name" className="mb-1 text-xs text-gray-600 dark:text-gray-400">
                Naziv
              </label>
              <input
                id="name"
                name="name"
                defaultValue={editing?.name ?? ''}
                required
                className="min-h-11 rounded border px-3 py-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:bg-gray-900 dark:focus-visible:ring-primary-500"
              />
            </div>
            <div className="flex flex-col">
              <label htmlFor="code" className="mb-1 text-xs text-gray-600 dark:text-gray-400">
                Kod
              </label>
              <input
                id="code"
                name="code"
                defaultValue={editing?.code ?? ''}
                required
                className="min-h-11 rounded border px-3 py-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:bg-gray-900 dark:focus-visible:ring-primary-500"
              />
            </div>
            <div className="flex flex-col">
              <label htmlFor="type" className="mb-1 text-xs text-gray-600 dark:text-gray-400">
                Tip
              </label>
              <select
                id="type"
                name="type"
                defaultValue={editing?.type ?? 'restaurant'}
                className="min-h-11 rounded border px-3 py-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:bg-gray-900 dark:focus-visible:ring-primary-500"
              >
                {LOCATION_TYPES.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>

            {!editing && (
              <div className="flex flex-col">
                <label
                  htmlFor="legalEntityId"
                  className="mb-1 text-xs text-gray-600 dark:text-gray-400"
                >
                  Pravni subjekt
                </label>
                <select
                  id="legalEntityId"
                  name="legalEntityId"
                  required
                  defaultValue={legalEntities.find((entity) => entity.isDefault)?.id ?? ''}
                  className="min-h-11 rounded border px-3 py-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:bg-gray-900 dark:focus-visible:ring-primary-500"
                >
                  <option value="">Odaberite pravni subjekt</option>
                  {legalEntities.map((entity) => (
                    <option key={entity.id} value={entity.id}>
                      {entity.name}
                      {entity.isDefault ? ' (zadani)' : ''}
                    </option>
                  ))}
                </select>
                {legalEntitiesQuery.isError && (
                  <QueryErrorNotice error={legalEntitiesQuery.error}>
                    <span role="alert" className="mt-1 text-xs text-red-700 dark:text-red-400">
                      Nije moguće učitati pravne subjekte.
                    </span>
                  </QueryErrorNotice>
                )}
                {!legalEntitiesQuery.isLoading &&
                  !legalEntitiesQuery.isError &&
                  legalEntities.length === 0 && (
                    <span className="mt-1 text-xs text-gray-600 dark:text-gray-400">
                      Nema pravnih subjekata — lokaciju nije moguće kreirati bez njega.
                    </span>
                  )}
              </div>
            )}

            <div className="flex flex-col">
              <label htmlFor="street" className="mb-1 text-xs text-gray-600 dark:text-gray-400">
                Ulica i broj
              </label>
              <input
                id="street"
                name="street"
                defaultValue={(editing?.address?.street as string) ?? ''}
                className="min-h-11 rounded border px-3 py-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:bg-gray-900 dark:focus-visible:ring-primary-500"
              />
            </div>
            <div className="flex flex-col">
              <label htmlFor="city" className="mb-1 text-xs text-gray-600 dark:text-gray-400">
                Grad
              </label>
              <input
                id="city"
                name="city"
                defaultValue={(editing?.address?.city as string) ?? ''}
                className="min-h-11 rounded border px-3 py-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:bg-gray-900 dark:focus-visible:ring-primary-500"
              />
            </div>
            <div className="flex flex-col">
              <label htmlFor="postalCode" className="mb-1 text-xs text-gray-600 dark:text-gray-400">
                Poštanski broj
              </label>
              <input
                id="postalCode"
                name="postalCode"
                defaultValue={(editing?.address?.postalCode as string) ?? ''}
                className="min-h-11 rounded border px-3 py-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:bg-gray-900 dark:focus-visible:ring-primary-500"
              />
            </div>
            <div className="flex flex-col">
              <label htmlFor="country" className="mb-1 text-xs text-gray-600 dark:text-gray-400">
                Država
              </label>
              <input
                id="country"
                name="country"
                defaultValue={(editing?.address?.country as string) ?? ''}
                className="min-h-11 rounded border px-3 py-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:bg-gray-900 dark:focus-visible:ring-primary-500"
              />
            </div>
            <div className="flex flex-col">
              <label htmlFor="timezone" className="mb-1 text-xs text-gray-600 dark:text-gray-400">
                Vremenska zona
              </label>
              <input
                id="timezone"
                name="timezone"
                defaultValue={editing?.timezone ?? 'Europe/Belgrade'}
                className="min-h-11 rounded border px-3 py-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:bg-gray-900 dark:focus-visible:ring-primary-500"
              />
            </div>
            <div className="flex flex-col">
              <label htmlFor="currency" className="mb-1 text-xs text-gray-600 dark:text-gray-400">
                Valuta
              </label>
              <input
                id="currency"
                name="currency"
                maxLength={3}
                defaultValue={editing?.currency ?? 'RSD'}
                className="min-h-11 rounded border px-3 py-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:bg-gray-900 dark:focus-visible:ring-primary-500"
              />
            </div>

            <div className="md:col-span-2">
              <button type="submit" disabled={saving} className="btn-primary">
                {saving ? 'Čuvanje…' : editing ? 'Sačuvaj izmene' : 'Kreiraj lokaciju'}
              </button>
            </div>
          </form>
        </WriteLock>
      )}

      <div className="overflow-x-auto admin-card">
        {locationsQuery.isLoading ? (
          <p role="status" className="p-6 text-center text-gray-600 dark:text-gray-400">
            Učitavanje…
          </p>
        ) : locationsQuery.isError ? (
          <QueryErrorNotice error={locationsQuery.error}>
            <p role="alert" className="p-6 text-center text-red-700 dark:text-red-400">
              Nije moguće učitati lokacije
              {locationsQuery.error instanceof Error ? `: ${locationsQuery.error.message}` : '.'}
            </p>
          </QueryErrorNotice>
        ) : locations.length === 0 ? (
          <p className="p-6 text-center text-gray-600 dark:text-gray-400">
            {canManage ? 'Nema lokacija. Dodajte prvu lokaciju.' : 'Nema lokacija.'}
          </p>
        ) : (
          <table className="min-w-full text-left text-sm">
            <caption className="sr-only">Popis lokacija</caption>
            <thead className="border-b border-gray-200 text-gray-600 dark:border-gray-700 dark:text-gray-400">
              <tr>
                <th scope="col" className="px-4 py-3">
                  Naziv
                </th>
                <th scope="col" className="px-4 py-3">
                  Kod
                </th>
                <th scope="col" className="px-4 py-3">
                  Tip
                </th>
                <th scope="col" className="px-4 py-3">
                  Adresa
                </th>
                <th scope="col" className="px-4 py-3">
                  Valuta
                </th>
                <th scope="col" className="px-4 py-3">
                  Status
                </th>
                {canManage && (
                  <th scope="col" className="px-4 py-3 text-right">
                    Akcije
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {locations.map((location) => (
                <tr key={location.id} className="border-b border-gray-100 dark:border-gray-700">
                  <td className="px-4 py-3 font-medium text-gray-900 dark:text-white">
                    {location.name}
                  </td>
                  <td className="px-4 py-3">{location.code}</td>
                  <td className="px-4 py-3">
                    {LOCATION_TYPES.find((option) => option.value === location.type)?.label ??
                      location.type}
                  </td>
                  <td className="px-4 py-3">{addressLine(location.address)}</td>
                  <td className="px-4 py-3">{location.currency}</td>
                  <td className="px-4 py-3">{location.isActive ? 'Aktivna' : 'Neaktivna'}</td>
                  {canManage && (
                    <td className="px-4 py-3">
                      <WriteLock>
                        <div className="flex justify-end gap-3">
                          <button
                            type="button"
                            aria-label={`Uredi lokaciju ${location.name}`}
                            className="min-h-11 rounded px-1 text-primary-700 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:text-primary-400 dark:focus-visible:ring-primary-500"
                            onClick={() => {
                              setEditing(location);
                              setError(null);
                              setShowForm(true);
                            }}
                          >
                            Uredi
                          </button>
                          <button
                            type="button"
                            aria-label={`${location.isActive ? 'Deaktiviraj' : 'Aktiviraj'} lokaciju ${location.name}`}
                            className="min-h-11 rounded px-1 text-red-700 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-red-600 dark:text-red-400"
                            onClick={() => onToggleActive(location)}
                          >
                            {location.isActive ? 'Deaktiviraj' : 'Aktiviraj'}
                          </button>
                        </div>
                      </WriteLock>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
