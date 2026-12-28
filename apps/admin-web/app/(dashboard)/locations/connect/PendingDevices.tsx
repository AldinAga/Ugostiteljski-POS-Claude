'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { QueryErrorNotice } from '@/components/QueryErrorNotice';
import { ChefHat, Inbox, Loader2, Monitor, TriangleAlert } from 'lucide-react';
import { useApproveTerminalRequest, useRejectTerminalRequest, useTerminalRequests } from '@/hooks';
import { WriteLock, WriteLockNotice } from '@/components/licence/WriteLock';
import { QrCode } from '@/components/QrCode';
import type { KitchenStationOption, TerminalRequestView } from '@/types';

/** "482173" -> "48 21 73": pairs are what people read aloud and compare across two screens. */
function groupCode(code: string): string {
  return code.match(/.{1,2}/g)?.join(' ') ?? code;
}

/**
 * New tills and kitchen screens of one location, waiting for the owner. A device opens the
 * gateway's address, asks to join and shows a six-digit number; the gateway relays the request to
 * the cloud, and it appears here with the same number. The owner compares the two and approves —
 * the number is what tells this device apart from a stranger on the same network.
 *
 * Every refusal is the cloud's own Serbian message: nothing here assumes an approval went through.
 */
export function PendingDevices({
  locationId,
  stations,
  gatewayUrl,
}: {
  locationId: string;
  stations: KitchenStationOption[];
  /** The gateway's first reported LAN address, or null while the cloud does not know one. */
  gatewayUrl: string | null;
}) {
  const headingId = useId();
  const requestsQuery = useTerminalRequests(locationId || null);
  const approve = useApproveTerminalRequest();
  const reject = useRejectTerminalRequest();
  const [notice, setNotice] = useState<string | null>(null);
  const requests = requestsQuery.data;

  /** Runs one decision; true when the cloud accepted it. */
  async function decide(action: () => Promise<unknown>): Promise<boolean> {
    setNotice(null);
    try {
      await action();
      return true;
    } catch (err) {
      setNotice(
        err instanceof Error && err.message ? err.message : 'Nije uspelo. Pokušajte ponovo.'
      );
      // Decided elsewhere (another admin, or it expired): the card is stale, so ask right away
      // instead of waiting out the poll.
      if ((err as { code?: string } | null)?.code === 'REQUEST_NOT_PENDING') {
        void requestsQuery.refetch();
      }
      return false;
    }
  }

  return (
    <section
      aria-labelledby={headingId}
      className="space-y-4 rounded-xl border border-gray-200 p-4 dark:border-white/10 sm:p-5"
    >
      <div className="space-y-3">
        <h3 id={headingId} className="text-base font-semibold text-gray-900 dark:text-white">
          Dodavanje uređaja
        </h3>
        <div className="flex flex-wrap items-center gap-4">
          {gatewayUrl ? (
            <>
              <QrCode value={gatewayUrl} label="QR kod adrese za nove uređaje" size={128} />
              <div className="min-w-0 flex-1 space-y-1">
                <p className="text-sm text-gray-600 dark:text-gray-300">
                  Na novoj kasi ili kuhinjskom ekranu otvorite ovu adresu ili skenirajte QR kod:
                </p>
                <a
                  href={gatewayUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="break-all font-mono text-base font-semibold text-primary-600 underline"
                >
                  {gatewayUrl}
                </a>
              </div>
            </>
          ) : (
            <p className="text-sm text-gray-600 dark:text-gray-300">
              Adresa gateway-a još nije poznata.
            </p>
          )}
        </div>
      </div>

      {notice && (
        <p
          role="alert"
          className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700 dark:bg-red-950/40 dark:text-red-300"
        >
          {notice}
        </p>
      )}

      {requestsQuery.isError && (
        <QueryErrorNotice error={requestsQuery.error}>
          <p
            role="alert"
            className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-200"
          >
            Lista uređaja koji čekaju nije dostupna. Pokušavam ponovo…
          </p>
        </QueryErrorNotice>
      )}

      {requests === undefined ? (
        requestsQuery.isLoading && (
          <p
            role="status"
            className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400"
          >
            <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />
            Učitavam uređaje koji čekaju…
          </p>
        )
      ) : requests.length === 0 ? (
        <p
          role="status"
          className="flex items-center gap-2 rounded-lg bg-gray-50 px-4 py-3 text-sm text-gray-600 dark:bg-white/5 dark:text-gray-300"
        >
          <Inbox className="h-4 w-4 flex-shrink-0" aria-hidden />
          Nijedan uređaj ne čeka odobrenje.
        </p>
      ) : (
        <ul className="space-y-3" aria-label="Uređaji koji čekaju">
          {requests.map((r) => (
            <li key={r.id}>
              <RequestCard
                request={r}
                stations={stations}
                offline={requestsQuery.isError}
                onApprove={(body) => decide(() => approve.mutateAsync({ id: r.id, ...body }))}
                onReject={() => decide(() => reject.mutateAsync(r.id))}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function RequestCard({
  request,
  stations,
  offline,
  onApprove,
  onReject,
}: {
  request: TerminalRequestView;
  stations: KitchenStationOption[];
  /** The waiting list could not be refreshed: this card may already be decided or expired. */
  offline: boolean;
  onApprove: (body: { name: string; kitchenStationId?: string }) => Promise<boolean>;
  onReject: () => Promise<boolean>;
}) {
  const ids = useId();
  const isKds = request.deviceType === 'kds';
  const [name, setName] = useState(request.suggestedName);
  const [stationId, setStationId] = useState(() => (stations.length === 1 ? stations[0].id : ''));
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null);
  // State updates land after the event, so two clicks in one frame would both see busy === null.
  const inFlight = useRef(false);

  // Stations can arrive after the card: one station is the only possible answer, so take it.
  useEffect(() => {
    if (!stationId && stations.length === 1) setStationId(stations[0].id);
  }, [stations, stationId]);

  const trimmed = name.trim();
  // Two cards with one number: the owner cannot tell which is the device in front of them, so
  // neither may be approved until the stranger is rejected.
  // An errored poll means the last answer may be out of date: no decision on a card that may
  // already have expired or been decided by someone else.
  const reason = offline
    ? 'Veza sa serverom je prekinuta. Sačekajte da se spisak osveži.'
    : request.duplicateCode
      ? null
      : !trimmed
        ? 'Upišite naziv uređaja.'
        : isKds && !stationId
          ? 'Prvo izaberite stanicu.'
          : null;
  const canApprove = !request.duplicateCode && reason === null && busy === null;

  async function run(kind: 'approve' | 'reject', action: () => Promise<boolean>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(kind);
    let decided = false;
    try {
      decided = await action();
    } finally {
      // Decided: the card stays busy until the refreshed list drops it. Releasing it earlier lets
      // a second click reach the cloud and come back as a false "already decided" error.
      if (!decided) {
        inFlight.current = false;
        setBusy(null);
      }
    }
  }

  const reasonId = reason ? `${ids}-reason` : undefined;
  const approveDescribedBy =
    [request.duplicateCode ? `${ids}-duplicate` : null, reasonId].filter(Boolean).join(' ') ||
    undefined;

  const Icon = isKds ? ChefHat : Monitor;
  return (
    <article
      data-testid="pending-device"
      aria-labelledby={`${ids}-title`}
      className="space-y-4 rounded-xl border border-primary-200 bg-primary-50/40 p-4 motion-safe:animate-[wizard-in_260ms_cubic-bezier(0.23,1,0.32,1)] dark:border-primary-900/60 dark:bg-primary-950/20"
    >
      <div className="flex items-start gap-3">
        <span className="icon-chip h-9 w-9 flex-shrink-0">
          <Icon className="h-5 w-5" aria-hidden />
        </span>
        <div className="min-w-0">
          <h4 id={`${ids}-title`} className="font-semibold text-gray-900 dark:text-white">
            {`Novi uređaj čeka: ${request.suggestedName}`}
          </h4>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {isKds ? 'Kuhinjski ekran' : 'Kasa'}
          </p>
        </div>
      </div>

      <div className="rounded-lg bg-white px-4 py-3 text-center shadow-sm dark:bg-gray-900">
        <p className="text-xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">
          Broj za proveru
        </p>
        <p
          data-testid="verification-code"
          className="my-1 font-mono text-3xl font-bold tabular-nums tracking-[0.15em] text-gray-900 dark:text-white"
        >
          {groupCode(request.verificationCode)}
        </p>
        <p className="text-sm text-gray-700 dark:text-gray-200">Da li je isti broj na uređaju?</p>
      </div>

      {request.duplicateCode && (
        <p
          id={`${ids}-duplicate`}
          className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-200"
        >
          <TriangleAlert className="mt-0.5 h-4 w-4 flex-shrink-0" aria-hidden />
          Dva uređaja imaju isti broj. Odbijte onaj koji ne prepoznajete.
        </p>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-sm font-medium text-gray-700 dark:text-gray-200">
          Naziv uređaja
          <input
            type="text"
            value={name}
            maxLength={60}
            onChange={(e) => setName(e.target.value)}
            className="mt-1 block min-h-11 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
          />
        </label>
        {isKds && (
          <label className="block text-sm font-medium text-gray-700 dark:text-gray-200">
            Za koju stanicu?
            <select
              value={stationId}
              onChange={(e) => setStationId(e.target.value)}
              className="mt-1 block min-h-11 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
            >
              {stations.length !== 1 && <option value="">—</option>}
              {stations.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2">
        {reason && (
          <p id={`${ids}-reason`} className="mr-auto text-xs text-gray-500 dark:text-gray-400">
            {reason}
          </p>
        )}
        <WriteLock>
          <button
            type="button"
            disabled={busy !== null || offline}
            aria-describedby={offline ? reasonId : undefined}
            onClick={() => run('reject', onReject)}
            className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-gray-200 px-4 py-2 text-sm font-medium text-gray-700 transition hover:border-red-200 hover:bg-red-50 hover:text-red-700 disabled:opacity-60 dark:border-white/10 dark:text-gray-200 dark:hover:bg-red-950/30"
          >
            {busy === 'reject' && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
            Odbij
          </button>
          <button
            type="button"
            disabled={!canApprove}
            aria-describedby={approveDescribedBy}
            onClick={() =>
              run('approve', () =>
                onApprove({ name: trimmed, ...(isKds ? { kitchenStationId: stationId } : {}) })
              )
            }
            className="btn-primary btn-shine inline-flex min-h-11 items-center gap-2 px-5"
          >
            {busy === 'approve' && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
            Odobri
          </button>
        </WriteLock>
      </div>
    </article>
  );
}
