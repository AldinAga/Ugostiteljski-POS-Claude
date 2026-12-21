/**
 * The cloud's hard licence lock (apps/cloud-api/src/modules/licence/licence.guard.ts): every
 * route except GET /licence/status answers HTTP 402 with `{ statusCode: 402, message, code }` once
 * the restaurant's licence is expired or missing. Matched on status AND code, never on message text.
 */
export const LICENCE_LOCK_STATUS = 402;

/** Why the cloud refuses work: the licence ran out, or there never was one. */
export type LicenceLock = 'expired' | 'none';

const LOCK_BY_CODE = new Map<string, LicenceLock>([
  ['subscription_expired', 'expired'],
  ['no_entitlement', 'none'],
]);

/**
 * What the screen says while locked. It only states the lock: whether received orders stay is
 * shown by the board itself (it keeps what it last loaded), never promised here.
 */
export const LICENCE_LOCK_MESSAGES: Record<LicenceLock, string> = {
  expired: 'Licenca je istekla. Nove narudžbe i izmene su zaključane. Obratite se podršci.',
  none: 'Licenca nije aktivirana. Nove narudžbe i izmene su zaključane. Obratite se podršci.',
};

/** While a board read is refused it is re-tried this slowly, so a renewal is picked up without a retry storm. */
export const LICENCE_LOCK_POLL_INTERVAL_MS = 60_000;

/** The lock a 402 from LicenceGuard names, or null for any other failure. */
export function licenceLockOf(err: unknown): LicenceLock | null {
  const response = (err as { response?: { status?: unknown; data?: { code?: unknown } } } | null)
    ?.response;
  const code = response?.data?.code;
  if (response?.status !== LICENCE_LOCK_STATUS || typeof code !== 'string') return null;
  return LOCK_BY_CODE.get(code) ?? null;
}

export function isLicenceLockedError(err: unknown): boolean {
  return licenceLockOf(err) !== null;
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
