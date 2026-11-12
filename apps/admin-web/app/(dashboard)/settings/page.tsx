'use client';

import { FormEvent, useMemo, useRef, useState } from 'react';
import { useAuthStore } from '@/stores/auth-store';
import {
  useSetTenantModuleEnabled,
  useTenant,
  useUpdateTenant,
  useLocations,
  useDeliverySettings,
  useUpsertDeliverySettings,
  useUploadTenantLogo,
  useUploadTenantBackground,
  useWebhookEndpoints,
  useCreateWebhookEndpoint,
  useUpdateWebhookEndpoint,
  useDeleteWebhookEndpoint,
} from '@/hooks';
import { PERMISSIONS } from '@/lib/permissions';
import { usePermission } from '@/components/PermissionGate';
import type { DeliverySettings, WebhookEndpoint } from '@/types';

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
  const canManageWebhooks = usePermission(PERMISSIONS.NOTIFICATIONS_RULES_MANAGE);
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
      <BrandingSection canEdit={canManageSettings} />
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
      {canManageWebhooks && <WebhookEndpointsSection />}
    </div>
  );
}

/**
 * GET /tenants/:id needs no permission but only answers for the caller's own
 * tenant (any other id is 403); PUT needs `settings.manage`.
 */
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
    <section className="admin-card p-6" aria-label="Podaci o organizaciji">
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
              <button type="submit" disabled={updateTenant.isPending} className="btn-primary">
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

// ---------------------------------------------------------------------------
// Brendiranje (logo, akcentna boja, pozadina u guest-web meniju)
// ---------------------------------------------------------------------------

// Saffron: the guest menu's own default accent. Display only (picker starting value and the
// "podrazumijevana" label); it is never saved -- primaryColor is written solely by onChange.
const DEFAULT_ACCENT = '#f5a524';

/**
 * PUT /tenants/:id REPLACES the whole `branding` jsonb column (TenantService.update, no
 * merge) — every save here must therefore send the FULL branding object, spreading the
 * tenant's existing branding first, not just the one field being changed. Logo/background
 * uploads go through their own dedicated endpoints (POST .../branding/logo|background),
 * which DO merge server-side (TenantService.uploadBrandingLogo/-Background) — only the
 * accent colour goes through the general PUT.
 */
function BrandingSection({ canEdit }: { canEdit: boolean }) {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const tenantQuery = useTenant(tenantId, { enabled: Boolean(tenantId) });
  const updateTenant = useUpdateTenant();
  const uploadLogo = useUploadTenantLogo();
  const uploadBackground = useUploadTenantBackground();

  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const tenant = tenantQuery.data;
  const branding = (tenant?.branding ?? {}) as {
    logoUrl?: string;
    primaryColor?: string;
    backgroundImageUrl?: string;
  };

  async function handleLogoChange(file: File | undefined) {
    if (!file || !tenantId) return;
    setError(null);
    try {
      await uploadLogo.mutateAsync({ tenantId, file });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Otpremanje loga nije uspjelo.');
    }
  }

  async function handleBackgroundChange(file: File | undefined) {
    if (!file || !tenantId) return;
    setError(null);
    try {
      await uploadBackground.mutateAsync({ tenantId, file });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Otpremanje pozadine nije uspjelo.');
    }
  }

  async function handleColorChange(color: string) {
    if (!tenantId) return;
    setError(null);
    setSaved(false);
    try {
      // Spread the EXISTING branding object first -- see the function doc comment above.
      await updateTenant.mutateAsync({
        id: tenantId,
        data: { branding: { ...branding, primaryColor: color } },
      });
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Spremanje boje nije uspjelo.');
    }
  }

  if (tenantQuery.isLoading || !tenant) return null;

  return (
    <section className="mt-6 admin-card p-6" aria-label="Brendiranje">
      <h2 className="mb-1 text-lg font-semibold text-gray-900 dark:text-white">
        Brendiranje restorana
      </h2>
      <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">
        Vaš logo, boja i naslovna fotografija prikazuju se gostu u meniju kojeg otvara skeniranjem
        QR koda, kao i ovdje u Upravljanju lokalom.
      </p>

      <div className="grid gap-6 sm:grid-cols-2">
        <div>
          <p className="mb-2 text-xs text-gray-500 dark:text-gray-400">Logo</p>
          <label
            className={`group relative flex h-24 w-24 items-center justify-center overflow-hidden rounded-2xl bg-gradient-to-br from-gray-100 to-gray-200 ring-1 ring-gray-200 dark:from-gray-700 dark:to-gray-900 dark:ring-gray-700 ${canEdit ? 'cursor-pointer' : ''}`}
          >
            {branding.logoUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={branding.logoUrl}
                alt="Logo restorana"
                className="h-full w-full object-cover"
              />
            ) : (
              <span className="text-xs text-gray-400">Nema loga</span>
            )}
            {canEdit && (
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp,image/svg+xml"
                className="hidden"
                onChange={(e) => handleLogoChange(e.target.files?.[0])}
              />
            )}
          </label>
          {uploadLogo.isPending && <p className="mt-2 text-xs text-gray-500">Otpremanje…</p>}
        </div>

        <div>
          <p className="mb-2 text-xs text-gray-500 dark:text-gray-400">
            Naslovna fotografija (guest-web meni)
          </p>
          <label
            className={`group relative flex aspect-[16/9] w-full items-center justify-center overflow-hidden rounded-xl bg-gradient-to-br from-gray-100 to-gray-200 ring-1 ring-gray-200 dark:from-gray-700 dark:to-gray-900 dark:ring-gray-700 ${canEdit ? 'cursor-pointer' : ''}`}
          >
            {branding.backgroundImageUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={branding.backgroundImageUrl}
                alt="Naslovna fotografija"
                className="h-full w-full object-cover"
              />
            ) : (
              <span className="text-xs text-gray-400">Nema fotografije</span>
            )}
            {canEdit && (
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={(e) => handleBackgroundChange(e.target.files?.[0])}
              />
            )}
          </label>
          {uploadBackground.isPending && <p className="mt-2 text-xs text-gray-500">Otpremanje…</p>}
        </div>
      </div>

      <div className="mt-6 flex items-center gap-3">
        <label htmlFor="tenant-accent-color" className="text-xs text-gray-500 dark:text-gray-400">
          Akcentna boja
        </label>
        <input
          id="tenant-accent-color"
          type="color"
          disabled={!canEdit}
          defaultValue={branding.primaryColor ?? DEFAULT_ACCENT}
          onChange={(e) => handleColorChange(e.target.value)}
          className="h-9 w-14 cursor-pointer rounded border disabled:cursor-not-allowed dark:border-gray-600"
        />
        <span className="text-xs text-gray-400">
          {branding.primaryColor ?? `${DEFAULT_ACCENT} (podrazumijevana)`}
        </span>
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
      {!canEdit && (
        <p className="mt-3 text-sm text-gray-500 dark:text-gray-400">
          Za izmjenu brendiranja potrebno je ovlaštenje <code>settings.manage</code>.
        </p>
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
      setError(err instanceof Error ? err.message : 'Promena modula nije uspela.');
    } finally {
      setPendingKey(null);
    }
  }

  return (
    <section className="mt-6 admin-card p-6" aria-label="Moduli">
      <h2 className="mb-2 text-lg font-semibold text-gray-900 dark:text-white">Moduli</h2>
      <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">
        Ovde možete dobrovoljno isključiti modul koji vaš paket omogućava. Ova postavka nikada ne
        može nadjačati ograničenja paketa ni odluku Centralnog admina. Trenutno stanje nije
        prikazano jer ga server ne izlaže putem API-ja.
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
                className="rounded border border-gray-300 px-3 py-1.5 text-sm text-primary-600 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:focus-visible:ring-primary-500 dark:border-gray-600"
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
  const locationsQuery = useLocations(
    tenantId,
    { activeOnly: true },
    { enabled: Boolean(tenantId) }
  );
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
        Webhook URL koji treba dati Wolt/Glovo timu je adresa vašeg cloud-api servera +{' '}
        <code>/api/v1/delivery/wolt/webhook</code> (za Wolt) odnosno{' '}
        <code>/api/v1/delivery/glovo/webhook</code> (za Glovo).
      </p>

      {locations.length > 1 && (
        <div className="mb-4 flex flex-col">
          <label
            htmlFor="delivery-location"
            className="mb-1 text-xs text-gray-500 dark:text-gray-400"
          >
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

/**
 * Outbound webhook endpoints — where cloud-api POSTs signed business events
 * (see apps/cloud-api's notification-dispatch.service.ts deliverWebhook()).
 * Only ONE enabled endpoint per tenant is actually dispatched to, so this UI
 * says so rather than implying several can run side by side. The signing
 * secret is write-only server-side (never returned by GET) — it is shown
 * here exactly once, right after create or after "regeneriši", the same
 * reveal-once pattern as device pairing codes.
 */
function WebhookEndpointsSection() {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const endpointsQuery = useWebhookEndpoints(tenantId, { enabled: Boolean(tenantId) });
  const createEndpoint = useCreateWebhookEndpoint();
  const updateEndpoint = useUpdateWebhookEndpoint();
  const deleteEndpoint = useDeleteWebhookEndpoint();

  const [formError, setFormError] = useState<string | null>(null);
  const [revealedSecret, setRevealedSecret] = useState<{ id: string; secret: string } | null>(null);
  const formRef = useRef<HTMLFormElement>(null);

  const endpoints = endpointsQuery.data ?? [];
  const enabledCount = endpoints.filter((e) => e.enabled).length;

  async function onCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);
    const data = new FormData(event.currentTarget);
    const url = String(data.get('url') ?? '').trim();
    const description = String(data.get('description') ?? '').trim();
    try {
      const created = await createEndpoint.mutateAsync({
        url,
        ...(description ? { description } : {}),
      });
      setRevealedSecret({ id: created.id, secret: created.secret });
      formRef.current?.reset();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Kreiranje nije uspjelo.');
    }
  }

  async function onToggleEnabled(endpoint: WebhookEndpoint) {
    await updateEndpoint.mutateAsync({ id: endpoint.id, data: { enabled: !endpoint.enabled } });
  }

  async function onRegenerateSecret(endpoint: WebhookEndpoint) {
    const result = await updateEndpoint.mutateAsync({
      id: endpoint.id,
      data: { regenerateSecret: true },
    });
    if ('secret' in result) {
      setRevealedSecret({ id: result.id, secret: result.secret });
    }
  }

  async function onDelete(endpoint: WebhookEndpoint) {
    if (!confirm(`Ukloniti webhook endpoint "${endpoint.url}"?`)) return;
    await deleteEndpoint.mutateAsync(endpoint.id);
    if (revealedSecret?.id === endpoint.id) setRevealedSecret(null);
  }

  return (
    <section className="mt-6 admin-card p-6" aria-label="Webhook integracije">
      <h2 className="mb-1 text-lg font-semibold text-gray-900 dark:text-white">
        Webhook integracije
      </h2>
      <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">
        Sistem šalje potpisan POST zahtjev na jedan aktivan endpoint kada se dogodi poslovni događaj
        (npr. nova narudžba). Ako imate više uključenih endpoint-a, koristi se samo prvi —
        isključite neiskorišćene da izbjegnete zabunu.
        {enabledCount > 1 && (
          <span className="ml-1 font-medium text-amber-600 dark:text-amber-400">
            Trenutno je uključeno {enabledCount} endpoint-a — samo jedan se stvarno koristi.
          </span>
        )}
      </p>

      {revealedSecret && (
        <div
          role="alert"
          className="mb-4 rounded border border-amber-400 bg-amber-50 p-4 text-sm dark:border-amber-600 dark:bg-amber-950"
        >
          <p className="mb-2 font-semibold text-amber-800 dark:text-amber-200">
            Novi potpisujući ključ (secret) — zapišite ga sada, više se neće prikazati:
          </p>
          <code className="block break-all rounded bg-white px-2 py-1.5 text-xs dark:bg-gray-900 dark:text-amber-100">
            {revealedSecret.secret}
          </code>
          <button
            type="button"
            onClick={() => setRevealedSecret(null)}
            className="mt-2 text-xs text-amber-700 underline dark:text-amber-300"
          >
            Sakrij
          </button>
        </div>
      )}

      {endpointsQuery.isLoading ? (
        <p className="py-4 text-sm text-gray-500">Učitavanje…</p>
      ) : endpoints.length === 0 ? (
        <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">Nema podešenih endpoint-a.</p>
      ) : (
        <div className="mb-6 overflow-x-auto">
          <table className="min-w-full text-left text-sm">
            <thead className="border-b border-gray-200 text-gray-500 dark:border-gray-700">
              <tr>
                <th className="px-3 py-2">URL</th>
                <th className="px-3 py-2">Opis</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Akcije</th>
              </tr>
            </thead>
            <tbody>
              {endpoints.map((endpoint) => (
                <tr key={endpoint.id} className="border-b border-gray-100 dark:border-gray-700">
                  <td className="px-3 py-2 font-mono text-xs">{endpoint.url}</td>
                  <td className="px-3 py-2 text-gray-500 dark:text-gray-400">
                    {endpoint.description ?? '—'}
                  </td>
                  <td className="px-3 py-2">
                    <button
                      type="button"
                      onClick={() => onToggleEnabled(endpoint)}
                      disabled={updateEndpoint.isPending}
                      className={`rounded px-2 py-1 text-xs font-medium ${
                        endpoint.enabled
                          ? 'bg-green-100 text-green-700 dark:bg-green-900 dark:text-green-200'
                          : 'bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400'
                      }`}
                    >
                      {endpoint.enabled ? 'Uključen' : 'Isključen'}
                    </button>
                  </td>
                  <td className="px-3 py-2 space-x-2 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => onRegenerateSecret(endpoint)}
                      disabled={updateEndpoint.isPending}
                      className="text-xs text-primary-600 hover:underline dark:text-primary-400"
                    >
                      Regeneriši secret
                    </button>
                    <button
                      type="button"
                      onClick={() => onDelete(endpoint)}
                      disabled={deleteEndpoint.isPending}
                      className="text-xs text-red-600 hover:underline dark:text-red-400"
                    >
                      Ukloni
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <form ref={formRef} onSubmit={onCreate} className="flex flex-wrap items-end gap-3">
        <div className="flex flex-1 min-w-[220px] flex-col">
          <label htmlFor="webhook-url" className="mb-1 text-xs text-gray-500 dark:text-gray-400">
            URL
          </label>
          <input
            id="webhook-url"
            name="url"
            type="url"
            required
            placeholder="https://vas-server.rs/hooks/pos"
            className="rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
          />
        </div>
        <div className="flex flex-1 min-w-[180px] flex-col">
          <label
            htmlFor="webhook-description"
            className="mb-1 text-xs text-gray-500 dark:text-gray-400"
          >
            Opis (opciono)
          </label>
          <input
            id="webhook-description"
            name="description"
            type="text"
            maxLength={255}
            placeholder="npr. ERP integracija"
            className="rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
          />
        </div>
        <button type="submit" disabled={createEndpoint.isPending} className="btn-primary press">
          {createEndpoint.isPending ? 'Dodavanje…' : 'Dodaj endpoint'}
        </button>
      </form>
      {formError && (
        <p role="alert" className="mt-3 text-sm text-red-600">
          {formError}
        </p>
      )}
    </section>
  );
}
