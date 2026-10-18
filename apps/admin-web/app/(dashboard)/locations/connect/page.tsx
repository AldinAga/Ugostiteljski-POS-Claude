'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  Check,
  CircleCheck,
  Copy,
  ExternalLink,
  Loader2,
  MonitorSmartphone,
  PlugZap,
  RotateCcw,
  Router,
  Store,
} from 'lucide-react';
import { useAuthStore } from '@/stores/auth-store';
import { useGeneratePairingCode, useLocations, usePairingCodeStatus } from '@/hooks';
import { PERMISSIONS } from '@/lib/permissions';
import { copyText, selectElementText } from '@/lib/clipboard';
import { usePermission } from '@/components/PermissionGate';
import type { DevicePairingCode } from '@/types';

type Step = 'location' | 'code' | 'verify' | 'terminals';

const STEPS: { id: Step; label: string; icon: typeof Store }[] = [
  { id: 'location', label: 'Lokacija', icon: Store },
  { id: 'code', label: 'Kod za gateway', icon: PlugZap },
  { id: 'verify', label: 'Provjera veze', icon: Router },
  { id: 'terminals', label: 'Kase i kuhinja', icon: MonitorSmartphone },
];

const GATEWAY_URL_KEY = 'connectWizard.gatewayUrl';
const DEFAULT_GATEWAY_URL = 'http://localhost:3100';
/** After this long without a heartbeat the wizard says where to look, instead of spinning on. */
const QUIET_GATEWAY_HINT_MS = 90_000;

/** 10-character codes are easier to read back in two groups. */
function formatPairingCode(code: string): string {
  return code.length === 10 ? `${code.slice(0, 5)} ${code.slice(5)}` : code;
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function readStoredGatewayUrl(): string {
  try {
    return window.localStorage.getItem(GATEWAY_URL_KEY) || DEFAULT_GATEWAY_URL;
  } catch {
    return DEFAULT_GATEWAY_URL;
  }
}

/**
 * Connects a restaurant's Site Gateway to the cloud. Before this page that meant calling the
 * pairing API by hand and copying a device id, credential, tenant id and public key into the
 * gateway's environment. Now: pick the location, read the code into the gateway's own /admin
 * page (it redeems the code itself and restarts), and watch here until its first heartbeat
 * proves it is running with the new identity.
 *
 * The gateway sits behind the restaurant's router, so this page cannot reach it; it can only
 * observe the cloud side (GET /devices/pairing-codes/:id). Terminals are paired on the gateway,
 * because that is the box they talk to.
 */
export default function ConnectRestaurantPage() {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const canManage = usePermission(PERMISSIONS.SETTINGS_MANAGE);

  const [step, setStep] = useState<Step>('location');
  const [locationId, setLocationId] = useState('');
  const [issued, setIssued] = useState<DevicePairingCode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const codeRef = useRef<HTMLParagraphElement>(null);
  const [gatewayUrl, setGatewayUrl] = useState(DEFAULT_GATEWAY_URL);

  useEffect(() => setGatewayUrl(readStoredGatewayUrl()), []);

  const locationsQuery = useLocations(tenantId, { activeOnly: true }, { enabled: canManage });
  const locations = useMemo(() => locationsQuery.data ?? [], [locationsQuery.data]);
  const generate = useGeneratePairingCode();
  const statusQuery = usePairingCodeStatus(issued?.pairingCodeId ?? null);
  const status = statusQuery.data;

  useEffect(() => {
    if (!locationId && locations.length === 1) setLocationId(locations[0].id);
  }, [locations, locationId]);

  // The gateway redeemed the code: move on by ourselves, the operator is at the other screen.
  useEffect(() => {
    if (step === 'code' && status?.redeemedAt) setStep('verify');
  }, [step, status?.redeemedAt]);

  const now = useNow(step === 'code' || step === 'verify');
  const msLeft = issued ? new Date(issued.expiresAt).getTime() - now : 0;
  const expired = Boolean(issued) && !status?.redeemedAt && (msLeft <= 0 || status?.expired);
  const quietTooLong =
    Boolean(status?.redeemedAt) &&
    !status?.heardFromSince &&
    now - new Date(status!.redeemedAt!).getTime() > QUIET_GATEWAY_HINT_MS;
  const selectedLocation = locations.find((l) => l.id === locationId);

  async function createCode() {
    setError(null);
    setCopied(false);
    try {
      const code = await generate.mutateAsync({
        tenantId,
        locationId,
        deviceType: 'site_gateway',
      });
      setIssued(code);
      setStep('code');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kod nije napravljen. Pokušajte ponovo.');
    }
  }

  async function copyCode() {
    if (!issued) return;
    // Plain-http staging has no navigator.clipboard; copyText falls back to a textarea.
    if (await copyText(issued.code)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
      return;
    }
    // Nothing worked: select the code on screen so the user can finish with Ctrl+C.
    selectElementText(codeRef.current);
    setError('Kopiranje nije uspelo — kod je izabran, pritisnite Ctrl+C.');
  }

  function saveGatewayUrl(value: string) {
    setGatewayUrl(value);
    try {
      window.localStorage.setItem(GATEWAY_URL_KEY, value);
    } catch {
      // Private mode: the address simply is not remembered.
    }
  }

  function restart() {
    setIssued(null);
    setError(null);
    setStep('location');
  }

  if (!canManage) {
    return (
      <div className="admin-card p-6">
        <h1 className="text-xl font-bold admin-heading">Povezivanje restorana</h1>
        <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">
          Za povezivanje restorana potrebna je dozvola za upravljanje postavkama.
        </p>
      </div>
    );
  }

  const stepIndex = STEPS.findIndex((s) => s.id === step);
  const gatewayAdminUrl = `${gatewayUrl.replace(/\/+$/, '')}/admin`;
  // The gateway page reads the code from the fragment (never sent to the server), fills its
  // form, and offers a way back here once linked.
  const gatewayLinkUrl = issued
    ? `${gatewayAdminUrl}#${new URLSearchParams({
        code: issued.code,
        location: selectedLocation?.name ?? '',
        return: typeof window === 'undefined' ? '' : window.location.href,
      }).toString()}`
    : gatewayAdminUrl;

  return (
    <div className="mx-auto max-w-3xl">
      <div className="mb-6">
        <h1 className="text-2xl font-bold admin-heading">Povezivanje restorana</h1>
        <p className="mt-1 text-sm text-gray-600 dark:text-gray-300">
          Povežite lokalni server (gateway) u restoranu sa oblakom, pa na njega kase i kuhinju.
          Traje par minuta.
        </p>
      </div>

      <ol className="mb-6 grid grid-cols-4 gap-2" aria-label="Koraci">
        {STEPS.map((s, i) => {
          const done = i < stepIndex;
          const current = i === stepIndex;
          const Icon = done ? Check : s.icon;
          return (
            <li
              key={s.id}
              aria-current={current ? 'step' : undefined}
              className="flex flex-col gap-2"
            >
              <div className="h-1 overflow-hidden rounded-full bg-gray-200 dark:bg-white/10">
                <div
                  className={`h-full rounded-full bg-gradient-to-r from-primary-500 to-fuchsia-500 transition-[width] duration-500 ease-out motion-reduce:transition-none ${
                    done || current ? 'w-full' : 'w-0'
                  }`}
                />
              </div>
              <div
                className={`flex items-center gap-2 text-xs font-medium sm:text-sm ${
                  current
                    ? 'text-primary-700 dark:text-primary-300'
                    : done
                      ? 'text-gray-700 dark:text-gray-200'
                      : 'text-gray-400 dark:text-gray-500'
                }`}
              >
                <Icon className="h-4 w-4 flex-shrink-0" strokeWidth={2.25} aria-hidden />
                <span className="hidden sm:inline">{s.label}</span>
                <span className="sr-only sm:hidden">{s.label}</span>
              </div>
            </li>
          );
        })}
      </ol>

      {error && (
        <p
          role="alert"
          className="mb-4 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700 dark:bg-red-950/40 dark:text-red-300"
        >
          {error}
        </p>
      )}

      <section
        key={step}
        className="admin-card p-6 motion-safe:animate-[wizard-in_260ms_cubic-bezier(0.23,1,0.32,1)]"
      >
        {step === 'location' && (
          <div className="space-y-5">
            <div>
              <h2 className="text-lg font-semibold text-gray-900 dark:text-white">
                Koji restoran povezujete?
              </h2>
              <p className="mt-1 text-sm text-gray-600 dark:text-gray-300">
                Gateway radi za jednu lokaciju. Sve narudžbe i uplate sa njega knjiže se na nju.
              </p>
            </div>

            {locationsQuery.isLoading ? (
              <p className="flex items-center gap-2 text-sm text-gray-500">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Učitavam lokacije…
              </p>
            ) : locations.length === 0 ? (
              <p className="text-sm text-gray-600 dark:text-gray-300">
                Još nema aktivnih lokacija.{' '}
                <Link href="/locations" className="font-medium text-primary-600 underline">
                  Dodajte lokaciju
                </Link>{' '}
                pa se vratite ovdje.
              </p>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Lokacija">
                {locations.map((loc) => {
                  const selected = loc.id === locationId;
                  return (
                    <button
                      key={loc.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => setLocationId(loc.id)}
                      className={`flex items-center gap-3 rounded-xl border px-4 py-3 text-left transition focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 active:scale-[0.98] motion-reduce:active:scale-100 ${
                        selected
                          ? 'border-primary-500 bg-primary-50 shadow-sm dark:bg-primary-950/40'
                          : 'border-gray-200 hover:border-primary-300 dark:border-white/10'
                      }`}
                    >
                      <span
                        className={
                          selected
                            ? 'icon-chip h-9 w-9'
                            : 'flex h-9 w-9 items-center justify-center rounded-lg bg-gray-100 text-gray-500 dark:bg-white/10'
                        }
                      >
                        <Store className="h-5 w-5" aria-hidden />
                      </span>
                      <span className="min-w-0">
                        <span className="block truncate font-medium text-gray-900 dark:text-white">
                          {loc.name}
                        </span>
                        <span className="block text-xs text-gray-500">{loc.code}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="flex justify-end">
              <button
                type="button"
                className="btn-primary btn-shine inline-flex items-center gap-2"
                disabled={!locationId || generate.isPending}
                onClick={createCode}
              >
                {generate.isPending && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
                Napravi kod za gateway
              </button>
            </div>
          </div>
        )}

        {step === 'code' && issued && (
          <div className="space-y-6">
            <div className="text-center">
              <p className="text-sm text-gray-600 dark:text-gray-300">
                Kod za <b>{selectedLocation?.name ?? 'lokaciju'}</b>
              </p>
              <p
                data-testid="pairing-code"
                ref={codeRef}
                className={`my-3 select-all font-mono text-4xl font-bold tracking-[0.2em] text-gray-900 transition-opacity dark:text-white sm:text-5xl ${
                  expired ? 'opacity-30' : ''
                }`}
              >
                {formatPairingCode(issued.code)}
              </p>
              {expired ? (
                <p className="text-sm font-medium text-red-600">Kod je istekao.</p>
              ) : (
                <p className="text-sm tabular-nums text-gray-500">
                  Važi još {Math.floor(msLeft / 60000)}:
                  {String(Math.floor((msLeft % 60000) / 1000)).padStart(2, '0')}
                </p>
              )}
              <div className="mt-4 flex justify-center gap-2">
                {expired ? (
                  <button
                    type="button"
                    className="btn-primary inline-flex items-center gap-2"
                    onClick={createCode}
                  >
                    <RotateCcw className="h-4 w-4" aria-hidden /> Novi kod
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={copyCode}
                    className="inline-flex items-center gap-2 rounded-lg border border-gray-200 px-4 py-2 text-sm font-medium text-gray-700 transition hover:bg-white/70 dark:border-white/10 dark:text-gray-200 dark:hover:bg-white/10"
                  >
                    {copied ? (
                      <Check className="h-4 w-4 text-emerald-600" aria-hidden />
                    ) : (
                      <Copy className="h-4 w-4" aria-hidden />
                    )}
                    {copied ? 'Kopirano' : 'Kopiraj kod'}
                  </button>
                )}
              </div>
            </div>

            <ol className="space-y-4 text-sm text-gray-700 dark:text-gray-200">
              <li className="flex gap-3">
                <span className="icon-chip h-6 w-6 flex-shrink-0 text-xs font-bold">1</span>
                <div className="min-w-0 flex-1">
                  <label htmlFor="gateway-url">Adresa gateway-a u restoranu:</label>
                  <input
                    id="gateway-url"
                    value={gatewayUrl}
                    onChange={(e) => saveGatewayUrl(e.target.value)}
                    className="mt-2 w-full rounded-lg border px-3 py-1.5 font-mono text-xs dark:border-gray-600 dark:bg-gray-900"
                  />
                  <p className="mt-1 text-xs text-gray-500">
                    Upisuje se jednom; ova stranica je pamti.
                  </p>
                </div>
              </li>
              <li className="flex gap-3">
                <span className="icon-chip h-6 w-6 flex-shrink-0 text-xs font-bold">2</span>
                <div className="min-w-0 flex-1">
                  <a
                    href={gatewayLinkUrl}
                    target="_blank"
                    rel="noreferrer"
                    data-testid="open-gateway"
                    className="btn-primary btn-shine inline-flex items-center gap-2"
                    aria-disabled={expired}
                    onClick={(e) => expired && e.preventDefault()}
                  >
                    <ExternalLink className="h-4 w-4" aria-hidden /> Otvori gateway — kod je već
                    upisan
                  </a>
                </div>
              </li>
              <li className="flex gap-3">
                <span className="icon-chip h-6 w-6 flex-shrink-0 text-xs font-bold">3</span>
                <span>
                  Na stranici gateway-a upišite administratorski token (samo prvi put) i kliknite{' '}
                  <b>Poveži sa oblakom</b>. Ako se stranica gateway-a ne otvori na ovom računaru,
                  otvorite je u restoranu i prepišite kod sa vrha.
                </span>
              </li>
            </ol>

            {!expired && (
              <p
                role="status"
                className="flex items-center gap-2 rounded-lg bg-primary-50/70 px-4 py-3 text-sm text-primary-800 dark:bg-primary-950/30 dark:text-primary-200"
              >
                <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />
                Čekam da gateway iskoristi kod… ova stranica će sama preći dalje.
              </p>
            )}
          </div>
        )}

        {step === 'verify' && status && (
          <div className="space-y-5">
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Provjera veze</h2>
            <ul className="space-y-3">
              <CheckRow
                done
                label="Kod je iskorišten"
                detail={status.device?.name ? `Gateway „${status.device.name}”` : undefined}
              />
              <CheckRow
                done={status.heardFromSince}
                label={
                  status.heardFromSince ? 'Gateway je na mreži' : 'Čekam prvi signal sa gateway-a…'
                }
                detail={
                  status.heardFromSince
                    ? 'Restartovao se sa novim podešavanjima i javlja se oblaku.'
                    : 'Gateway se sam ponovo pokreće; prvi signal stiže za manje od minute.'
                }
              />
            </ul>
            {quietTooLong && (
              <p className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
                Gateway se još nije javio. Provjerite da je ponovo pokrenut (Docker ili Windows
                servis) i da računar u restoranu ima internet. Stranica gateway-a pokazuje stanje
                veze u kartici „Veza sa oblakom”.
              </p>
            )}
            <div className="flex justify-end">
              <button
                type="button"
                className="btn-primary btn-shine"
                disabled={!status.heardFromSince}
                onClick={() => setStep('terminals')}
              >
                Dalje: kase i kuhinja
              </button>
            </div>
          </div>
        )}

        {step === 'terminals' && (
          <div className="space-y-5">
            <div className="flex items-center gap-3">
              <span className="icon-chip h-10 w-10">
                <CircleCheck className="h-6 w-6" aria-hidden />
              </span>
              <div>
                <h2 className="text-lg font-semibold text-gray-900 dark:text-white">
                  {selectedLocation?.name ?? 'Restoran'} je povezan sa oblakom
                </h2>
                <p className="text-sm text-gray-600 dark:text-gray-300">
                  Ostalo je da na gateway povežete kase i kuhinjske ekrane.
                </p>
              </div>
            </div>
            <ol className="list-decimal space-y-2 pl-5 text-sm text-gray-700 dark:text-gray-200">
              <li>
                Na stranici gateway-a (
                <a
                  href={gatewayAdminUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="text-primary-600 underline"
                >
                  {gatewayAdminUrl}
                </a>
                ) u kartici <b>„Kod za kasu ili kuhinju”</b> izaberite tip uređaja i kliknite{' '}
                <b>Generiši kod</b>.
              </li>
              <li>Na kasi ili kuhinjskom ekranu unesite taj šestocifreni kod (važi 5 minuta).</li>
              <li>Ponovite za svaki uređaj. Povezani uređaji se vide na dnu stranice gateway-a.</li>
            </ol>
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={restart}
                className="rounded-lg border border-gray-200 px-4 py-2 text-sm font-medium text-gray-700 transition hover:bg-white/70 dark:border-white/10 dark:text-gray-200 dark:hover:bg-white/10"
              >
                Poveži još jedan restoran
              </button>
              <Link href="/" className="btn-primary">
                Gotovo
              </Link>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

function CheckRow({ done, label, detail }: { done: boolean; label: string; detail?: string }) {
  return (
    <li className="flex items-start gap-3">
      <span
        className={`mt-0.5 flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full transition-colors duration-300 ${
          done ? 'bg-emerald-500 text-white' : 'bg-gray-100 text-gray-400 dark:bg-white/10'
        }`}
      >
        {done ? (
          <Check className="h-4 w-4" strokeWidth={3} aria-hidden />
        ) : (
          <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />
        )}
      </span>
      <div>
        <p className="font-medium text-gray-900 dark:text-white">{label}</p>
        {detail && <p className="text-sm text-gray-600 dark:text-gray-300">{detail}</p>}
      </div>
    </li>
  );
}
