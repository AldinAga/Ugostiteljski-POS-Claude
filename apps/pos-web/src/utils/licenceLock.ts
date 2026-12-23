/**
 * What a locked licence looks like to the till, and what it tells the cashier.
 *
 * Contract: docs/licence-402-contract-for-clients.md. cloud-api answers every locked business
 * route with 402 `{ code, reason?, message }`; the Site Gateway's own hard lock answers writes
 * with 423 `{ error: 'Locked', ... }`. Only `code`/`reason` decide anything here: `message` is
 * never branched on and the body's `error` field is never shown (it is a technical label).
 */
export type LicenceLockCode = 'subscription_expired' | 'licence_blocked' | 'no_entitlement';

export interface LicenceLock {
  /** `cloud` = a 402 from cloud-api, `gateway` = the Site Gateway's 423 hard lock. */
  source: 'cloud' | 'gateway';
  code: LicenceLockCode;
  /** expired | suspended | revoked | cancelled | unknown, when the cloud said why. */
  reason: string | null;
  /**
   * The gateway's own label for what a 423 refused (`requestedAction`), when it sent one. For
   * POST /fiscal/invoices it tells WHO decided: `create_fiscal` is the fiscal service's verdict
   * (it looked at the bill and refused), anything else is the lock refusing the route before the
   * service ran, so a document that already exists was never looked up.
   */
  requestedAction?: string;
}

const KNOWN_CODES: ReadonlySet<string> = new Set([
  'subscription_expired',
  'licence_blocked',
  'no_entitlement',
]);

function responseOf(error: unknown): { status?: number; data?: unknown } | null {
  if (!error || typeof error !== 'object') return null;
  const response = (error as { response?: unknown }).response;
  return response && typeof response === 'object' ? (response as { status?: number }) : null;
}

/**
 * The licence lock behind a failed request, or null when the failure is something else.
 * An unknown 402 code is a block: a client that does not know a code must not promise a view.
 */
export function licenceLockOf(error: unknown): LicenceLock | null {
  const response = responseOf(error);
  if (!response) return null;
  const data =
    response.data && typeof response.data === 'object'
      ? (response.data as {
          code?: unknown;
          reason?: unknown;
          reasonCode?: unknown;
          plainExpiry?: unknown;
          requestedAction?: unknown;
          error?: unknown;
        })
      : {};

  if (response.status === 402) {
    const code =
      typeof data.code === 'string' && KNOWN_CODES.has(data.code)
        ? (data.code as LicenceLockCode)
        : 'licence_blocked';
    return { source: 'cloud', code, reason: typeof data.reason === 'string' ? data.reason : null };
  }
  // 423 is also what other gateway refusals could use; only the hard lock's own body counts.
  if (response.status === 423 && data.error === 'Locked') {
    return {
      source: 'gateway',
      ...gatewayVerdict(data.reasonCode, data.plainExpiry),
      ...(typeof data.requestedAction === 'string'
        ? { requestedAction: data.requestedAction }
        : {}),
    };
  }
  return null;
}

/**
 * The hard lock's `reasonCode` (apps/site-gateway/src/components/hard-lock.ts) as code + reason.
 * Only these exact values are read; the gateway's free-text `reason`, `requestedAction` and
 * `allowlistedActions` are internal and never shown. Anything else, including a clock-rollback or
 * an offline-parent code, stays a plain block: the cashier is not told more than we know.
 * A cancelled subscription carries ENTITLEMENT_EXPIRED too. The 423 body says which one it is with
 * `plainExpiry`: true = a plain expiry ("expired"), false = cancelled. A body without the field
 * (an older gateway) is a plain block, never "expired": telling a cancelled till to "renew" is wrong.
 */
function gatewayVerdict(
  reasonCode: unknown,
  plainExpiry: unknown
): Pick<LicenceLock, 'code' | 'reason'> {
  switch (reasonCode) {
    case 'ENTITLEMENT_SUSPENDED':
      return { code: 'licence_blocked', reason: 'suspended' };
    case 'INSTALLATION_REVOKED':
      return { code: 'licence_blocked', reason: 'revoked' };
    case 'ENTITLEMENT_EXPIRED':
      if (plainExpiry === true) return { code: 'subscription_expired', reason: 'expired' };
      if (plainExpiry === false) return { code: 'licence_blocked', reason: 'cancelled' };
      return { code: 'licence_blocked', reason: null };
    case 'ENTITLEMENT_MISSING':
      return { code: 'no_entitlement', reason: null };
    default:
      return { code: 'licence_blocked', reason: null };
  }
}

/** Why a blocked licence is blocked, when the cloud or gateway said so. Owner-facing wording. */
const BLOCKED_BY: Readonly<Record<string, string>> = {
  suspended: 'pretplata je suspendovana',
  cancelled: 'pretplata je otkazana',
  revoked: 'ova kasa je opozvana',
};

/** What the lock leaves open and closed, said once after the headline. */
const CONSEQUENCE =
  'Postojeći račun možete otvoriti i naplatiti; novi račun i dodavanje artikala nisu dostupni.';

/** What is wrong with the licence, without what the lock leaves open (a refusal says its own). */
export function licenceLockHeadline(lock: LicenceLock): string {
  if (lock.code === 'subscription_expired') {
    return 'Licenca je istekla. Obratite se menadžeru da je obnovi.';
  }
  if (lock.code === 'no_entitlement') {
    return 'Ovaj restoran nema aktivnu licencu. Obratite se menadžeru.';
  }
  const why = lock.reason ? BLOCKED_BY[lock.reason] : undefined;
  return why
    ? `Licenca je blokirana: ${why}. Pozovite vlasnika.`
    : 'Licenca je blokirana. Obratite se menadžeru.';
}

/** Serbian text for the cashier. Built from code and reason only. */
export function licenceLockMessage(lock: LicenceLock): string {
  return `${licenceLockHeadline(lock)} ${CONSEQUENCE}`;
}
