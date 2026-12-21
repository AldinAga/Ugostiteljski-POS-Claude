/**
 * Licence hard-lock state, kept outside React so the axios interceptor (which has no hooks) and
 * the screens read the same value.
 *
 * Wire shape (apps/cloud-api/src/modules/licence/licence.guard.ts): LicenceGuard refuses every
 * non-@SkipAuth route with HTTP 402 and body
 *   { statusCode: 402, message: 'Licenca je istekla ili suspendovana.', code: 'subscription_expired' }
 *   { statusCode: 402, message: 'Nema aktivne licence. Pretplata je obavezna.', code: 'no_entitlement' }
 * Reads and writes are locked alike, so what stays readable is the on-device snapshot cache.
 * Only 402 counts: a 403 carrying the code is not part of the wire contract and is not guessed at.
 */

export type LicenceLockCode = 'subscription_expired' | 'no_entitlement';

const CODES: readonly string[] = ['subscription_expired', 'no_entitlement'];

/** The licence code of a 402 refusal, or null when the error is anything else (including any 403). */
export function licenceLockCode(err: unknown): LicenceLockCode | null {
  const res = (err as { response?: { status?: number; data?: { code?: unknown } } } | null)
    ?.response;
  if (!res || res.status !== 402) return null;
  const code = res.data?.code;
  return typeof code === 'string' && CODES.includes(code) ? (code as LicenceLockCode) : null;
}

export function licenceLockMessage(code: LicenceLockCode): { title: string; body: string } {
  return code === 'no_entitlement'
    ? {
        title: 'Licenca nije aktivirana',
        body: 'Izmene su zaključane dok se licenca ne aktivira. Izveštaji i računi koje ste već učitali ostaju vidljivi. Obratite se podršci ili agenciji koja vam održava sistem.',
      }
    : {
        title: 'Licenca je istekla ili je suspendovana',
        body: 'Izmene su zaključane dok se licenca ne obnovi. Izveštaji i računi koje ste već učitali ostaju vidljivi. Obratite se podršci ili agenciji koja vam održava sistem.',
      };
}

let current: LicenceLockCode | null = null;
const listeners = new Set<() => void>();

export function getLicenceLock(): LicenceLockCode | null {
  return current;
}

export function setLicenceLock(code: LicenceLockCode | null): void {
  if (current === code) return;
  current = code;
  listeners.forEach((l) => l());
}

export function subscribeLicenceLock(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
