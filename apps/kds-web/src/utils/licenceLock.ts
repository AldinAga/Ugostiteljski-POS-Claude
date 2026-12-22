/**
 * The cloud's hard licence lock (apps/cloud-api/src/modules/licence/licence.guard.ts): every
 * route except GET /licence/status answers HTTP 402 with `{ statusCode: 402, message, code }` once
 * the restaurant's licence is expired or missing. Matched on status AND code, never on message text.
 */
export const LICENCE_LOCK_STATUS = 402;

/**
 * Why the cloud refuses work: the licence ran out, there never was one, it was blocked
 * (suspended/revoked/cancelled), or a 402 with a code this screen does not know yet.
 */
export type LicenceLock = 'expired' | 'none' | 'blocked' | 'unknown';

const LOCK_BY_CODE = new Map<string, LicenceLock>([
  ['subscription_expired', 'expired'],
  ['no_entitlement', 'none'],
  ['licence_blocked', 'blocked'],
]);

/**
 * What the screen says while locked. Only a real expiry with a board that the cloud is still
 * serving promises reading and finishing; every other lock promises nothing.
 */
export function licenceLockMessage(lock: LicenceLock, boardLoaded: boolean): string {
  switch (lock) {
    case 'expired':
      return boardLoaded
        ? 'Licenca je istekla. Postojeće narudžbe možete pregledati i završavati; nove narudžbe i izmene su zaključane.'
        : 'Licenca je istekla. Obratite se podršci.';
    case 'none':
      return 'Licenca nije aktivirana. Obratite se podršci.';
    case 'blocked':
      return 'Licenca je blokirana. Obratite se podršci.';
    default:
      return 'Licenca ne dozvoljava ovu radnju. Obratite se podršci.';
  }
}

/** Least spacing between the extra status re-reads a 402 or a success under the lock asks for. */
export const LICENCE_RECHECK_MIN_INTERVAL_MS = 60_000;

/** While a board read is refused it is re-tried this slowly, so a renewal is picked up without a retry storm. */
export const LICENCE_LOCK_POLL_INTERVAL_MS = 60_000;

/**
 * The lock a 402 from LicenceGuard names, 'unknown' for a 402 with a code we do not know yet, or
 * null for any other failure (including a 402 without a code, which LicenceGuard never sends).
 */
export function licenceLockOf(err: unknown): LicenceLock | null {
  const response = (err as { response?: { status?: unknown; data?: { code?: unknown } } } | null)
    ?.response;
  const code = response?.data?.code;
  if (response?.status !== LICENCE_LOCK_STATUS || typeof code !== 'string') return null;
  return LOCK_BY_CODE.get(code) ?? 'unknown';
}

/**
 * GET /licence/status `state` as a lock: null for VALID/GRACE, undefined for anything else (a
 * missing field, an unknown name, the gateway's HTML fallback), which must change nothing.
 */
export function licenceLockFromStatus(state: unknown): LicenceLock | null | undefined {
  switch (state) {
    case 'VALID':
    case 'GRACE':
      return null;
    case 'EXPIRED':
      return 'expired';
    case 'NONE':
      return 'none';
    default:
      return undefined;
  }
}

/** How often an open screen re-reads the licence state. */
export const LICENCE_STATUS_POLL_INTERVAL_MS = 5 * 60_000;
