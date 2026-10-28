import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { PAIRING_MESSAGES, usePairingStore, type PairingResponse } from '@/stores/pairingStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { readDeviceCredential } from '@/utils/deviceCredential';
import { afterPaired } from '@/utils/afterPaired';

/**
 * A new kitchen screen asks the gateway to be approved, and waits (gateway origin only). The
 * till has the same hook (apps/pos-web/src/features/pairing); keep the two in step.
 *
 * Contract (apps/site-gateway/src/api/routes.ts):
 *   POST /api/pairing/requests { deviceType }      201 { requestId, secret, verificationCode, … }
 *                                                  403/429/503 { error: { code, message } }
 *   GET  /api/pairing/requests/:id, x-pairing-secret
 *     200 { status: 'pending'|'rejected'|'expired'|'collected', verificationCode, expiresAt }
 *     200 { status: 'approved', device, credential, … }   ONCE: the same body redeem returns
 *     200 { status: 'approved_lost' }                     the gateway restarted in between
 *     404 for an unknown request or a wrong secret
 *
 * The request is kept in localStorage, so a reload (or a tab closed and reopened) resumes the
 * same request instead of creating another: the gateway allows only 5 waiting at once, and the
 * owner would otherwise see a new number for every reload. The secret is what proves this tab
 * asked; it goes only in that header, and nothing here ever prints it.
 *
 * Whether a stored request is still alive is the gateway's call, never this device's clock: a
 * screen whose clock runs ahead would otherwise throw away live requests on every reload and
 * fill the gateway's list with abandoned ones. The holder of the right secret always gets an
 * answer ('expired' included); only a 404 means the request is gone.
 */

// Its own key: the till and the kitchen screen share the gateway origin, and so its storage.
export const REQUEST_KEY = 'kds_pairing_request';
const REQUESTS_PATH = '/api/pairing/requests';
export const POLL_INTERVAL_MS = 2000;
/** A request the gateway does not answer in this time counts as a lost connection. */
export const REQUEST_TIMEOUT_MS = 10_000;

export type ApprovalState = 'starting' | 'waiting' | 'approved' | 'rejected' | 'expired' | 'error';

export interface ApprovalRequest {
  state: ApprovalState;
  verificationCode?: string;
  message?: string;
  retry(): void;
}

export const APPROVAL_MESSAGES = {
  rejected: 'Zahtev je odbijen.',
  expired: 'Zahtev je istekao.',
  approvedLost: 'Odobrenje je stiglo, ali je gateway u međuvremenu restartovan. Zatražite ponovo.',
  collectedElsewhere: 'Ovaj uređaj je već preuzeo odobrenje u drugom prozoru.',
  // A refusal with no readable body (an older gateway, a proxy page): say what to do.
  refused: 'Gateway nije primio zahtev. Pokušajte ponovo za nekoliko trenutaka.',
} as const;

interface StoredRequest {
  requestId: string;
  secret: string;
  expiresAt: string;
}

function readStored(): StoredRequest | null {
  try {
    const raw = localStorage.getItem(REQUEST_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<StoredRequest>;
    if (
      typeof value.requestId === 'string' &&
      typeof value.secret === 'string' &&
      typeof value.expiresAt === 'string'
    ) {
      return value as StoredRequest;
    }
  } catch {
    // Unreadable is the same as absent: a new request is the honest next step.
  }
  return null;
}

function saveStored(value: StoredRequest): void {
  try {
    localStorage.setItem(REQUEST_KEY, JSON.stringify(value));
  } catch {
    // Storage refused (a private window at quota): the request still works in this tab; only a
    // reload would ask again. The page warns about private windows separately.
  }
}

function clearStored(): void {
  try {
    localStorage.removeItem(REQUEST_KEY);
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}

/**
 * fetch with a deadline: a gateway that accepts the connection and never answers would otherwise
 * leave the poll waiting forever, and the screen would stop asking without saying so. The abort
 * lands in the caller's network-failure branch.
 */
async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await response.json();
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function serverMessage(body: Record<string, unknown> | null): string | undefined {
  const error = body?.error as { message?: unknown } | undefined;
  return typeof error?.message === 'string' && error.message ? error.message : undefined;
}

type Created =
  { ok: true; request: StoredRequest; verificationCode: string } | { ok: false; message: string };

// StrictMode mounts, unmounts and mounts again in development; without this the second mount
// would not yet see the first one's stored request and would ask a second time.
let creating: Promise<Created> | null = null;

function createRequest(deviceType: 'pos' | 'kds'): Promise<Created> {
  if (!creating) {
    creating = (async (): Promise<Created> => {
      let response: Response;
      try {
        response = await fetchWithTimeout(REQUESTS_PATH, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceType }),
        });
      } catch {
        return { ok: false, message: PAIRING_MESSAGES.network };
      }
      const body = await readJson(response);
      if (
        response.status !== 201 ||
        typeof body?.requestId !== 'string' ||
        typeof body.secret !== 'string' ||
        typeof body.expiresAt !== 'string'
      ) {
        return { ok: false, message: serverMessage(body) ?? APPROVAL_MESSAGES.refused };
      }
      const request = { requestId: body.requestId, secret: body.secret, expiresAt: body.expiresAt };
      saveStored(request);
      return {
        ok: true,
        request,
        verificationCode: typeof body.verificationCode === 'string' ? body.verificationCode : '',
      };
    })().finally(() => {
      creating = null;
    });
  }
  return creating;
}

interface View {
  state: ApprovalState;
  verificationCode?: string;
  message?: string;
}

export function useApprovalRequest(deviceType: 'pos' | 'kds'): ApprovalRequest {
  const navigate = useNavigate();
  const [view, setView] = useState<View>({ state: 'starting' });
  // Bumped by retry(): the effect below starts over with a fresh request.
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A stored request the gateway no longer knows is replaced once; a new one that 404s too
    // means something else is wrong, and asking again every 2 s would only hide it.
    let replaced = false;

    const show = (next: View) => {
      if (!cancelled) setView(next);
    };
    const schedule = (request: StoredRequest) => {
      if (cancelled) return;
      timer = setTimeout(() => void poll(request), POLL_INTERVAL_MS);
    };

    async function start(): Promise<void> {
      const created = await createRequest(deviceType);
      if (cancelled) return;
      if (!created.ok) {
        show({ state: 'error', message: created.message });
        return;
      }
      show({ state: 'waiting', verificationCode: created.verificationCode });
      schedule(created.request);
    }

    function finish(body: Record<string, unknown>): void {
      // The gateway hands the credential out once, so it is stored even when this screen has
      // just gone away (StrictMode's remount, "Imam kod"); only the screen's own reaction waits
      // on still being mounted. The next load of the app finds the stored pairing.
      const accepted = usePairingStore
        .getState()
        .acceptPairing(body as unknown as PairingResponse, 'redeem');
      if (cancelled) return;
      if (!accepted) {
        show({ state: 'error', message: usePairingStore.getState().error ?? undefined });
        return;
      }
      show({ state: 'approved' });
      afterPaired(navigate);
    }

    /**
     * 'collected': the approval was taken, by this browser if it now holds a credential (another
     * tab of the same screen got there first). Then this tab is paired too, and asking again
     * would only make the owner approve a second, duplicate screen.
     */
    function collected(): void {
      const credential = readDeviceCredential();
      if (!credential?.tenantId) {
        show({ state: 'rejected', message: APPROVAL_MESSAGES.collectedElsewhere });
        return;
      }
      clearStored();
      // The other tab wrote this screen's location and station; read them back from storage.
      void useSettingsStore.persist.rehydrate();
      show({ state: 'approved' });
      afterPaired(navigate);
    }

    async function poll(request: StoredRequest): Promise<void> {
      let response: Response;
      try {
        response = await fetchWithTimeout(
          `${REQUESTS_PATH}/${encodeURIComponent(request.requestId)}`,
          {
            headers: { 'x-pairing-secret': request.secret },
            cache: 'no-store',
          }
        );
      } catch {
        // The gateway may be rebooting or the Wi-Fi blinked: the request is still valid, so keep
        // the number on screen and keep asking.
        if (cancelled) return;
        setView((prev) => ({ ...prev, state: 'waiting', message: PAIRING_MESSAGES.network }));
        schedule(request);
        return;
      }
      const body = await readJson(response);
      if (response.ok && body?.status === 'approved') {
        clearStored();
        finish(body);
        return;
      }
      if (cancelled) return;

      if (response.status === 404) {
        clearStored();
        if (replaced) {
          show({ state: 'error', message: serverMessage(body) ?? APPROVAL_MESSAGES.refused });
          return;
        }
        replaced = true;
        await start();
        return;
      }
      if (!response.ok || !body) {
        setView((prev) => ({ ...prev, state: 'waiting', message: PAIRING_MESSAGES.network }));
        schedule(request);
        return;
      }

      const code = typeof body.verificationCode === 'string' ? body.verificationCode : undefined;
      switch (body.status) {
        case 'pending':
          show({ state: 'waiting', verificationCode: code });
          schedule(request);
          return;
        // The rest are final; the key stays until "Zatraži ponovo", so a reload shows the same
        // answer instead of quietly asking the owner again.
        case 'rejected':
          show({ state: 'rejected', verificationCode: code, message: APPROVAL_MESSAGES.rejected });
          return;
        case 'expired':
          show({ state: 'expired', verificationCode: code, message: APPROVAL_MESSAGES.expired });
          return;
        case 'collected':
          collected();
          return;
        case 'approved_lost':
          show({ state: 'error', message: APPROVAL_MESSAGES.approvedLost });
          return;
        default:
          setView((prev) => ({ ...prev, state: 'waiting' }));
          schedule(request);
      }
    }

    const stored = readStored();
    if (stored) {
      // Resume at once: the number should be back on screen right after a reload. Past its
      // expiresAt by this device's clock or not, the gateway says whether it still lives.
      void poll(stored);
    } else {
      void start();
    }

    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
    // navigate is stable; deviceType is fixed per app. The effect restarts on retry().
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt, deviceType]);

  const retry = useCallback(() => {
    clearStored();
    setView({ state: 'starting' });
    setAttempt((n) => n + 1);
  }, []);

  return { ...view, retry };
}
