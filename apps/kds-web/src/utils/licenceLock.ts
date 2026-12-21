/**
 * The cloud's hard licence lock (apps/cloud-api/src/modules/licence/licence.guard.ts): every
 * route that is not @SkipAuth answers HTTP 402 with `{ statusCode: 402, message, code }` once the
 * restaurant's licence is expired or missing. Matched on status AND code, never on message text.
 */
export const LICENCE_LOCK_STATUS = 402;
export const LICENCE_LOCK_CODES: readonly string[] = ['subscription_expired', 'no_entitlement'];

export const LICENCE_LOCK_MESSAGE =
  'Licenca je istekla, kontaktirajte vlasnika. Već primljene narudžbe ostaju na ekranu.';

/** While locked the board is re-checked this slowly, so a renewed licence is picked up without a retry storm. */
export const LICENCE_LOCK_POLL_INTERVAL_MS = 60_000;

export function isLicenceLockedError(err: unknown): boolean {
  const response = (err as { response?: { status?: unknown; data?: { code?: unknown } } } | null)
    ?.response;
  return (
    response?.status === LICENCE_LOCK_STATUS &&
    typeof response.data?.code === 'string' &&
    LICENCE_LOCK_CODES.includes(response.data.code)
  );
}

export const LICENCE_EXPIRED_NOTICE =
  'Licenca je istekla, kontaktirajte vlasnika. Postojeće narudžbe možete i dalje završavati; nove su zaključane.';

/** States of GET /licence/status under which the cloud refuses new work (LicenceGuard: EXPIRED, NONE). */
export const LICENCE_EXPIRED_STATES: readonly string[] = ['EXPIRED', 'NONE'];

/** How often an open screen re-reads the licence state. */
export const LICENCE_STATUS_POLL_INTERVAL_MS = 5 * 60_000;
