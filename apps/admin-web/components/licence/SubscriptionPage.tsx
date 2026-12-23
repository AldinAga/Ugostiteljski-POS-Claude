'use client';

import Link from 'next/link';
import { AlertTriangle, CheckCircle2, Info, XCircle } from 'lucide-react';
import { PageHeader } from '@/components/PageHeader';
import PermissionGate, { usePermission } from '@/components/PermissionGate';
import { useModules } from '@/hooks/useModules';
import { useLicenceStatus } from '@/hooks/useLicenceStatus';
import { LicenceExtras } from '@/components/licence/LicenceExtras';
import { useBannerDismissed } from '@/lib/licenceBannerDismiss';
import { licenceErrorText } from '@/lib/licenceError';
import { getSupportContact } from '@/lib/env';
import { PERMISSIONS } from '@/lib/permissions';
import {
  bannerFor,
  TONE_CLASS,
  daysLeft,
  formatDate,
  limitRowLabel,
  limitRows,
  periodEndLabel,
  stateExplanation,
  stateLabel,
  usageRatio,
  type LimitRow,
  supportHref,
} from '@/lib/licence';
import type { ModuleEffectiveReason, TenantModuleState } from '@/types/modules';
import type { LicenceStatus } from '@/types/licence';

const REASON: Record<ModuleEffectiveReason, string> = {
  not_in_licence: 'Nije u vašoj licenci',
  dependency_not_in_licence: 'Zavisi od modula koji nije u vašoj licenci',
  disabled_by_tenant: 'Isključeno u podešavanjima',
  dependency_disabled_by_tenant: 'Zavisi od modula koji je isključen u podešavanjima',
};

const isOn = (m: TenantModuleState) => m.effectiveState === true || m.effectiveState === 'enabled';
const isDisabledByTenant = (r: ModuleEffectiveReason | null) =>
  r === 'disabled_by_tenant' || r === 'dependency_disabled_by_tenant';

const UNAVAILABLE = 'Podaci o limitima i isteku trenutno nisu dostupni';

export default function SubscriptionPage() {
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <PageHeader
        title="Licenca"
        description="Stanje licence, iskorišćenost i moduli koje vaš lokal koristi."
      />
      <PermissionGate
        permission={PERMISSIONS.TENANCY_MODULES_MANAGE}
        fallback={
          <p role="status" className="text-sm text-gray-700 dark:text-gray-300">
            Ovu stranicu vidi samo vlasnik lokala.
          </p>
        }
      >
        <LicenceSection />
        <ModulesList />
        <SupportLink />
      </PermissionGate>
    </div>
  );
}

function SupportLink() {
  const href = supportHref(getSupportContact());
  if (!href) return null;
  return (
    <a
      href={href}
      className="inline-flex min-h-11 items-center rounded-lg border border-gray-300 px-4 text-sm font-medium text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:text-gray-100"
    >
      Kontakt podrška
    </a>
  );
}

function Unavailable() {
  return (
    <p
      role="status"
      className="flex items-start gap-2 rounded-lg border border-gray-200 p-4 text-sm text-gray-800 dark:border-gray-700 dark:text-gray-200"
    >
      <Info className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
      {UNAVAILABLE}.
    </p>
  );
}

function LicenceSection() {
  const q = useLicenceStatus();
  if (q.isLoading) {
    return (
      <p role="status" className="text-sm text-gray-700 dark:text-gray-300">
        Učitavanje stanja licence…
      </p>
    );
  }
  if (q.isError) {
    const status = (q.error as { status?: number }).status;
    if (status === 404 || status === 403) return <Unavailable />;
    return (
      <p role="alert" className="text-sm text-red-700 dark:text-red-300">
        Ne možemo da proverimo licencu. Proverite vezu i pokušajte ponovo.{' '}
        <button
          type="button"
          onClick={() => q.refetch()}
          className="min-h-11 underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600"
        >
          Pokušaj ponovo
        </button>
      </p>
    );
  }
  if (!q.data) return <Unavailable />;
  return (
    <>
      <LicenceCard status={q.data} />
      <LicenceExtras status={q.data} refreshedAtMs={q.dataUpdatedAt} />
    </>
  );
}

function LicenceCard({ status }: { status: LicenceStatus }) {
  const now = new Date();
  const banner = bannerFor(status, now);
  const closed = useBannerDismissed(banner?.level);
  const stripShown = banner !== null && !(banner.dismissible && closed);
  const end = formatDate(status.state === 'GRACE' ? status.graceUntil : status.currentPeriodEnd);
  const days = daysLeft(status.currentPeriodEnd, now);
  const rows = limitRows(status);
  return (
    <section
      aria-labelledby="licence-heading"
      className="space-y-4 rounded-lg border border-gray-200 p-4 dark:border-gray-700"
    >
      {banner && (
        // While the header strip (LicenceBanner, on every page) is on screen it is the live region
        // and this copy is visual only, so the sentence is not read twice. Once the owner has
        // closed the strip (14/8/7/2 day warnings) this is the only place left, so it is exposed.
        <p
          aria-hidden={stripShown ? 'true' : undefined}
          className={`flex items-center gap-2 rounded-md p-3 text-sm font-medium ${TONE_CLASS[banner.tone]}`}
        >
          <AlertTriangle className="h-5 w-5 shrink-0" aria-hidden="true" />
          {banner.text}
        </p>
      )}
      <div>
        <h2 id="licence-heading" className="text-lg font-semibold admin-heading">
          {stateLabel(status.state, status.reason)}
        </h2>
        <p className="mt-1 text-sm text-gray-700 dark:text-gray-300">
          {stateExplanation(status.state, status.reason)}
        </p>
        {end && (
          <p className="mt-2 text-sm text-gray-900 dark:text-gray-100">
            {periodEndLabel(status.state)}
            <strong>{end}</strong>
            {status.state === 'VALID' && days !== null && days > 0 && ` (još ${days} d.)`}
          </p>
        )}
      </div>
      {rows.length > 0 ? (
        <ul className="space-y-3" aria-label="Limiti i iskorišćenost">
          {rows.map((r) => (
            <UsageRow key={r.key} row={r} />
          ))}
        </ul>
      ) : (
        <p className="text-sm text-gray-700 dark:text-gray-300">Licenca ne navodi limite.</p>
      )}
    </section>
  );
}

function UsageRow({ row }: { row: LimitRow }) {
  const { label, used, limit } = row;
  const text = limitRowLabel(row);
  const ratio = usageRatio(used, limit);
  const over = ratio !== null && ratio > 1;
  return (
    <li>
      <div className="flex justify-between text-sm text-gray-900 dark:text-gray-100">
        <span>{label}</span>
        <span>
          {text}
          {over && ' (prekoračeno)'}
        </span>
      </div>
      {ratio !== null && typeof limit === 'number' && typeof used === 'number' && (
        <div
          role="progressbar"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={limit}
          aria-valuenow={Math.min(used, limit)}
          aria-valuetext={`${text}${over ? ', prekoračeno' : ''}`}
          className="mt-1 h-2 overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700"
        >
          <div
            className={`h-full ${over || ratio >= 0.9 ? 'bg-red-600 dark:bg-red-400' : 'bg-primary-600 dark:bg-primary-400'}`}
            style={{ width: `${Math.min(ratio, 1) * 100}%` }}
          />
        </div>
      )}
    </li>
  );
}

function ModulesList() {
  const q = useModules();
  const canSettings = usePermission(PERMISSIONS.TENANCY_MODULES_MANAGE);
  if (q.isLoading) {
    return (
      <p role="status" className="text-sm text-gray-700 dark:text-gray-300">
        Učitavanje modula…
      </p>
    );
  }
  if (q.isError || !q.data) {
    return (
      <p role="alert" className="text-sm text-red-700 dark:text-red-300">
        {licenceErrorText(q.error, 'Moduli nisu učitani.')}{' '}
        <button
          type="button"
          onClick={() => q.refetch()}
          className="min-h-11 underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600"
        >
          Pokušaj ponovo
        </button>
      </p>
    );
  }
  const modules = q.data.data;
  if (modules.length === 0) {
    return (
      <p role="status" className="text-sm text-gray-700 dark:text-gray-300">
        Za vaš lokal trenutno nema modula.
      </p>
    );
  }
  return (
    <section aria-labelledby="modules-heading">
      <h2 id="modules-heading" className="mb-3 text-lg font-semibold admin-heading">
        Moduli
      </h2>
      <ul className="space-y-3">
        {modules.map((m) => {
          const on = isOn(m);
          const reason = m.effectiveReason;
          return (
            <li key={m.key} className="rounded-lg border border-gray-200 p-4 dark:border-gray-700">
              <div className="flex items-center justify-between gap-3">
                <span className="font-medium text-gray-900 dark:text-gray-100">{m.name}</span>
                <span
                  className={`inline-flex items-center gap-1 text-sm ${
                    on ? 'text-green-800 dark:text-green-300' : 'text-gray-800 dark:text-gray-200'
                  }`}
                >
                  {on ? (
                    <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <XCircle className="h-4 w-4" aria-hidden="true" />
                  )}
                  {on ? 'Uključen' : 'Isključen'}
                </span>
              </div>
              {!on && (
                <p className="mt-2 text-sm text-gray-700 dark:text-gray-300">
                  {reason ? `${REASON[reason]}. ` : ''}
                  {isDisabledByTenant(reason) && canSettings ? (
                    <Link
                      href="/settings"
                      className="inline-flex min-h-11 items-center underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600"
                    >
                      Uključite ga u Podešavanjima
                    </Link>
                  ) : (
                    'Obratite se vlasniku licence.'
                  )}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
