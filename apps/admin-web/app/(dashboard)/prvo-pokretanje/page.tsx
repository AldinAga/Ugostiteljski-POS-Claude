'use client';

import { WriteLock, WriteLockNotice } from '@/components/licence/WriteLock';
import { licenceErrorText } from '@/lib/licenceError';
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Check, CircleCheck, Loader2, SkipForward } from 'lucide-react';
import {
  useLocations,
  useOnboardingPrefill,
  useOnboardingProgress,
  useOnboardingStep,
  useSkipOnboardingStep,
} from '@/hooks';
import { useAuthStore } from '@/stores/auth-store';
import { PERMISSIONS } from '@/lib/permissions';
import { usePermission } from '@/components/PermissionGate';
import { PageHeader } from '@/components/PageHeader';
import type { OnboardingStepKey } from '@/types';

const STEP_TITLES: Record<OnboardingStepKey, string> = {
  location: 'Lokal',
  stations: 'Stanice',
  owner_pin: 'Vaš PIN za kasu',
  menu: 'Meni',
  tables: 'Stolovi',
  connect: 'Povezivanje',
};

const PIN_TAKEN_MESSAGE = 'Ovaj PIN već koristi drugi zaposleni. Izaberite drugi.';
const PIN_FORMAT_MESSAGE = 'PIN mora imati 4 do 6 cifara.';
const PIN_ALREADY_SET_MESSAGE = 'PIN je već postavljen. Osvežite stranicu.';
const THROTTLED_MESSAGE = 'Previše pokušaja. Sačekajte minut pa pokušajte ponovo.';

const STATION_OPTIONS = [
  { code: 'Kitchen', name: 'Kuhinja' },
  { code: 'Beverages', name: 'Šank' },
  { code: 'Pastry', name: 'Poslastičarnica' },
] as const;

type StepError = { code?: string; status?: number; message?: string };

function errorText(err: unknown, fallback: string): string {
  const e = err as StepError | null;
  // The throttler's own text is English; every throttled step gets the same Serbian answer.
  if (e?.status === 429) return THROTTLED_MESSAGE;
  return e?.message ? e.message : fallback;
}

/**
 * Runs one request at a time for a step. The ref is the real guard: two clicks in the same tick
 * both see the same render, so `disabled` alone cannot stop the second one. The result is one
 * request and one outcome, which is what a double press or a slow connection should give.
 */
function useGuardedRun() {
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(
    async (action: () => Promise<unknown>, onError?: (err: unknown) => string | null) => {
      if (busy.current) return;
      busy.current = true;
      setPending(true);
      setError(null);
      try {
        await action();
      } catch (err) {
        setError(
          onError ? onError(err) : errorText(err, 'Nešto je pošlo naopako. Pokušajte ponovo.')
        );
      } finally {
        busy.current = false;
        setPending(false);
      }
    },
    []
  );

  return { run, pending, error };
}

function ErrorLine({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p
      id="fr-greska"
      role="alert"
      className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700 dark:bg-red-950/40 dark:text-red-300"
    >
      {message}
    </p>
  );
}

function Spinner({ show }: { show: boolean }) {
  return show ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null;
}

function SkipButton({ stepKey, busy }: { stepKey: OnboardingStepKey; busy: boolean }) {
  const skip = useSkipOnboardingStep();
  const guard = useGuardedRun();
  return (
    <>
      <button
        type="button"
        className="rounded-lg px-4 py-2 text-sm font-medium min-h-11 text-gray-600 hover:bg-gray-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 disabled:opacity-50 dark:text-gray-300 dark:hover:bg-white/10 dark:focus-visible:ring-primary-500"
        disabled={busy || guard.pending}
        onClick={() => guard.run(() => skip.mutateAsync(stepKey))}
      >
        Preskoči
      </button>
      {guard.error && <ErrorLine message={guard.error} />}
    </>
  );
}

const INPUT_CLASS =
  'min-h-11 w-full rounded-lg border px-3 py-2 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:border-gray-600 dark:bg-gray-900 dark:focus-visible:ring-primary-500';

function LocationStep() {
  const prefill = useOnboardingPrefill();
  const step = useOnboardingStep('location');
  const guard = useGuardedRun();
  // Typed values win; until the owner types, the legal entity's data is offered.
  const [name, setName] = useState<string | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const nameValue = name ?? prefill.data?.name ?? '';
  const addressValue = address ?? prefill.data?.address ?? '';

  // An owner who already has a location adopts it instead of getting a second one. Names only: the
  // id is the option's value, never its text.
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const locationsQuery = useLocations(tenantId, undefined, { enabled: Boolean(tenantId) });
  const existing = (locationsQuery.data ?? []).filter((l) => l.isActive);
  const [adopt, setAdopt] = useState(false);
  const [existingId, setExistingId] = useState('');
  const adopting = adopt && existing.length > 0;
  const chosenId = existingId || existing[0]?.id || '';

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void guard.run(() =>
          step.mutateAsync(
            adopting
              ? { useExistingLocationId: chosenId }
              : {
                  name: nameValue.trim(),
                  ...(addressValue.trim() ? { address: addressValue.trim() } : {}),
                }
          )
        );
      }}
    >
      <p className="text-sm text-gray-600 dark:text-gray-300">
        Kako se zove vaš lokal? Podatke možete kasnije izmeniti.
      </p>
      {existing.length > 0 && (
        <div className="space-y-2">
          <label className="flex min-h-11 items-center gap-3 text-sm">
            <input type="checkbox" checked={adopt} onChange={(e) => setAdopt(e.target.checked)} />
            Koristi postojeći lokal
          </label>
          {adopting && (
            <div>
              <label htmlFor="fr-existing" className="mb-1 block text-sm font-medium">
                Postojeći lokal
              </label>
              <select
                id="fr-existing"
                className={INPUT_CLASS}
                value={chosenId}
                onChange={(e) => setExistingId(e.target.value)}
              >
                {existing.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      )}
      <div hidden={adopting}>
        <label htmlFor="fr-name" className="mb-1 block text-sm font-medium">
          Naziv lokala
        </label>
        <input
          id="fr-name"
          aria-invalid={guard.error ? true : undefined}
          aria-describedby={guard.error ? 'fr-greska' : undefined}
          className={INPUT_CLASS}
          value={nameValue}
          maxLength={255}
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      <div hidden={adopting}>
        <label htmlFor="fr-address" className="mb-1 block text-sm font-medium">
          Adresa
        </label>
        <input
          id="fr-address"
          aria-invalid={guard.error ? true : undefined}
          aria-describedby={guard.error ? 'fr-greska' : undefined}
          className={INPUT_CLASS}
          value={addressValue}
          maxLength={255}
          onChange={(e) => setAddress(e.target.value)}
        />
      </div>
      <ErrorLine message={guard.error} />
      <div className="flex justify-end">
        <button
          type="submit"
          className="btn-primary inline-flex items-center gap-2"
          disabled={guard.pending || (!adopting && !nameValue.trim())}
        >
          <Spinner show={guard.pending} />
          Dalje
        </button>
      </div>
    </form>
  );
}

function StationsStep() {
  const step = useOnboardingStep('stations');
  const guard = useGuardedRun();
  const [chosen, setChosen] = useState<string[]>(STATION_OPTIONS.map((s) => s.code));

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-600 dark:text-gray-300">
        Gde se priprema porudžbina? Izaberite stanice koje imate.
      </p>
      <div className="space-y-2">
        {STATION_OPTIONS.map((station) => (
          <label key={station.code} className="flex min-h-11 items-center gap-3 text-sm">
            <input
              type="checkbox"
              checked={chosen.includes(station.code)}
              onChange={(e) =>
                setChosen((prev) =>
                  e.target.checked
                    ? [...prev, station.code]
                    : prev.filter((c) => c !== station.code)
                )
              }
            />
            {station.name}
          </label>
        ))}
      </div>
      <ErrorLine message={guard.error} />
      <div className="flex justify-end gap-2">
        <SkipButton stepKey="stations" busy={guard.pending} />
        <button
          type="button"
          className="btn-primary inline-flex items-center gap-2"
          disabled={guard.pending || chosen.length === 0}
          onClick={() =>
            guard.run(() =>
              step.mutateAsync({
                stations: STATION_OPTIONS.filter((s) => chosen.includes(s.code)).map((s) => ({
                  code: s.code,
                  name: s.name,
                })),
              })
            )
          }
        >
          <Spinner show={guard.pending} />
          Dalje
        </button>
      </div>
    </div>
  );
}

function OwnerPinStep() {
  const step = useOnboardingStep('owner_pin');
  const guard = useGuardedRun();
  const [pin, setPin] = useState('');
  const valid = /^[0-9]{4,6}$/.test(pin);

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!valid) return;
        void guard.run(
          () => step.mutateAsync({ pin }),
          (err) => {
            const e = err as StepError | null;
            if (e?.code === 'PIN_TAKEN') return PIN_TAKEN_MESSAGE;
            if (e?.code === 'PIN_FORMAT') return PIN_FORMAT_MESSAGE;
            // A repeat call on a settled step answers 409: the PIN is already set. The progress
            // refetch moves the wizard on and unmounts this step; if it is still here, the
            // refetch did not move it, so say so rather than staying silent.
            if (e?.status === 409) return PIN_ALREADY_SET_MESSAGE;
            return errorText(err, 'PIN nije sačuvan. Pokušajte ponovo.');
          }
        );
      }}
    >
      <p className="text-sm text-gray-600 dark:text-gray-300">Izaberite PIN od 4 do 6 cifara.</p>
      <p className="text-sm text-gray-600 dark:text-gray-300">
        Na kasi se prijavljujete samo ovim PIN-om.
      </p>
      <div>
        <label htmlFor="fr-pin" className="mb-1 block text-sm font-medium">
          PIN
        </label>
        <input
          id="fr-pin"
          aria-invalid={guard.error ? true : undefined}
          aria-describedby={guard.error ? 'fr-greska' : undefined}
          className={`${INPUT_CLASS} max-w-xs tracking-widest`}
          type="password"
          inputMode="numeric"
          autoComplete="new-password"
          maxLength={6}
          value={pin}
          onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
        />
      </div>
      <ErrorLine message={guard.error} />
      <div className="flex justify-end gap-2">
        <SkipButton stepKey="owner_pin" busy={guard.pending} />
        <button
          type="submit"
          className="btn-primary inline-flex items-center gap-2"
          disabled={guard.pending || !valid}
        >
          <Spinner show={guard.pending} />
          Dalje
        </button>
      </div>
    </form>
  );
}

function MenuStep() {
  const step = useOnboardingStep('menu');
  const guard = useGuardedRun();

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-600 dark:text-gray-300">
        Primer menija je kopija koju možete izmeniti. Možete početi i sa praznim menijem.
      </p>
      <ErrorLine message={guard.error} />
      <div className="flex flex-wrap justify-end gap-2">
        <SkipButton stepKey="menu" busy={guard.pending} />
        <button
          type="button"
          className="min-h-11 rounded-lg border px-4 py-2 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 disabled:opacity-50 dark:border-gray-600 dark:focus-visible:ring-primary-500"
          disabled={guard.pending}
          onClick={() => guard.run(() => step.mutateAsync({ mode: 'empty' }))}
        >
          Počni sa praznim menijem
        </button>
        <button
          type="button"
          className="btn-primary inline-flex items-center gap-2"
          disabled={guard.pending}
          onClick={() => guard.run(() => step.mutateAsync({ mode: 'sample' }))}
        >
          <Spinner show={guard.pending} />
          Učitaj primer menija
        </button>
      </div>
    </div>
  );
}

function TablesStep() {
  const step = useOnboardingStep('tables');
  const guard = useGuardedRun();
  const [count, setCount] = useState('10');
  const n = Number(count);
  const valid = Number.isInteger(n) && n >= 1 && n <= 200;

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) void guard.run(() => step.mutateAsync({ count: n }));
      }}
    >
      <div>
        <label htmlFor="fr-tables" className="mb-1 block text-sm font-medium">
          Koliko stolova imate?
        </label>
        <input
          id="fr-tables"
          aria-invalid={guard.error ? true : undefined}
          aria-describedby={guard.error ? 'fr-greska' : undefined}
          className={`${INPUT_CLASS} max-w-[8rem]`}
          type="number"
          min={1}
          max={200}
          value={count}
          onChange={(e) => setCount(e.target.value)}
        />
        <p className="mt-1 text-xs text-gray-600 dark:text-gray-400">
          Napravićemo stolove 1 do {valid ? n : 'N'}.
        </p>
      </div>
      <ErrorLine message={guard.error} />
      <div className="flex justify-end gap-2">
        <SkipButton stepKey="tables" busy={guard.pending} />
        <button
          type="submit"
          className="btn-primary inline-flex items-center gap-2"
          disabled={guard.pending || !valid}
        >
          <Spinner show={guard.pending} />
          Dalje
        </button>
      </div>
    </form>
  );
}

/**
 * The progress view does not record whether the menu step was answered with the sample or with an
 * empty menu, so this is offered whenever setup is finished and the server decides: it answers 409
 * "Meni već postoji" when products exist, and that text is shown as it is.
 */
function SampleMenuAction() {
  const step = useOnboardingStep<{ copied: boolean }>('menu');
  const guard = useGuardedRun();
  const [result, setResult] = useState<string | null>(null);

  return (
    <div className="space-y-2 text-sm text-gray-600 dark:text-gray-300">
      <p>Primer menija možete učitati i naknadno.</p>
      <ErrorLine message={guard.error} />
      {result && <p>{result}</p>}
      <button
        type="button"
        className="min-h-11 rounded-lg border px-4 py-2 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 disabled:opacity-50 dark:border-gray-600 dark:focus-visible:ring-primary-500"
        disabled={guard.pending}
        onClick={() =>
          guard.run(async () => {
            setResult(null);
            const res = (await step.mutateAsync({ mode: 'sample' })) as { copied?: boolean };
            setResult(res?.copied ? 'Primer menija je učitan.' : 'Primer menija je već učitan.');
          })
        }
      >
        Učitaj primer menija
      </button>
    </div>
  );
}

function ConnectStep() {
  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-600 dark:text-gray-300">
        Povežite kasu i kuhinju sa lokalom. Vodič vas vodi korak po korak.
      </p>
      <div className="flex justify-end gap-2">
        <SkipButton stepKey="connect" busy={false} />
        <Link href="/locations/connect" className="btn-primary inline-flex items-center gap-2">
          Povežite restoran
        </Link>
      </div>
    </div>
  );
}

const STEP_BODIES: Record<OnboardingStepKey, () => JSX.Element> = {
  location: LocationStep,
  stations: StationsStep,
  owner_pin: OwnerPinStep,
  menu: MenuStep,
  tables: TablesStep,
  connect: ConnectStep,
};

/**
 * First-run setup for a new owner. The server is the only record of progress: the current step is
 * always "the first one the server still calls pending", so a reload, a second tab or a half-done
 * request all land on the same step instead of a position remembered in this browser.
 */
export default function PrvoPokretanjePage() {
  const canManage = usePermission(PERMISSIONS.SETTINGS_MANAGE);
  const progressQuery = useOnboardingProgress({ enabled: canManage });
  const progress = progressQuery.data;
  const current = progress?.steps.find((s) => s.status === 'pending');
  const headingRef = useRef<HTMLHeadingElement>(null);

  // Moving on to the next step replaces the form the keyboard or screen reader was in; put focus
  // on the new step heading so they land where the content changed, not on a vanished button.
  useEffect(() => {
    headingRef.current?.focus();
  }, [current?.key]);

  if (!canManage) {
    return (
      <div className="admin-card p-6">
        <PageHeader
          title="Prvo pokretanje"
          description="Prvo pokretanje može da obavi vlasnik lokala."
        />
      </div>
    );
  }

  if (!progress && progressQuery.isError) {
    return (
      <div className="admin-card space-y-3 p-6">
        <ErrorLine message={licenceErrorText(progressQuery.error, 'Ne mogu da učitam napredak.')} />
        <button type="button" className="btn-primary" onClick={() => void progressQuery.refetch()}>
          Pokušaj ponovo
        </button>
      </div>
    );
  }

  if (!progress) {
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-400">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Učitavam…
      </p>
    );
  }

  const Body = current ? STEP_BODIES[current.key] : null;

  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader
        title="Prvo pokretanje"
        description="Nekoliko koraka do prve porudžbine. Napredak se čuva, pa možete nastaviti kad god želite."
      />

      <WriteLockNotice />

      <ol className="mb-6 grid grid-cols-3 gap-2 sm:grid-cols-6" aria-label="Koraci">
        {progress.steps.map((s) => (
          <li
            key={s.key}
            aria-current={current?.key === s.key ? 'step' : undefined}
            className={`flex items-center gap-1 text-xs font-medium ${
              current?.key === s.key
                ? 'text-primary-700 dark:text-primary-400'
                : s.status === 'pending'
                  ? 'text-gray-600 dark:text-gray-400'
                  : 'text-gray-600 dark:text-gray-300'
            }`}
          >
            {/* The check is evidence of a done step; a skipped one gets its own mark. */}
            {s.status === 'done' ? (
              <Check className="h-3.5 w-3.5" aria-hidden />
            ) : s.status === 'skipped' ? (
              <SkipForward
                className="h-3.5 w-3.5 text-gray-500 dark:text-gray-400"
                aria-hidden
                data-step-state="skipped"
              />
            ) : null}
            <span>{STEP_TITLES[s.key]}</span>
            {s.status === 'done' && <span className="sr-only">(završeno)</span>}
            {current?.key === s.key ? (
              <span className="sr-only">(trenutni korak)</span>
            ) : (
              s.status === 'pending' && <span className="sr-only">(na čekanju)</span>
            )}
            {s.status === 'skipped' && (
              <span className="font-normal text-gray-600 dark:text-gray-400">(preskočeno)</span>
            )}
          </li>
        ))}
      </ol>

      <div className="admin-card p-6">
        {current && Body ? (
          <>
            <h2
              ref={headingRef}
              tabIndex={-1}
              className="mb-4 text-lg font-semibold text-gray-900 outline-none dark:text-white"
            >
              {STEP_TITLES[current.key]}
            </h2>
            {/* Keyed by step so a step's typed values and error never leak into the next one. */}
            <WriteLock>
              <Body key={current.key} />
            </WriteLock>
          </>
        ) : (
          <div role="status" className="space-y-3 text-center">
            <CircleCheck className="mx-auto h-8 w-8 text-emerald-500" aria-hidden />
            <h2 className="text-lg font-semibold">Prvo pokretanje je završeno</h2>
            <WriteLock>
              <SampleMenuAction />
            </WriteLock>
            {/* The wizard sets up the place, not the people or the licence: say where those live. */}
            <nav
              aria-label="Šta dalje"
              className="space-y-2 text-sm text-gray-700 dark:text-gray-300"
            >
              <p className="font-medium">Šta dalje</p>
              <ul className="space-y-1">
                <li>
                  <Link href="/staff" className="inline-flex min-h-11 items-center underline">
                    Dodajte osoblje i uloge
                  </Link>
                </li>
                <li>
                  <Link href="/pretplata" className="inline-flex min-h-11 items-center underline">
                    Proverite licencu i rok važenja
                  </Link>
                </li>
              </ul>
            </nav>
            <Link href="/" className="btn-primary inline-flex items-center gap-2">
              Na početnu
            </Link>
          </div>
        )}
      </div>

      {progress.locationId && (
        <details className="mt-4 text-xs text-gray-600 dark:text-gray-400">
          <summary className="cursor-pointer">Tehnički detalji</summary>
          <p className="mt-2 break-all font-mono">Lokal: {progress.locationId}</p>
        </details>
      )}
    </div>
  );
}
