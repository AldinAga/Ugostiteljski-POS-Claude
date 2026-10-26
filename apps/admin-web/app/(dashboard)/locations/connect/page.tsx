'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import {
  Check,
  ChefHat,
  CircleCheck,
  Copy,
  Loader2,
  Monitor,
  MonitorSmartphone,
  Plus,
  PlugZap,
  RotateCcw,
  Router,
  Store,
  Trash2,
} from 'lucide-react';
import { formatCode } from '@pos/contracts';
import { useAuthStore } from '@/stores/auth-store';
import {
  useGeneratePairingCode,
  useIssueTerminalCode,
  useKitchenStations,
  useGatewayCandidates,
  useLocationDevices,
  useLocations,
  usePairingCodeStatus,
  useRevokeDevice,
  useReplaceGateway,
  useSelectGateway,
} from '@/hooks';
import { PERMISSIONS } from '@/lib/permissions';
import { copyText, selectElementText } from '@/lib/clipboard';
import { usePermission } from '@/components/PermissionGate';
import { QrCode } from '@/components/QrCode';
import type { DevicePairingCode, DeviceSummary, GatewayCandidate } from '@/types';

type Step = 'location' | 'code' | 'devices';

const STEPS: { id: Step; label: string; icon: typeof Store }[] = [
  { id: 'location', label: 'Lokacija', icon: Store },
  { id: 'code', label: 'Kod za gateway', icon: PlugZap },
  { id: 'devices', label: 'Uređaji', icon: MonitorSmartphone },
];

/**
 * How often the wizard asks which gateways were offered for its code. The device at the
 * restaurant navigates to the gateway as soon as it has located it, so the pick has to follow
 * quickly; the cloud allows 40 a minute for this route, and 3 s is 20.
 */
const CANDIDATES_EVERY_MS = 3_000;
/** A device list older than this is not shown as current: the poll cannot reach the cloud. */
const STALE_AFTER_MS = 15_000;

/**
 * Only a transient failure is worth asking again: no HTTP status at all (the network), a server
 * error, or "too many requests". Anything else, a 409 above all (the first pick for a code is
 * final), will answer the same next time, so it is shown and left alone.
 */
function isTransient(err: unknown): boolean {
  // The api client throws Error objects carrying the HTTP `status` (and none for a network failure).
  const status = (err as { status?: number } | null)?.status;
  return status === undefined || status >= 500 || status === 408 || status === 429;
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

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

/** "m:ss" left on a code, or null once it ran out. */
function countdown(expiresAt: string, now: number): string | null {
  const ms = new Date(expiresAt).getTime() - now;
  if (ms <= 0) return null;
  return `${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')}`;
}

/**
 * Connects a restaurant's Site Gateway to the cloud and then its tills and kitchen screens. The
 * owner issues every code here and types it on the device itself (the start page of the
 * back office, /uredjaj, or the gateway's own setup page); nothing is copied into a gateway.
 *
 * The gateway sits behind the restaurant's router, so this page cannot reach it. Everything it
 * shows is what the cloud knows: a row is "Povezan" only on a claim row, and "Na mreži" only
 * once the cloud has heard from the device after that claim (the cloud decides, on its own clock).
 */
export default function ConnectRestaurantPage() {
  const tenantId = useAuthStore((s) => s.user?.tenantId ?? '');
  const canManage = usePermission(PERMISSIONS.SETTINGS_MANAGE);

  const [step, setStep] = useState<Step>('location');
  const [locationId, setLocationId] = useState('');
  const [issued, setIssued] = useState<DevicePairingCode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [origin, setOrigin] = useState('');
  const codeRef = useRef<HTMLParagraphElement>(null);

  // Gateway choice: the announced gateways the cloud sees for this code, and the one picked.
  const [candidates, setCandidates] = useState<GatewayCandidate[]>([]);
  const [picked, setPicked] = useState<string | null>(null);
  // locate has offered gateways for this code (the device at the restaurant asked), and the
  // announcement whose automatic pick failed, so it can be offered as a button.
  const [located, setLocated] = useState(false);
  const [failedPick, setFailedPick] = useState<string | null>(null);
  // Announcements whose pick was refused for good (not worth asking again).
  const attempted = useRef<Set<string>>(new Set());

  // The gateway being replaced stays in the cloud's list for a poll or two after the revoke;
  // it must not look like the new gateway arriving.
  const [replacedGatewayId, setReplacedGatewayId] = useState<string | null>(null);

  const [terminalCodes, setTerminalCodes] = useState<
    Partial<Record<'pos' | 'kds', DevicePairingCode>>
  >({});
  const [stationId, setStationId] = useState('');
  const [confirm, setConfirm] = useState<
    { kind: 'device'; id: string } | { kind: 'gateway' } | null
  >(null);

  useEffect(() => setOrigin(window.location.origin), []);

  const locationsQuery = useLocations(tenantId, { activeOnly: true }, { enabled: canManage });
  const locations = useMemo(() => locationsQuery.data ?? [], [locationsQuery.data]);
  const generate = useGeneratePairingCode();
  const issueTerminal = useIssueTerminalCode();
  const revoke = useRevokeDevice();
  const replaceGateway = useReplaceGateway();
  const gatewayCandidates = useGatewayCandidates();
  const selectGateway = useSelectGateway();
  const statusQuery = usePairingCodeStatus(issued?.pairingCodeId ?? null);
  const status = statusQuery.data;
  const devicesQuery = useLocationDevices(locationId || null);
  const devices = devicesQuery.data;
  const stationsQuery = useKitchenStations(step === 'devices' ? locationId : null);
  const stations = useMemo(() => stationsQuery.data ?? [], [stationsQuery.data]);

  const gateway = devices?.gateway ?? null;

  useEffect(() => {
    if (!locationId && locations.length === 1) setLocationId(locations[0].id);
  }, [locations, locationId]);

  useEffect(() => {
    if (!stationId && stations.length === 1) setStationId(stations[0].id);
  }, [stations, stationId]);

  // The cloud lists the redeemed gateway: move on by ourselves, the owner is at the other screen.
  useEffect(() => {
    if (step === 'code' && gateway && gateway.id !== replacedGatewayId) setStep('devices');
  }, [step, gateway, replacedGatewayId]);

  // Revoked elsewhere: there is nothing to add devices to, so go back to the start.
  useEffect(() => {
    if (step === 'devices' && devices && !devices.gateway) setStep('location');
  }, [step, devices]);

  const now = useNow(step === 'code' || step === 'devices');
  // The list refreshes every 3 s; when that stops working the last answer must not keep looking
  // current (a green "Na mreži" on a page that cannot reach the cloud is a false claim).
  const stale =
    Boolean(devices) &&
    (devicesQuery.isError ||
      (devicesQuery.dataUpdatedAt ? now - devicesQuery.dataUpdatedAt > STALE_AFTER_MS : false));
  const gatewayLeft = issued ? countdown(issued.expiresAt, now) : null;
  const expired = Boolean(issued) && (gatewayLeft === null || Boolean(status?.expired));
  const selectedLocation = locations.find((l) => l.id === locationId);

  // Ask the cloud which gateways were offered for this code while it waits. The route is matched
  // on the address the device at the restaurant was seen at, so this works wherever the owner is.
  // Once a device has asked, the cloud only lets a gateway link with a recorded pick, so a single
  // candidate is recorded here too rather than left dangling.
  const candidatesRef = useRef(gatewayCandidates.mutateAsync);
  candidatesRef.current = gatewayCandidates.mutateAsync;
  const selectRef = useRef(selectGateway.mutateAsync);
  selectRef.current = selectGateway.mutateAsync;
  useEffect(() => {
    if (step !== 'code' || !issued || expired || picked) return;
    let cancelled = false;
    const code = issued.code;

    async function pick(candidate: GatewayCandidate) {
      try {
        await selectRef.current({ code, announceId: candidate.announceId });
        if (!cancelled) {
          setPicked(candidate.announceId);
          setFailedPick(null);
          setError(null);
        }
      } catch (err) {
        if (cancelled) return;
        // The candidate becomes a button either way; only a refusal that will not change stops
        // the automatic attempts, a flaky network or a busy server is asked again next round.
        setFailedPick(candidate.announceId);
        if (!isTransient(err)) {
          attempted.current.add(candidate.announceId);
          setError(errorText(err, 'Izbor gateway-a nije sačuvan. Pokušajte ponovo.'));
        }
      }
    }

    async function look() {
      try {
        const result = await candidatesRef.current(code);
        if (cancelled) return;
        setLocated(result.located);
        setCandidates(result.candidates);
        if (result.picked) {
          setPicked(result.picked);
          return;
        }
        if (result.candidates.length === 1) {
          const only = result.candidates[0];
          if (!attempted.current.has(only.announceId)) await pick(only);
        }
      } catch {
        // A failed lookup only means nothing new is shown; the next round asks again.
      }
    }

    void look();
    const timer = setInterval(() => void look(), CANDIDATES_EVERY_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [step, issued, expired, picked]);

  async function chooseCandidate(candidate: GatewayCandidate) {
    if (!issued) return;
    setError(null);
    try {
      await selectGateway.mutateAsync({ code: issued.code, announceId: candidate.announceId });
      setPicked(candidate.announceId);
      setFailedPick(null);
    } catch (err) {
      setError(errorText(err, 'Izbor gateway-a nije sačuvan. Pokušajte ponovo.'));
    }
  }

  async function createCode() {
    setError(null);
    setCopied(false);
    setCandidates([]);
    setPicked(null);
    setLocated(false);
    setFailedPick(null);
    attempted.current = new Set();
    try {
      const code = await generate.mutateAsync({
        tenantId,
        locationId,
        deviceType: 'site_gateway',
      });
      setIssued(code);
      setStep('code');
    } catch (err) {
      setError(errorText(err, 'Kod nije napravljen. Pokušajte ponovo.'));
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

  async function issueTerminalCode(kind: 'pos' | 'kds') {
    if (!gateway) return;
    setError(null);
    try {
      const code = await issueTerminal.mutateAsync({
        deviceType: kind,
        locationId,
        gatewayDeviceId: gateway.id,
        ...(kind === 'kds' ? { kitchenStationId: stationId } : {}),
      });
      setTerminalCodes((prev) => ({ ...prev, [kind]: code }));
    } catch (err) {
      setError(errorText(err, 'Kod nije napravljen. Pokušajte ponovo.'));
    }
  }

  async function confirmRemoval() {
    const target = confirm;
    if (!target) return;
    setError(null);
    try {
      if (target.kind === 'device') {
        await revoke.mutateAsync(target.id);
        setConfirm(null);
        return;
      }
      if (!gateway) return;
      setReplacedGatewayId(gateway.id);
      // Every active gateway of the location, not only the one shown: an older one left active
      // would keep vouching for its terminals.
      await replaceGateway.mutateAsync(gateway.id);
      setConfirm(null);
      setTerminalCodes({});
      // The old gateway and its terminals are gone; the new gateway needs a code right away.
      await createCode();
    } catch (err) {
      setReplacedGatewayId(null);
      setError(errorText(err, 'Uklanjanje nije uspelo. Pokušajte ponovo.'));
    }
  }

  function restart() {
    setIssued(null);
    setError(null);
    setTerminalCodes({});
    setConfirm(null);
    setReplacedGatewayId(null);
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
  const startPage = `${origin}/uredjaj`;
  const gatewayOnline = gateway?.status === 'online' && !stale;
  // A stale list says nothing about the gateway, so it must not be blamed.
  const addReason = stale
    ? 'Nema veze sa oblakom. Status nije ažuran.'
    : gatewayOnline
      ? null
      : 'Dostupno kad je gateway na mreži.';

  return (
    <div className="mx-auto max-w-3xl">
      <div className="mb-6">
        <h1 className="text-2xl font-bold admin-heading">Povezivanje restorana</h1>
        <p className="mt-1 text-sm text-gray-600 dark:text-gray-300">
          Povežite lokalni server (gateway) u restoranu sa oblakom, pa na njega kase i kuhinju.
          Traje par minuta.
        </p>
      </div>

      <ol className="mb-6 grid grid-cols-3 gap-2" aria-label="Koraci">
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
                pa se vratite ovde.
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
              {gateway ? (
                <button
                  type="button"
                  className="btn-primary btn-shine"
                  disabled={!locationId}
                  onClick={() => setStep('devices')}
                >
                  Dalje: uređaji
                </button>
              ) : (
                <button
                  type="button"
                  className="btn-primary btn-shine inline-flex items-center gap-2"
                  disabled={!locationId || generate.isPending}
                  onClick={createCode}
                >
                  {generate.isPending && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
                  Napravi kod za gateway
                </button>
              )}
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
                {formatCode(issued.code)}
              </p>
              {expired ? (
                <p className="text-sm font-medium text-red-600">Kod je istekao.</p>
              ) : (
                <p className="text-sm tabular-nums text-gray-500">Važi još {gatewayLeft}</p>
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

            <p className="text-center text-sm text-gray-700 dark:text-gray-200">
              {`Unesite ovaj kod na prvom uređaju u lokalu, na adresi ${startPage}.`}
            </p>

            {!picked &&
              (candidates.length > 1 ||
                (candidates.length === 1 && failedPick === candidates[0].announceId)) && (
                <div className="space-y-2" role="group" aria-label="Izaberite gateway">
                  <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
                    Izaberite gateway
                  </h3>
                  <p className="text-xs text-gray-500">
                    Oznaka mora da se poklapa sa oznakom na stranici gateway-a.
                  </p>
                  <ul className="grid gap-2 sm:grid-cols-2">
                    {candidates.map((c) => (
                      <li key={c.announceId}>
                        <button
                          type="button"
                          onClick={() => chooseCandidate(c)}
                          className="flex w-full items-center justify-between gap-3 rounded-xl border border-gray-200 px-4 py-3 text-left transition hover:border-primary-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 active:scale-[0.98] motion-reduce:active:scale-100 dark:border-white/10"
                        >
                          <span className="truncate font-medium text-gray-900 dark:text-white">
                            {c.hostname}
                          </span>
                          <span className="font-mono text-sm font-bold tracking-widest text-primary-700 dark:text-primary-300">
                            {c.fingerprint}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

            {!expired && located && !picked && candidates.length === 0 && (
              <p
                role="status"
                className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-200"
              >
                Gateway je pronađen, ali još nije potvrđen. Napravite novi kod ako se ovo ne
                promeni.
              </p>
            )}

            {!expired && !(located && !picked && candidates.length === 0) && (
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

        {step === 'devices' && gateway && (
          <div className="space-y-6">
            <div className="flex items-center gap-3">
              <span className="icon-chip h-10 w-10">
                <CircleCheck className="h-6 w-6" aria-hidden />
              </span>
              <div>
                <h2 className="text-lg font-semibold text-gray-900 dark:text-white">
                  {selectedLocation?.name ?? 'Restoran'}
                </h2>
                <p className="text-sm text-gray-600 dark:text-gray-300">
                  Uređaji se povezuju kodom koji ovde napravite.
                </p>
              </div>
            </div>

            {stale && (
              <p
                role="alert"
                className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-200"
              >
                Veza sa oblakom je prekinuta. Prikazano stanje uređaja možda nije tačno.
              </p>
            )}

            <div
              data-testid="gateway-row"
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-gray-200 px-4 py-3 dark:border-white/10"
            >
              <div className="flex items-center gap-3">
                <span className="icon-chip h-9 w-9">
                  <Router className="h-5 w-5" aria-hidden />
                </span>
                <div>
                  <p className="font-medium text-gray-900 dark:text-white">{gateway.name}</p>
                  <StatusLabel device={gateway} now={now} stale={stale} />
                </div>
              </div>
              <button
                type="button"
                onClick={() => setConfirm({ kind: 'gateway' })}
                className="rounded-lg border border-gray-200 px-3 py-1.5 text-sm font-medium text-gray-700 transition hover:bg-white/70 dark:border-white/10 dark:text-gray-200 dark:hover:bg-white/10"
              >
                Zameni gateway
              </button>
            </div>
            {confirm?.kind === 'gateway' && (
              <ConfirmBar
                text="Stari gateway prestaje da radi. Neposlati računi na njemu ostaju sačuvani i šalju se kad se ponovo poveže sa ovim lokalom."
                busy={replaceGateway.isPending}
                onConfirm={confirmRemoval}
                onCancel={() => setConfirm(null)}
              />
            )}

            <div className="grid gap-3 sm:grid-cols-2">
              <AddCard
                kind="pos"
                title="Dodaj kasu"
                icon={<Monitor className="h-5 w-5" aria-hidden />}
                code={terminalCodes.pos}
                now={now}
                startPage={startPage}
                disabled={!gatewayOnline || issueTerminal.isPending}
                reason={addReason}
                onIssue={() => issueTerminalCode('pos')}
              />
              <AddCard
                kind="kds"
                title="Dodaj kuhinjski ekran"
                icon={<ChefHat className="h-5 w-5" aria-hidden />}
                code={terminalCodes.kds}
                now={now}
                startPage={startPage}
                disabled={!gatewayOnline || issueTerminal.isPending || !stationId}
                reason={addReason ?? (!stationId ? 'Prvo izaberite stanicu.' : null)}
                onIssue={() => issueTerminalCode('kds')}
              >
                <label className="block text-xs font-medium text-gray-600 dark:text-gray-300">
                  Za koju stanicu?
                  <select
                    value={stationId}
                    onChange={(e) => setStationId(e.target.value)}
                    className="mt-1 w-full rounded-lg border px-3 py-1.5 text-sm dark:border-gray-600 dark:bg-gray-900"
                  >
                    {stations.length > 1 && <option value="">—</option>}
                    {stations.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </label>
              </AddCard>
            </div>

            {devices && devices.legacyTerminalCount > 0 && (
              <p className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
                {`Ranije upisani uređaji: ${devices.legacyTerminalCount}. Povežite ih ponovo novim kodom.`}
              </p>
            )}

            {devices && devices.terminals.length > 0 && (
              <ul className="space-y-2" aria-label="Uređaji">
                {devices.terminals.map((t) => (
                  <li key={`${t.status}-${t.id}`}>
                    <div
                      data-testid="device-row"
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-gray-200 px-4 py-3 dark:border-white/10"
                    >
                      <div className="flex items-center gap-3">
                        <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-gray-100 text-gray-500 dark:bg-white/10">
                          {t.deviceType === 'kds' ? (
                            <ChefHat className="h-5 w-5" aria-hidden />
                          ) : (
                            <Monitor className="h-5 w-5" aria-hidden />
                          )}
                        </span>
                        <div>
                          <p className="font-medium text-gray-900 dark:text-white">{t.name}</p>
                          <p className="text-xs text-gray-500">
                            {t.deviceType === 'kds' ? 'Kuhinjski ekran' : 'Kasa'}
                            {t.stationName ? ` · ${t.stationName}` : ''}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center gap-3">
                        <StatusLabel device={t} now={now} stale={stale} />
                        {t.status !== 'waiting' && (
                          <button
                            type="button"
                            onClick={() => setConfirm({ kind: 'device', id: t.id })}
                            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium text-red-600 transition hover:bg-red-50 dark:hover:bg-red-950/30"
                          >
                            <Trash2 className="h-4 w-4" aria-hidden /> Ukloni uređaj
                          </button>
                        )}
                      </div>
                    </div>
                    {confirm?.kind === 'device' && confirm.id === t.id && (
                      <ConfirmBar
                        text="Uređaj će morati ponovo da se poveže novim kodom."
                        busy={revoke.isPending}
                        onConfirm={confirmRemoval}
                        onCancel={() => setConfirm(null)}
                      />
                    )}
                  </li>
                ))}
              </ul>
            )}

            <details className="rounded-xl border border-gray-200 px-4 py-3 text-sm dark:border-white/10">
              <summary className="cursor-pointer font-medium text-gray-900 dark:text-white">
                Ako se uređaj ne poveže sam
              </summary>
              <div className="mt-3 flex flex-wrap items-center gap-4">
                {gateway.lanUrls[0] ? (
                  <>
                    <QrCode value={gateway.lanUrls[0]} label="QR kod adrese gateway-a" />
                    {/* Every address the gateway reported: the first is the likeliest, but a box
                        with several networks may be reachable from the tills only on another. */}
                    <ul className="space-y-1">
                      {gateway.lanUrls.map((url) => (
                        <li key={url}>
                          <a
                            href={url}
                            target="_blank"
                            rel="noreferrer"
                            className="font-mono text-primary-600 underline"
                          >
                            {url}
                          </a>
                        </li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <p className="text-gray-600 dark:text-gray-300">
                    Adresa gateway-a još nije poznata.
                  </p>
                )}
              </div>
              {/* Devices paired with a cloud code adopt themselves on a new address (#preuzmi);
                  offline 6-digit ones were never given the cloud locator, so they cannot. */}
              <p className="mt-3 text-gray-600 dark:text-gray-300">
                Uređaji dodati šestocifrenim kodom sa kase ne prate sami promenu adrese gateway-a:
                posle promene im unesite novi kod. Zato gateway-u u ruteru dodelite stalnu adresu
                (DHCP rezervacija).
              </p>
            </details>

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

/** The one place a status becomes words. The status itself is the cloud's, never derived here. */
function StatusLabel({
  device,
  now,
  stale,
}: {
  device: DeviceSummary;
  now: number;
  stale: boolean;
}) {
  if (device.status === 'waiting') {
    return <Badge tone="amber">Čeka kod</Badge>;
  }
  if (device.status === 'linked') {
    return <Badge tone="sky">Povezan</Badge>;
  }
  if (device.status === 'online') {
    // The last answer, no longer confirmed: never green while the page cannot reach the cloud.
    return <Badge tone={stale ? 'gray' : 'emerald'}>Na mreži</Badge>;
  }
  const minutes = device.lastSeenAt
    ? Math.max(1, Math.floor((now - new Date(device.lastSeenAt).getTime()) / 60000))
    : null;
  return (
    <Badge tone="gray">
      {minutes === null ? 'Van mreže' : `Van mreže (poslednji put pre ${minutes} min)`}
    </Badge>
  );
}

const TONES = {
  amber: 'bg-amber-50 text-amber-800 dark:bg-amber-950/30 dark:text-amber-200',
  sky: 'bg-sky-50 text-sky-800 dark:bg-sky-950/30 dark:text-sky-200',
  emerald: 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-200',
  gray: 'bg-gray-100 text-gray-700 dark:bg-white/10 dark:text-gray-300',
} as const;

function Badge({ tone, children }: { tone: keyof typeof TONES; children: string }) {
  return (
    <span className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ${TONES[tone]}`}>
      {children}
    </span>
  );
}

function ConfirmBar({
  text,
  busy,
  onConfirm,
  onCancel,
}: {
  text: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div
      role="alertdialog"
      aria-label={text}
      className="mt-2 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-red-50 px-4 py-3 text-sm text-red-800 dark:bg-red-950/30 dark:text-red-200"
    >
      <p className="min-w-0 flex-1">{text}</p>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-lg border border-red-200 px-3 py-1.5 font-medium transition hover:bg-white/60 dark:border-red-900"
        >
          Otkaži
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onConfirm}
          className="inline-flex items-center gap-2 rounded-lg bg-red-600 px-3 py-1.5 font-medium text-white transition hover:bg-red-700 disabled:opacity-60"
        >
          {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
          Potvrdi
        </button>
      </div>
    </div>
  );
}

function AddCard({
  kind,
  title,
  icon,
  code,
  now,
  startPage,
  disabled,
  reason,
  onIssue,
  children,
}: {
  kind: 'pos' | 'kds';
  title: string;
  icon: ReactNode;
  code: DevicePairingCode | undefined;
  now: number;
  startPage: string;
  disabled: boolean;
  /** Why the button is disabled, said next to it; null when it is not. */
  reason: string | null;
  onIssue: () => void;
  children?: ReactNode;
}) {
  const left = code ? countdown(code.expiresAt, now) : null;
  return (
    <div className="space-y-3 rounded-xl border border-gray-200 p-4 dark:border-white/10">
      {children}
      {!code ? (
        <button
          type="button"
          disabled={disabled}
          onClick={onIssue}
          className="btn-primary btn-shine inline-flex w-full items-center justify-center gap-2"
        >
          {icon} <Plus className="h-4 w-4" aria-hidden /> {title}
        </button>
      ) : (
        <div className="space-y-2 text-center">
          <p
            data-testid={`terminal-code-${kind}`}
            className={`select-all font-mono text-3xl font-bold tracking-[0.2em] text-gray-900 dark:text-white ${
              left === null ? 'opacity-30' : ''
            }`}
          >
            {formatCode(code.code)}
          </p>
          {left === null ? (
            <p className="text-sm font-medium text-red-600">Kod je istekao.</p>
          ) : (
            <p className="text-sm tabular-nums text-gray-500">Važi još {left}</p>
          )}
          <p className="text-xs text-gray-600 dark:text-gray-300">
            {`Unesite ovaj kod na uređaju, na adresi ${startPage}.`}
          </p>
          <button
            type="button"
            disabled={disabled}
            onClick={onIssue}
            className="inline-flex items-center gap-2 rounded-lg border border-gray-200 px-3 py-1.5 text-sm font-medium text-gray-700 transition hover:bg-white/70 dark:border-white/10 dark:text-gray-200 dark:hover:bg-white/10"
          >
            <RotateCcw className="h-4 w-4" aria-hidden /> Novi kod
          </button>
        </div>
      )}
      {reason && <p className="text-xs text-gray-500">{reason}</p>}
    </div>
  );
}
