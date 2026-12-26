/**
 * Licence hard-lock state, kept outside React so the axios interceptor (which has no hooks) and
 * the screens read the same value.
 *
 * Wire shape (apps/cloud-api/src/modules/licence/licence.guard.ts, docs/licence-402-contract-for-clients.md):
 * LicenceGuard refuses every non-@SkipAuth route with HTTP 402 and a flat body
 *   { statusCode: 402, message, code: 'subscription_expired', reason: 'expired' }
 *   { statusCode: 402, message, code: 'licence_blocked', reason: 'suspended' | 'revoked' | 'cancelled' | 'unknown' }
 *   { statusCode: 402, message, code: 'no_entitlement' }   (no reason)
 * Reads and writes are locked alike, so what stays readable is the on-device snapshot cache.
 * Only 402 counts: a 403 carrying the code is not part of the wire contract and is not guessed at.
 */

/**
 * Lock codes, each carrying a mode:
 *  - subscription_expired: the server said reason 'expired'. Changes locked, loaded reports stay readable.
 *  - no_entitlement: server state NONE (never licensed or cancelled). Everything locked, cache hidden.
 *  - licence_unconfirmed: the server refused but gave no reason (old servers answered
 *    subscription_expired without reason for suspended too). Changes locked, cache shown, cause not claimed.
 *  - licence_blocked: reason suspended / revoked / cancelled or any value we do not know. Everything locked.
 * The decision never looks at the phone clock or at dates.
 */
import { REASON_TEXTS, normalizeReason, type LicenceReason } from './reasonTexts';
import { createDurableStore, type DurableStore } from '../utils/durableStore';

export type LicenceLockCode =
  'subscription_expired' | 'no_entitlement' | 'licence_unconfirmed' | 'licence_blocked';
export type LicenceLockMode = 'read_only' | 'unconfirmed' | 'full';

const MODES: Record<LicenceLockCode, LicenceLockMode> = {
  subscription_expired: 'read_only',
  no_entitlement: 'full',
  licence_unconfirmed: 'unconfirmed',
  licence_blocked: 'full',
};
const SEVERITY: Record<LicenceLockMode, number> = { read_only: 0, unconfirmed: 1, full: 2 };

export function licenceLockMode(code: LicenceLockCode): LicenceLockMode {
  return MODES[code];
}

/**
 * Maps the optional reason field to a lock. Tolerant on purpose: the field shape is not yet fixed,
 * so absent means unknown (full lock), only the exact string 'expired' is a confirmed expiry, and anything else
 * (suspended, revoked, cancelled, a new value, a non-string) locks everything.
 */
export function lockFromReason(reason: unknown): LicenceLockCode {
  // Absent reason is unknown, and unknown locks everything (owner decision, PR 323).
  return typeof reason === 'string' && reason.trim().toLowerCase() === 'expired'
    ? 'subscription_expired'
    : 'licence_blocked';
}

/** The licence code of a 402 refusal, or null when the error is anything else (including any 403). */
export function licenceLockCode(err: unknown): LicenceLockCode | null {
  const res = (
    err as { response?: { status?: number; data?: { code?: unknown; reason?: unknown } } } | null
  )?.response;
  if (!res || res.status !== 402) return null;
  const code = res.data?.code;
  // A 402 with no usable code still means the server refused: unknown, so full lock.
  if (typeof code !== 'string' || code === '') return 'licence_blocked';
  if (code === 'no_entitlement') return 'no_entitlement';
  // subscription_expired is sent for expiry, suspension and revocation alike; any new code is unknown, so safe side.
  return code === 'subscription_expired' ? lockFromReason(res.data?.reason) : 'licence_blocked';
}

const BODY_TAIL = ' Obratite se podršci ili agenciji koja vam održava sistem.';

/** Reason as the server sent it on a 402 body, normalised; unknown when absent or new. */
export function licenceLockReason(err: unknown): LicenceReason {
  return normalizeReason(
    (err as { response?: { data?: { reason?: unknown } } } | null)?.response?.data?.reason
  );
}

export function licenceLockMessage(
  code: LicenceLockCode,
  reason?: LicenceReason
): { title: string; body: string } {
  // A full lock never promises a preview: licence_blocked with reason expired (not sent by the server) or
  // an unknown reason uses the full-lock text below, not the read-only expiry text.
  const fullLockNoCause =
    code === 'licence_blocked' && (reason === 'expired' || reason === 'unknown');
  if (reason && (code === 'subscription_expired' || code === 'licence_blocked') && !fullLockNoCause)
    return REASON_TEXTS[reason];
  switch (code) {
    case 'no_entitlement':
      return {
        title: 'Licenca nije aktivna',
        body: 'Licenca nije aktivna, pa su zaključani i izmene i pregled podataka.' + BODY_TAIL,
      };
    case 'licence_unconfirmed':
      return {
        title: 'Licenca nije potvrđena',
        body:
          'Izmene su zaključane dok se licenca ne potvrdi. Prikazani podaci su sa vašeg telefona i mogu biti zastareli.' +
          BODY_TAIL,
      };
    case 'licence_blocked':
      return {
        title: 'Pristup je zaključan',
        body:
          'Licenca ovog objekta trenutno ne važi, pa su zaključani i izmene i pregled podataka.' +
          BODY_TAIL,
      };
    default:
      return {
        title: 'Licenca je istekla',
        body:
          'Izmene su zaključane dok se licenca ne obnovi. Izveštaji i računi koje ste već učitali ostaju vidljivi.' +
          BODY_TAIL,
      };
  }
}

/**
 * Owner-facing text for a write the server refused with a licence 402, or null for any other error.
 * Screens use it instead of the raw axios message ("Request failed with status code 402").
 */
export function licenceRefusalText(err: unknown): string | null {
  const code = licenceLockCode(err);
  if (!code) return null;
  const { title, body } = licenceLockMessage(code, licenceLockReason(err));
  return `${title}. ${body}`;
}

let current: LicenceLockCode | null = null;
let currentReason: LicenceReason = 'unknown';
let durable: DurableStore = createDurableStore();
let writeChain: Promise<unknown> = Promise.resolve();
const STORAGE_KEY = 'licenceLock.v1';

/** True while the lock hides cached data as well (suspended, revoked, cancelled, unknown). */
export function isFullLicenceLock(): boolean {
  return current !== null && MODES[current] === 'full';
}

// Only a full lock is persisted: a cold start offline must not show cached numbers again.
// The scope is the signed-in session: sign-out and login both call setLicenceLock(null), which removes the file.
function persist(): void {
  const store = durable;
  const op =
    current !== null && MODES[current] === 'full'
      ? () =>
          store.write(
            STORAGE_KEY,
            JSON.stringify({ version: 1, code: current, reason: currentReason })
          )
      : () => store.remove(STORAGE_KEY);
  writeChain = writeChain.then(op).catch(() => undefined);
}

export function flushLicenceLock(): Promise<unknown> {
  return writeChain;
}

/** Restores a persisted full lock before the first screen reads data (App.tsx splash gate). Never rejects. */
export async function hydrateLicenceLock(): Promise<void> {
  try {
    const raw = await durable.read(STORAGE_KEY);
    const parsed = raw
      ? (JSON.parse(raw) as { version?: number; code?: string; reason?: unknown })
      : null;
    const code = parsed?.code;
    if (parsed?.version === 1 && (code === 'licence_blocked' || code === 'no_entitlement')) {
      if (current === null) setLicenceLock(code, normalizeReason(parsed.reason));
    }
  } catch {
    // damaged blob: no lock
  }
}

export function __setLicenceLockStorage(next: DurableStore): void {
  durable = next;
  writeChain = Promise.resolve();
  current = null;
}
const listeners = new Set<() => void>();

export function getLicenceLock(): LicenceLockCode | null {
  return current;
}

export function getLicenceReason(): LicenceReason {
  return currentReason;
}

export function setLicenceLock(code: LicenceLockCode | null, reason?: LicenceReason): void {
  const r = reason ?? (code === 'subscription_expired' ? 'expired' : 'unknown');
  if (current === code && currentReason === r) return;
  current = code;
  currentReason = r;
  persist();
  listeners.forEach((l) => l());
}

let raiseCount = 0;
/** Counts raiseLicenceLock calls, so a request can tell whether a 402 arrived while it was in flight. */
export function licenceRaiseEpoch(): number {
  return raiseCount;
}

/** Sets a lock but never weakens a stricter one already shown (a bare 402 must not undo a known suspension). */
export function raiseLicenceLock(code: LicenceLockCode, reason?: LicenceReason): void {
  raiseCount += 1;
  if (current && SEVERITY[MODES[current]] > SEVERITY[MODES[code]]) return;
  setLicenceLock(code, reason);
}

export function subscribeLicenceLock(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
