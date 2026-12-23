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
  reason === undefined || reason === 'expired' ? 'expired' : 'blocked';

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

/** The site gateway's hard lock (apps/site-gateway: hard-lock.ts and the local KDS routes, #360). */
export const GATEWAY_LOCK_STATUS = 423;

const responseOf = (err: unknown) =>
  (
    err as {
      response?: {
        status?: unknown;
        data?: { code?: unknown; reason?: unknown; reasonCode?: unknown; plainExpiry?: unknown };
      };
    } | null
  )?.response;

/** The refusal came from the site gateway's own lock (423), not the cloud's LicenceGuard. */
export const isGatewayLock = (err: unknown): boolean =>
  responseOf(err)?.status === GATEWAY_LOCK_STATUS;

/**
 * A gateway 423. The local KDS routes (`code: KDS_LICENCE_LOCKED`) have already judged the licence:
 * every such answer is a block. The generic hard-lock middleware (`error: 'Locked'`) also refuses
 * unlisted writes under a plain expiry, with reasonCode ENTITLEMENT_EXPIRED: that must not hide a
 * board the gateway still serves. A cancelled subscription shares the code; the gateway marks it
 * with plainExpiry: false (#416, lock-body.ts), an older one sends no field and the next board read
 * answers KDS_LICENCE_LOCKED. Anything else, or nothing, is a block.
 */
function gatewayLockOf(
  data: { code?: unknown; reasonCode?: unknown; plainExpiry?: unknown } | undefined
): LicenceLock {
  if (data?.code === 'KDS_LICENCE_LOCKED') return 'blocked';
  switch (data?.reasonCode) {
    case 'ENTITLEMENT_EXPIRED':
      return data.plainExpiry === false ? 'blocked' : 'expired';
    case 'ENTITLEMENT_MISSING':
    case 'ENTITLEMENT_MISSING_OFFLINE':
      return 'none';
    default:
      return 'blocked';
  }
}

/**
 * A lock under which nothing may be read: no board on screen, no saved copy, no snapshot after a
 * restart. Only a real expiry ('expired') keeps reading.
 */
export const isHardLock = (lock: LicenceLock | null | undefined): boolean =>
  lock === 'blocked' || lock === 'none';

/**
 * The lock a 402 (or a site gateway 423, see gatewayLockOf) names, or null for any other failure. LicenceGuard is the only source of 402 in
 * cloud-api and the gateway passes its body through, so a code this screen does not know, or no
 * code at all, is a licence lock it cannot explain: blocked, nothing promised, no fast retry.
 */
export function licenceLockOf(err: unknown): LicenceLock | null {
  const response = responseOf(err);
  if (response?.status === GATEWAY_LOCK_STATUS) return gatewayLockOf(response.data);
  if (response?.status !== LICENCE_LOCK_STATUS) return null;
  const code = response.data?.code;
  if (code === 'subscription_expired') return expiryOrBlock(response.data?.reason);
  if (code === 'no_entitlement') return 'none';
  return 'blocked';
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
