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
      ? (response.data as { code?: unknown; reason?: unknown; error?: unknown })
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
    return { source: 'gateway', code: 'licence_blocked', reason: null };
  }
  return null;
}

/** What the lock leaves open and closed, said once after the headline. */
const CONSEQUENCE =
  'Postojeći račun možete otvoriti i naplatiti; novi račun i dodavanje artikala nisu dostupni.';

/** Serbian text for the cashier. Built from code and reason only. */
export function licenceLockMessage(lock: LicenceLock): string {
  let headline: string;
  if (lock.code === 'subscription_expired') {
    headline = 'Licenca je istekla. Obratite se menadžeru da je obnovi.';
  } else if (lock.code === 'no_entitlement') {
    headline = 'Ovaj restoran nema aktivnu licencu. Obratite se menadžeru.';
  } else {
    headline = 'Licenca je blokirana. Obratite se menadžeru.';
  }
  return `${headline} ${CONSEQUENCE}`;
}
