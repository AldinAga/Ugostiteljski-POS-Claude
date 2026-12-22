/**
 * The cloud's hard licence lock (apps/cloud-api/src/modules/licence/licence.guard.ts, contract in
 * docs/licence-402-contract-for-clients.md): every route except GET /licence/status answers HTTP
 * 402 with `{ statusCode, message, error, code, reason? }`. Matched on status, code and reason,
 * never on message text; `error` is never shown.
 */
export const LICENCE_LOCK_STATUS = 402;

/**
 * Why the cloud refuses work: the licence ran out, there never was one (or the subscription was
 * cancelled), or it was blocked (suspended/revoked/cancelled/unknown).
 */
export type LicenceLock = 'expired' | 'none' | 'blocked';

/**
 * Only a real expiry may promise reading. `reason` absent: a cloud older than #341, whose
 * subscription_expired / EXPIRED was the real expiry. Any other reason is a block.
 */
const expiryOrBlock = (reason: unknown): LicenceLock =>
  reason === undefined || reason === null || reason === 'expired' ? 'expired' : 'blocked';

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
      // Never licensed or a cancelled subscription: both arrive as no_entitlement.
      return 'Nema aktivne licence. Obratite se podršci.';
    case 'blocked':
      return 'Licenca je blokirana. Obratite se podršci.';
  }
}

/** Least spacing between the extra status re-reads a 402 or a success under the lock asks for. */
export const LICENCE_RECHECK_MIN_INTERVAL_MS = 60_000;

/** While a board read is refused it is re-tried this slowly, so a renewal is picked up without a retry storm. */
export const LICENCE_LOCK_POLL_INTERVAL_MS = 60_000;

const responseOf = (err: unknown) =>
  (err as { response?: { status?: unknown; data?: { code?: unknown; reason?: unknown } } } | null)
    ?.response;

/**
 * The lock a 402 names, or null for any other failure. LicenceGuard is the only source of 402 in
 * cloud-api and the gateway passes its body through, so a code this screen does not know is a
 * licence lock it cannot explain: blocked, nothing promised, no fast retry. A 402 without a code
 * (nothing sends one today) is no lock.
 */
export function licenceLockOf(err: unknown): LicenceLock | null {
  const response = responseOf(err);
  const code = response?.data?.code;
  if (response?.status !== LICENCE_LOCK_STATUS || typeof code !== 'string') return null;
  if (code === 'subscription_expired') return expiryOrBlock(response.data?.reason);
  if (code === 'no_entitlement') return 'none';
  return 'blocked';
}

/**
 * A 402 without a code. The cloud refuses for a reason this screen cannot explain, so it promises
 * nothing and brings back no saved board.
 */
export function isUnexplainedRefusal(err: unknown): boolean {
  return responseOf(err)?.status === LICENCE_LOCK_STATUS && licenceLockOf(err) === null;
}

/**
 * GET /licence/status `{ state, reason }` as a lock: null for VALID/GRACE, undefined for anything
 * else (a missing field, an unknown name, the gateway's HTML fallback), which must change nothing.
 * A suspended licence is EXPIRED too, so `reason` decides between expiry and block.
 */
export function licenceLockFromStatus(
  state: unknown,
  reason?: unknown
): LicenceLock | null | undefined {
  switch (state) {
    case 'VALID':
    case 'GRACE':
      return null;
    case 'EXPIRED':
      return expiryOrBlock(reason);
    case 'NONE':
      return 'none';
    default:
      return undefined;
  }
}

/** How often an open screen re-reads the licence state. */
export const LICENCE_STATUS_POLL_INTERVAL_MS = 5 * 60_000;
