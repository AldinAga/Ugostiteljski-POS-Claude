'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Loader2, ServerCog } from 'lucide-react';
import { isWellFormedCode, normalizeCode } from '@pos/contracts';
import { PROXIED_API_BASE } from '@/utils/sessionAuth';

/**
 * The constant https start page every till and kitchen screen opens. It sends the browser to the
 * site gateway's plain-http LAN origin. It must work with no session and, for a device that
 * already knows its gateway, with no internet at all, so it uses plain fetch (never the api
 * client, which bootstraps a cookie session) and AuthBootstrap skips this route.
 */

const STORAGE_KEY = 'uredjaj.v1';
// With the router's uplink unplugged, Wi-Fi stays up and a request hangs instead of failing, so
// the cloud gets this long before the device trusts the address it stored last time.
const ONLINE_CHECK_TIMEOUT_MS = 4000;

const NOT_FOUND_COPY = 'Kod nije ispravan ili je istekao.';
const NO_GATEWAY_COPY =
  'Gateway nije pronađen. Na kasi otvorite adresu prikazanu u Upravljanju lokalom ili na nalepnici gateway-a.';
const NETWORK_COPY = 'Nema veze sa internetom. Pokušajte ponovo.';
// A till or kitchen-screen code: those devices ask to be approved now, and no gateway redeems a
// typed code any more, so there is nowhere to send this device with it.
const TERMINAL_CODE_COPY =
  'Uređaji se sada dodaju bez koda: na uređaju otvorite adresu sa nalepnice gateway-a.';

interface StoredDevice {
  gatewayUrl: string;
  locatorToken: string;
}

interface Candidate {
  url: string;
  hostname: string;
  announceId: string;
  fingerprint: string;
}

type LocateResult =
  // A till or kitchen-screen code (older clouds also sent an address; it is never followed).
  | { kind: 'terminal' }
  | { kind: 'gateway'; candidates: Candidate[] }
  | { kind: 'none'; reason: 'not_found' | 'no_gateway_seen' };

/**
 * A gateway lives on the shop's LAN. The fragment and the stored value are writable by anyone who
 * can get a link opened on a till, so anything else is refused rather than navigated to.
 *
 * Mirrors `normalizeLanUrl` in apps/cloud-api/src/modules/onboarding/locate.service.ts (and its
 * `isPrivateIpv4`): http or https, no credentials, host a private IPv4 (10/8, 172.16/12,
 * 192.168/16) or a `name.local`. Keep the two in step; accepting more here than the cloud does
 * would let a crafted link reach hosts no gateway could ever announce.
 */
function isLanGatewayUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return isPrivateIpv4(host) || /^[a-z0-9-]+\.local$/.test(host);
}

function isPrivateIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number);
  if ([a, b, c, d].some((n) => n > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function parseDevice(value: unknown): StoredDevice | null {
  if (!value || typeof value !== 'object') return null;
  const { gatewayUrl, locatorToken } = value as Record<string, unknown>;
  if (!isLanGatewayUrl(gatewayUrl) || typeof locatorToken !== 'string' || !locatorToken) {
    return null;
  }
  return { gatewayUrl, locatorToken };
}

function readStored(): StoredDevice | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw ? parseDevice(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

function writeStored(device: StoredDevice): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(device));
  } catch {
    // Private mode or a full disk: the device still reaches the gateway, it just asks for a code
    // again next time.
  }
}

/** Reads `#sacuvaj=<base64url json>`, which the gateway app uses to hand the device its identity. */
function readHandback(): StoredDevice | null {
  const match = window.location.hash.match(/^#sacuvaj=([A-Za-z0-9_-]+)$/);
  if (!match) return null;
  try {
    const b64 = match[1].replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    return parseDevice(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return null;
  }
}

async function post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${PROXIED_API_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw new HttpError(res.status);
  return (await res.json()) as T;
}

/** A refusal the cloud answered, as opposed to a request that never got an answer. */
class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

/**
 * Whether the cloud's answer to `where` says this device is gone: 404 (revoked, replaced gateway,
 * an unknown token) or 400 (`where` answers it only for a malformed token, which can never
 * work). Forgetting is destructive, so nothing else qualifies: a 401, 403, 408 or 413 may come
 * from a proxy or captive portal in between, and like no answer, a timeout or a 5xx it falls back
 * to the stored gateway, which stays the authority on whether this device may use it.
 */
function cloudForgotDevice(err: unknown): boolean {
  return err instanceof HttpError && (err.status === 404 || err.status === 400);
}

function forgetStored(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing stored that could be read either.
  }
}

function base64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The cloud knows the gateway's current address; the stored path (which app) is kept. */
async function currentGatewayUrl(device: StoredDevice): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ONLINE_CHECK_TIMEOUT_MS);
  try {
    const { url } = await post<{ url: string }>(
      '/onboarding/devices/where',
      { locatorToken: device.locatorToken },
      controller.signal
    );
    const stored = new URL(device.gatewayUrl);
    if (!isLanGatewayUrl(url)) return device.gatewayUrl;
    return `${new URL(url).origin}${stored.pathname}${stored.search}`;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Where to send a stored device once the cloud said where its gateway is. On a NEW origin the
 * app there has an empty localStorage (storage is per origin), so the device would ask for a
 * code: the locator token rides along as `#preuzmi=` and the app adopts itself on the gateway
 * (POST /api/pairing/adopt). The new address is stored, so the next visit hands nothing over.
 * The fragment never reaches a server, and the app clears it at once.
 */
function navigationTarget(device: StoredDevice, url: string): string {
  if (new URL(url).origin === new URL(device.gatewayUrl).origin) return url;
  writeStored({ gatewayUrl: url, locatorToken: device.locatorToken });
  return `${url}#preuzmi=${base64Url(JSON.stringify({ locatorToken: device.locatorToken }))}`;
}

export default function DeviceStartPage() {
  const [phase, setPhase] = useState<'checking' | 'enter' | 'choose'>('checking');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const inFlight = useRef(false);

  useEffect(() => {
    // Offline first load is served by the service worker; it is registered here, not in the
    // dashboard shell, so no other page of the app is ever cached.
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/uredjaj-sw.js').catch(() => undefined);
    }

    const handback = readHandback();
    if (handback) {
      writeStored(handback);
      // The fragment carries the locator token; keep it out of history and the address bar.
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      window.location.assign(handback.gatewayUrl);
      return;
    }

    const stored = readStored();
    if (!stored) {
      setPhase('enter');
      return;
    }
    if (navigator.onLine === false) {
      window.location.assign(stored.gatewayUrl);
      return;
    }
    // The cloud saying it no longer knows this device (404) is a verdict: the stored address
    // leads to a gateway that will refuse it, so it is forgotten and a code is asked for. No
    // answer at all (offline, a timeout) or a cloud fault falls back to the stored address.
    currentGatewayUrl(stored).then(
      (url) => window.location.assign(navigationTarget(stored, url)),
      (err) => {
        if (cloudForgotDevice(err)) {
          forgetStored();
          setPhase('enter');
          return;
        }
        window.location.assign(stored.gatewayUrl);
      }
    );
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (inFlight.current) return;
    setError(null);
    if (!isWellFormedCode(code)) {
      setError(NOT_FOUND_COPY);
      return;
    }
    inFlight.current = true;
    setBusy(true);
    try {
      const result = await post<LocateResult>('/onboarding/locate', {
        code: normalizeCode(code),
      });
      if (result.kind === 'terminal') {
        setError(TERMINAL_CODE_COPY);
      } else if (result.kind === 'gateway') {
        // Every address the browser is sent to passes the same guard, including the cloud's own
        // answers: the cloud checks on announce, but this page is the last line before navigating.
        const usable = result.candidates.filter((c) => isLanGatewayUrl(c.url));
        if (usable.length === 0) {
          setError(NO_GATEWAY_COPY);
        } else if (usable.length === 1) {
          window.location.assign(usable[0].url);
        } else {
          setCandidates(usable);
          setPhase('choose');
        }
      } else {
        setError(result.reason === 'no_gateway_seen' ? NO_GATEWAY_COPY : NOT_FOUND_COPY);
      }
    } catch {
      setError(NETWORK_COPY);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  if (phase === 'checking') {
    return (
      <div className="login-card flex flex-col items-center gap-3 text-center" role="status">
        <Loader2 className="h-8 w-8 animate-spin text-primary-500" aria-hidden="true" />
        <p className="text-base text-gray-700 dark:text-gray-300">Povezivanje…</p>
      </div>
    );
  }

  if (phase === 'choose') {
    return (
      <div className="login-card">
        <h2 className="text-xl font-semibold text-gray-900 dark:text-white">Izaberite gateway</h2>
        <ul className="mt-4 space-y-3">
          {candidates.map((c) => (
            <li key={c.announceId}>
              <button
                type="button"
                onClick={() => window.location.assign(c.url)}
                className="press flex min-h-[64px] w-full items-center justify-between gap-3 rounded-xl border border-gray-300 bg-white/80 px-4 py-3 text-left transition-colors hover:border-primary-400 dark:border-gray-600 dark:bg-gray-900/60"
              >
                <span className="flex min-w-0 items-center gap-3">
                  <ServerCog className="h-6 w-6 shrink-0 text-primary-500" aria-hidden="true" />
                  <span className="truncate text-lg font-medium text-gray-900 dark:text-white">
                    {c.hostname}
                  </span>
                </span>
                <span className="font-mono text-lg tracking-widest text-gray-700 dark:text-gray-300">
                  {c.fingerprint}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <div className="login-card">
      <h2 className="text-2xl font-semibold text-gray-900 dark:text-white">Unesite kod</h2>
      <form onSubmit={submit} className="mt-5 space-y-4" noValidate>
        <div>
          <label
            htmlFor="kod"
            className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300"
          >
            Kod
          </label>
          <input
            id="kod"
            type="text"
            inputMode="text"
            autoComplete="off"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            autoFocus
            value={code}
            onChange={(e) => setCode(e.target.value)}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? 'kod-greska' : undefined}
            className="w-full rounded-xl border border-gray-300 bg-white/80 px-4 py-4 text-center font-mono text-2xl uppercase tracking-[0.3em] text-gray-900 shadow-sm focus:border-primary-400 focus:outline-none focus:ring-2 focus:ring-primary-600 dark:focus:ring-primary-500 dark:border-gray-600 dark:bg-gray-900/60 dark:text-white"
          />
        </div>
        {error && (
          <p
            id="kod-greska"
            role="alert"
            className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950/40 dark:text-red-300"
          >
            {error}
          </p>
        )}
        <button
          type="submit"
          disabled={busy}
          aria-busy={busy}
          className="btn-primary btn-shine press login-submit flex min-h-[56px] w-full items-center justify-center gap-2 text-lg disabled:cursor-not-allowed"
        >
          {busy ? (
            <span className="btn-spinner" aria-hidden="true" />
          ) : (
            <ArrowRight className="h-5 w-5" strokeWidth={2.25} />
          )}
          Nastavi
        </button>
      </form>
    </div>
  );
}
