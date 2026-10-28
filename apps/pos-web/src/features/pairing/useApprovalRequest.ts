import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { PAIRING_MESSAGES, usePairingStore, type VerifyPairingResponse } from '@/stores/pairing';
import { readDeviceCredential } from '@/utils/deviceCredential';
import { buildHandbackUrl, goToStartPage } from '@/utils/startPage';

/**
 * A new till asks the gateway to be approved, and waits (gateway origin only).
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
 */

export const REQUEST_KEY = 'pos_pairing_request';
const REQUESTS_PATH = '/api/pairing/requests';
export const POLL_INTERVAL_MS = 2000;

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

function isUnexpired(value: StoredRequest): boolean {
  const at = Date.parse(value.expiresAt);
  return Number.isFinite(at) && at > Date.now();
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
        response = await fetch(REQUESTS_PATH, {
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

// Set once the till is on its way to the cloud start page, so the pairing screen's "already
// paired, go home" redirect does not start a navigation that would race the full one.
let handingBack = false;

/** Whether an approval just sent this till to the start page (see PairingPage). */
export function isHandingBackAfterApproval(): boolean {
  return handingBack;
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
      const accepted = usePairingStore
        .getState()
        .acceptPairing(body as unknown as VerifyPairingResponse, 'redeem');
      if (!accepted) {
        show({ state: 'error', message: usePairingStore.getState().error ?? undefined });
        return;
      }
      show({ state: 'approved' });
      // As after a redeemed code: the start page learns this gateway when there is one to tell.
      const handback = buildHandbackUrl(readDeviceCredential()?.locatorToken);
      if (handback) {
        handingBack = true;
        goToStartPage(handback);
        return;
      }
      navigate('/', { replace: true });
    }

    async function poll(request: StoredRequest): Promise<void> {
      let response: Response;
      try {
        response = await fetch(`${REQUESTS_PATH}/${encodeURIComponent(request.requestId)}`, {
          headers: { 'x-pairing-secret': request.secret },
          cache: 'no-store',
        });
      } catch {
        // The gateway may be rebooting or the Wi-Fi blinked: the request is still valid, so keep
        // the number on screen and keep asking.
        if (cancelled) return;
        setView((prev) => ({ ...prev, state: 'waiting', message: PAIRING_MESSAGES.network }));
        schedule(request);
        return;
      }
      const body = await readJson(response);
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
        case 'approved':
          clearStored();
          finish(body);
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
          // Approved, and the credential already went to another tab of this browser.
          show({ state: 'rejected', message: APPROVAL_MESSAGES.collectedElsewhere });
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
    if (stored && isUnexpired(stored)) {
      // Resume at once: the number should be back on screen right after a reload.
      void poll(stored);
    } else {
      clearStored();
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
