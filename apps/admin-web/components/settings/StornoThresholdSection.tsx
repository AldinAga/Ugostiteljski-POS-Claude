'use client';

import { FormEvent, useState } from 'react';
import { QueryErrorNotice } from '@/components/QueryErrorNotice';
import { useAuthStore } from '@/stores/auth-store';
import { useLocations } from '@/hooks';
import { useSaveStornoThreshold, useStornoThreshold } from '@/hooks/useStornoThreshold';
import { useAnyPermission } from '@/components/PermissionGate';
import {
  STORNO_THRESHOLD_MANAGE_KEYS,
  describeStornoError,
  formatDinars,
  minorToInputText,
  parseDinarsToMinor,
  thresholdStatus,
} from '@/lib/stornoThreshold';
import type { StornoThreshold } from '@/types/storno';
import { WriteLock } from '@/components/licence/WriteLock';
import { useLicenceLocked } from '@/hooks/useLicenceLocked';

/**
 * Lives in Postavke (not on the location record): the threshold is a fiscal/till
 * policy that needs its own permission, module gate and "applied on till" status,
 * and Postavke already hosts per-location sections (Dostava) with a location picker.
 */
export function StornoThresholdSection() {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const locationsQuery = useLocations(
    tenantId,
    { activeOnly: true },
    { enabled: Boolean(tenantId) }
  );
  const locations = locationsQuery.data ?? [];
  const [picked, setPicked] = useState('');
  const locationId = picked || locations[0]?.id || '';
  const query = useStornoThreshold(locationId);

  return (
    <section className="mt-6 admin-card p-6" aria-label="Prag storna">
      <h2 className="mb-1 text-lg font-semibold text-gray-900 dark:text-white">
        Prag storna (PIN šefa)
      </h2>
      <p className="mb-4 text-sm text-gray-600 dark:text-gray-300">
        Storno iznad ovog iznosa na kasi traži PIN šefa. Prag 0 znači da SVAKI storno traži šefa.
      </p>

      {locations.length > 1 && (
        <div className="mb-4 flex flex-col">
          <label
            htmlFor="storno-location"
            className="mb-1 text-xs text-gray-600 dark:text-gray-300"
          >
            Lokacija
          </label>
          <select
            id="storno-location"
            value={locationId}
            onChange={(e) => setPicked(e.target.value)}
            className="min-h-11 max-w-xs rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
          >
            {locations.map((loc) => (
              <option key={loc.id} value={loc.id}>
                {loc.name}
              </option>
            ))}
          </select>
        </div>
      )}

      {locationsQuery.isLoading || (locationId && query.isLoading) ? (
        <p role="status" className="py-4 text-sm text-gray-600 dark:text-gray-300">
          Učitavanje…
        </p>
      ) : !locationId ? (
        <p className="py-4 text-sm text-gray-600 dark:text-gray-300">Nema lokacija.</p>
      ) : query.isError ? (
        <QueryErrorNotice error={query.error}>
          <p role="alert" className="text-sm text-red-700 dark:text-red-400">
            {describeStornoError(query.error)}
          </p>
        </QueryErrorNotice>
      ) : query.data ? (
        <ThresholdForm key={locationId} data={query.data} />
      ) : null}
    </section>
  );
}

/** 0 is a real applied value; only null means unknown (or nothing pulled yet). */
function tillValue(data: StornoThreshold): string {
  if (typeof data.appliedThresholdMinor === 'number')
    return formatDinars(data.appliedThresholdMinor);
  return (data.appliedVersion ?? 0) > 0 ? 'nepoznato' : 'nije podešeno';
}

function StatusLine({ data }: { data: StornoThreshold }) {
  const status = thresholdStatus(data);
  const requested = formatDinars(data.thresholdMinor);
  if (status === 'default') {
    return <p>Nije podešeno: svaki storno traži šefa.</p>;
  }
  const applied = status === 'applied';
  return (
    <>
      <p>
        Tražena vrednost: <strong>{requested}</strong>
      </p>
      <p
        className={
          applied ? 'text-green-700 dark:text-green-400' : 'text-amber-700 dark:text-amber-400'
        }
      >
        {applied ? 'Primenjeno na kasi.' : 'Čeka kasu. Prikaz se osvežava sam čim kasa potvrdi.'}
      </p>
      <p className="text-gray-600 dark:text-gray-300">Na kasi trenutno: {tillValue(data)}</p>
    </>
  );
}

function ThresholdForm({ data }: { data: StornoThreshold }) {
  const canEdit = useAnyPermission(STORNO_THRESHOLD_MANAGE_KEYS);
  // The reason is printed once at the top of the settings page; here the controls are only switched off.
  const locked = useLicenceLocked();
  const save = useSaveStornoThreshold();
  const [text, setText] = useState(minorToInputText(data.thresholdMinor));
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const parsed = parseDinarsToMinor(text);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    try {
      const saved = await save.mutateAsync({
        locationId: data.locationId,
        thresholdMinor: parsed.minor,
      });
      setText(minorToInputText(saved.thresholdMinor));
    } catch (err) {
      setError(describeStornoError(err));
    }
  }

  return (
    <form onSubmit={onSubmit} noValidate className="grid gap-3">
      <div role="status" className="space-y-1 text-sm text-gray-800 dark:text-gray-100">
        <StatusLine data={data} />
      </div>

      <div className="flex flex-col">
        <label htmlFor="storno-threshold" className="mb-1 text-xs text-gray-600 dark:text-gray-300">
          Prag u dinarima (din.)
        </label>
        <input
          id="storno-threshold"
          inputMode="decimal"
          value={text}
          onChange={(e) => setText(e.target.value)}
          readOnly={!canEdit || locked}
          aria-describedby={
            error ? 'storno-threshold-error storno-threshold-hint' : 'storno-threshold-hint'
          }
          aria-invalid={error ? true : undefined}
          className="min-h-11 max-w-xs rounded border px-3 py-2 text-sm read-only:bg-gray-100 dark:border-gray-600 dark:bg-gray-900 dark:text-white dark:read-only:bg-gray-800"
        />
        <span id="storno-threshold-hint" className="mt-1 text-xs text-gray-600 dark:text-gray-300">
          Primer: 1.500,00. Prag 0 znači da svaki storno traži šefa.
        </span>
      </div>

      {error && (
        <p
          id="storno-threshold-error"
          role="alert"
          className="text-sm text-red-700 dark:text-red-400"
        >
          {error}
        </p>
      )}

      {canEdit ? (
        <WriteLock>
          <div>
            <button type="submit" disabled={save.isPending} className="btn-primary min-h-11">
              {save.isPending ? 'Slanje…' : 'Sačuvaj prag'}
            </button>
          </div>
        </WriteLock>
      ) : (
        <p className="text-sm text-gray-600 dark:text-gray-300">
          Za izmenu je potrebno ovlašćenje <code>settings.manage</code>.
        </p>
      )}
    </form>
  );
}
