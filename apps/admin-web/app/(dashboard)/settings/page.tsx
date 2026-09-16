'use client';

import { FormEvent, useMemo, useState } from 'react';
import { useAuthStore } from '@/stores/auth-store';
import {
  useSetTenantModuleEnabled,
  useTenant,
  useUpdateTenant,
  useLocations,
  useDeliverySettings,
  useUpsertDeliverySettings,
} from '@/hooks';
import { PERMISSIONS } from '@/lib/permissions';
import { usePermission } from '@/components/PermissionGate';
import type { DeliverySettings } from '@/types';

/**
 * Modules a tenant's own admin is allowed to switch off locally, i.e. every
 * entry in the module registry (packages/module-registry/src/registry.ts) with
 * `tenant_toggle_allowed: true`. The registry is not a dependency of this app,
 * so the list is mirrored here; `tenancy`, `modules`, `subscription`,
 * `fiscalization` and `audit` are deliberately absent because the registry
 * forbids tenant-level toggling of those.
 */
const TENANT_TOGGLEABLE_MODULES: { key: string; name: string; warning?: string }[] = [
  {
    key: 'identity',
    name: 'Identitet i pristup',
    warning: 'Gašenjem ovog modula onemogućuje se prijava zaposlenika (uključujući vašu).',
  },
  { key: 'devices', name: 'Uređaji' },
  { key: 'catalog', name: 'Meni i katalog' },
  { key: 'orders', name: 'Narudžbe' },
  { key: 'payments', name: 'Plaćanja' },
  { key: 'cash', name: 'Blagajna' },
  { key: 'receipts', name: 'Računi' },
  { key: 'production', name: 'Kuhinjska priprema' },
  { key: 'inventory', name: 'Zalihe' },
  { key: 'procurement', name: 'Nabava' },
  { key: 'analytics', name: 'Analitika i izvještaji' },
  { key: 'notifications', name: 'Obavijesti' },
  { key: 'delivery', name: 'Dostava (Wolt/Glovo)' },
];

export default function SettingsPage() {
  const canManageSettings = usePermission(PERMISSIONS.SETTINGS_MANAGE);
  const canManageModules = usePermission(PERMISSIONS.TENANCY_MODULES_MANAGE);
  const permissionsLoaded = useAuthStore((s) => s.permissionsLoaded);

  if (!permissionsLoaded && !canManageSettings && !canManageModules) {
    return (
      <p role="status" className="py-8 text-center text-gray-500 dark:text-gray-400">
        Provjera ovlaštenja…
      </p>
    );
  }

  return (
    <div>
      <h1 className="mb-6 text-2xl font-bold admin-heading">Postavke</h1>
      <TenantProfileSection canEdit={canManageSettings} />
      {canManageModules ? (
        <ModuleTogglesSection />
      ) : (
        <section className="mt-6 admin-card p-6">
          <h2 className="mb-2 text-lg font-semibold text-gray-900 dark:text-white">Moduli</h2>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            Za upravljanje modulima potrebno je ovlaštenje <code>tenancy.modules.manage</code>.
          </p>
        </section>
      )}
      {canManageSettings && <DeliverySettingsSection />}
    </div>
  );
}

/** GET /tenants/:id is open to any authenticated caller; PUT needs `settings.manage`. */
function TenantProfileSection({ canEdit }: { canEdit: boolean }) {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const tenantQuery = useTenant(tenantId, { enabled: Boolean(tenantId) });
  const updateTenant = useUpdateTenant();
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const tenant = tenantQuery.data;

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setSaved(false);
    const name = String(new FormData(event.currentTarget).get('name') ?? '').trim();
    if (!name) {
      setError('Naziv je obavezan.');
      return;
    }
    try {
      // UpdateTenantDto exposes only name / branding / status — `slug` is
      // immutable through this endpoint.
      await updateTenant.mutateAsync({ id: tenantId, data: { name } });
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Spremanje nije uspjelo.');
    }
  }

  return (
    <section
      className="admin-card p-6"
      aria-label="Podaci o organizaciji"
    >
      <h2 className="mb-4 text-lg font-semibold text-gray-900 dark:text-white">Organizacija</h2>

      {tenantQuery.isLoading ? (
        <p role="status" className="py-4 text-center text-gray-500">
          Učitavanje…
        </p>
      ) : tenantQuery.isError ? (
        <p role="alert" className="py-4 text-center text-red-600">
          Nije moguće učitati podatke o organizaciji
          {tenantQuery.error instanceof Error ? `: ${tenantQuery.error.message}` : '.'}
        </p>
      ) : !tenant ? (
        <p className="py-4 text-center text-gray-500">Nema podataka o organizaciji.</p>
      ) : (
        <form onSubmit={onSubmit} className="grid gap-4 md:grid-cols-2">
          <div className="flex flex-col">
            <label htmlFor="tenant-name" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
              Naziv
            </label>
            <input
              id="tenant-name"
              name="name"
              defaultValue={tenant.name}
              disabled={!canEdit}
              required
              className="rounded border px-3 py-2 disabled:bg-gray-100 dark:border-gray-600 dark:bg-gray-900 dark:disabled:bg-gray-700"
            />
          </div>
          <div className="flex flex-col">
            <label htmlFor="tenant-slug" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
              Slug (nepromjenjiv)
            </label>
            <input
              id="tenant-slug"
              value={tenant.slug}
              readOnly
              className="rounded border bg-gray-100 px-3 py-2 dark:border-gray-600 dark:bg-gray-700"
            />
          </div>
          <p className="text-sm text-gray-500 dark:text-gray-400 md:col-span-2">
            Status: <strong>{tenant.status === 'active' ? 'Aktivna' : 'Suspendirana'}</strong>
          </p>

          {error && (
            <p role="alert" className="text-sm text-red-600 md:col-span-2">
              {error}
            </p>
          )}
          {saved && (
            <p role="status" className="text-sm text-green-600 md:col-span-2">
              Spremljeno.
            </p>
          )}

          {canEdit ? (
            <div className="md:col-span-2">
              <button
                type="submit"
                disabled={updateTenant.isPending}
                className="btn-primary"
              >
                {updateTenant.isPending ? 'Spremanje…' : 'Spremi'}
              </button>
            </div>
          ) : (
            <p className="text-sm text-gray-500 dark:text-gray-400 md:col-span-2">
              Za izmjenu je potrebno ovlaštenje <code>settings.manage</code>.
            </p>
          )}
        </form>
      )}
    </section>
  );
}

/**
 * PATCH /modules/:moduleKey (LOCAL TENANT DISABLE tier).
 *
 * cloud-api ships no GET for `tenant_module_settings`, so the current on/off
 * state of each module cannot be read back — this section therefore presents
 * two explicit actions per module instead of a checkbox that would have to
 * guess (and display) a state it does not know.
 */
function ModuleTogglesSection() {
  const setModuleEnabled = useSetTenantModuleEnabled();
  const [error, setError] = useState<string | null>(null);
  const [lastChange, setLastChange] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);

  async function apply(moduleKey: string, name: string, enabled: boolean, warning?: string) {
    const question = enabled
      ? `Ponovno uključiti modul "${name}" za cijelu organizaciju?`
      : `Isključiti modul "${name}" za cijelu organizaciju?${warning ? `\n\n${warning}` : ''}`;
    if (!confirm(question)) return;

    setError(null);
    setLastChange(null);
    setPendingKey(moduleKey);
    try {
      await setModuleEnabled.mutateAsync({ moduleKey, data: { enabled, reason: 'admin-web' } });
      setLastChange(`Modul "${name}" je ${enabled ? 'uključen' : 'isključen'}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Promjena modula nije uspjela.');
    } finally {
      setPendingKey(null);
    }
  }

  return (
    <section className="mt-6 admin-card p-6" aria-label="Moduli">
      <h2 className="mb-2 text-lg font-semibold text-gray-900 dark:text-white">Moduli</h2>
      <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">
        Ovdje možete dobrovoljno isključiti modul koji vaš paket omogućuje. Ova postavka nikada ne
        može nadjačati ograničenja paketa ni odluku središnjeg administratora. Trenutno stanje nije
        prikazano jer ga poslužitelj ne izlaže putem API-ja.
      </p>

      {error && (
        <p role="alert" className="mb-3 text-sm text-red-600">
          {error}
        </p>
      )}
      {lastChange && (
        <p role="status" className="mb-3 text-sm text-green-600">
          {lastChange}
        </p>
      )}

      <ul className="divide-y divide-gray-100 dark:divide-gray-700" role="list">
        {TENANT_TOGGLEABLE_MODULES.map((module) => (
          <li key={module.key} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div>
              <p className="text-sm font-medium text-gray-900 dark:text-white">{module.name}</p>
              <p className="text-xs text-gray-500 dark:text-gray-400">{module.key}</p>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={pendingKey === module.key}
                onClick={() => apply(module.key, module.name, true)}
                className="rounded border border-gray-300 px-3 py-1.5 text-sm text-primary-600 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 dark:border-gray-600"
                aria-label={`Uključi modul ${module.name}`}
              >
                Uključi
              </button>
              <button
                type="button"
                disabled={pendingKey === module.key}
                onClick={() => apply(module.key, module.name, false, module.warning)}
                className="rounded border border-red-300 px-3 py-1.5 text-sm text-red-600 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
                aria-label={`Isključi modul ${module.name}`}
              >
                Isključi
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Dostava (Wolt/Glovo)
// ---------------------------------------------------------------------------

const PLATFORMS: { key: 'wolt' | 'glovo'; name: string }[] = [
  { key: 'wolt', name: 'Wolt' },
  { key: 'glovo', name: 'Glovo' },
];

/**
 * PUT /delivery/settings — `settings.manage`. Secrets (apiKey/webhookSecret)
 * su write-only: server ih nikad ne vraća, samo hasApiKey/hasWebhookSecret
 * boolean. Polja za unos su uvijek prazna; prazan string briše sačuvanu
 * vrijednost, a izostavljeno polje je ostavlja netaknutom.
 */
function DeliverySettingsSection() {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const locationsQuery = useLocations(tenantId, { activeOnly: true }, { enabled: Boolean(tenantId) });
  const locations = locationsQuery.data ?? [];

  const [locationId, setLocationId] = useState<string>('');
  const activeLocationId = locationId || locations[0]?.id || '';

  const settingsQuery = useDeliverySettings({ enabled: true });

  const settingsForLocation = useMemo(
    () => (settingsQuery.data ?? []).filter((s) => s.locationId === activeLocationId),
    [settingsQuery.data, activeLocationId]
  );

  return (
    <section className="mt-6 admin-card p-6" aria-label="Dostava">
      <h2 className="mb-2 text-lg font-semibold text-gray-900 dark:text-white">
        Dostava (Wolt/Glovo)
      </h2>
      <p className="mb-1 text-sm text-gray-500 dark:text-gray-400">
        Unesite ovde API ključ i webhook secret koje dobijete od Wolt/Glovo partner portala kada se
        prijavite kao njihov partner restoran. Sistem ih čuva enkriptovano — jednom sačuvani, ovi
        podaci se više nigdje ne prikazuju u cijelosti, samo oznaka da su podešeni.
      </p>
      <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">
        Webhook URL koji treba dati Wolt/Glovo timu je adresa vašeg cloud-api servera + <code>
        /api/v1/delivery/wolt/webhook</code> (za Wolt) odnosno <code>/api/v1/delivery/glovo/webhook</code>{' '}
        (za Glovo).
      </p>

      {locations.length > 1 && (
        <div className="mb-4 flex flex-col">
          <label htmlFor="delivery-location" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
            Lokacija
          </label>
          <select
            id="delivery-location"
            value={activeLocationId}
            onChange={(e) => setLocationId(e.target.value)}
            className="max-w-xs rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
          >
            {locations.map((loc) => (
              <option key={loc.id} value={loc.id}>
                {loc.name}
              </option>
            ))}
          </select>
        </div>
      )}

      {locationsQuery.isLoading ? (
        <p role="status" className="py-4 text-center text-sm text-gray-500">
          Učitavanje…
        </p>
      ) : !activeLocationId ? (
        <p className="py-4 text-center text-sm text-gray-500">Nema lokacija.</p>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {PLATFORMS.map((platform) => (
            <DeliveryPlatformForm
              key={platform.key}
              locationId={activeLocationId}
              platform={platform.key}
              platformName={platform.name}
              existing={settingsForLocation.find((s) => s.platform === platform.key)}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function DeliveryPlatformForm({
  locationId,
  platform,
  platformName,
  existing,
}: {
  locationId: string;
  platform: 'wolt' | 'glovo';
  platformName: string;
  existing: DeliverySettings | undefined;
}) {
  const upsert = useUpsertDeliverySettings();
  const [enabled, setEnabled] = useState(existing?.enabled ?? false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // React nulls out event.currentTarget by the time an async handler resumes after an
    // await (the SyntheticEvent is pooled/released as soon as this handler returns
    // control) -- capture the real DOM element up front, not through the event, or the
    // post-save field reset below throws "Cannot read properties of null" every time.
    const formEl = event.currentTarget;
    setError(null);
    setSaved(false);
    const form = new FormData(formEl);
    const externalVenueId = String(form.get('externalVenueId') ?? '').trim();
    const apiKey = String(form.get('apiKey') ?? '');
    const webhookSecret = String(form.get('webhookSecret') ?? '');

    try {
      await upsert.mutateAsync({
        locationId,
        platform,
        enabled,
        // Prazno polje ostavljamo neposlatim (ne mijenja se); apiKey/webhookSecret
        // se šalju samo ako je korisnik nešto upisao, jer prazan string BRIŠE
        // sačuvanu vrijednost na serveru.
        externalVenueId: externalVenueId || undefined,
        ...(apiKey ? { apiKey } : {}),
        ...(webhookSecret ? { webhookSecret } : {}),
      });
      setSaved(true);
      // Sekretna polja se prazne nakon uspješnog spremanja -- vrijednost je već
      // poslana, a nikad se ne prikazuje natrag.
      const apiKeyInput = formEl.elements.namedItem('apiKey') as HTMLInputElement | null;
      const webhookInput = formEl.elements.namedItem('webhookSecret') as HTMLInputElement | null;
      if (apiKeyInput) apiKeyInput.value = '';
      if (webhookInput) webhookInput.value = '';
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Spremanje nije uspjelo.');
    }
  }

  return (
    <form
      onSubmit={onSubmit}
      className="rounded-xl border border-gray-200 p-4 dark:border-gray-700"
      aria-label={`Podešavanja za ${platformName}`}
    >
      <div className="mb-3 flex items-center justify-between">
        <h3 className="font-medium text-gray-900 dark:text-white">{platformName}</h3>
        <label className="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            className="h-4 w-4 rounded"
          />
          Uključeno
        </label>
      </div>

      <div className="grid gap-3">
        <div className="flex flex-col">
          <label
            htmlFor={`${platform}-venue`}
            className="mb-1 text-xs text-gray-500 dark:text-gray-400"
          >
            Venue/Store ID
          </label>
          <input
            id={`${platform}-venue`}
            name="externalVenueId"
            defaultValue={existing?.externalVenueId ?? ''}
            className="rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
          />
        </div>
        <div className="flex flex-col">
          <label
            htmlFor={`${platform}-apikey`}
            className="mb-1 text-xs text-gray-500 dark:text-gray-400"
          >
            API ključ
          </label>
          <input
            id={`${platform}-apikey`}
            name="apiKey"
            type="password"
            autoComplete="new-password"
            placeholder={
              existing?.hasApiKey
                ? '•••••••• (već podešeno, ostavi prazno da zadržiš)'
                : 'Unesite API ključ'
            }
            className="rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
          />
          <span className="mt-1 text-xs text-gray-400">
            {existing?.hasApiKey ? 'Podešeno ✓' : 'Nije podešeno'}
          </span>
        </div>
        <div className="flex flex-col">
          <label
            htmlFor={`${platform}-webhook`}
            className="mb-1 text-xs text-gray-500 dark:text-gray-400"
          >
            Webhook secret
          </label>
          <input
            id={`${platform}-webhook`}
            name="webhookSecret"
            type="password"
            autoComplete="new-password"
            placeholder={
              existing?.hasWebhookSecret
                ? '•••••••• (već podešeno, ostavi prazno da zadržiš)'
                : 'Unesite webhook secret'
            }
            className="rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
          />
          <span className="mt-1 text-xs text-gray-400">
            {existing?.hasWebhookSecret ? 'Podešeno ✓' : 'Nije podešeno'}
          </span>
        </div>
      </div>

      {error && (
        <p role="alert" className="mt-3 text-sm text-red-600">
          {error}
        </p>
      )}
      {saved && (
        <p role="status" className="mt-3 text-sm text-green-600">
          Spremljeno.
        </p>
      )}

      <div className="mt-4">
        <button type="submit" disabled={upsert.isPending} className="btn-primary press">
          {upsert.isPending ? 'Čuvanje…' : 'Sačuvaj'}
        </button>
      </div>
    </form>
  );
}
